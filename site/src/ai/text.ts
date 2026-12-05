// Pure text helpers for the AI layer: timestamps, token estimates, subtitle chunking, transcript
// sampling, citation parsing, keyword extraction. No imports and only erasable TypeScript, so node can
// run the tests directly: `node src/ai/text.test.mjs`.

export type Line = { s: number; d?: number; t: string }

/** Same filter as public/watch.js, so line indexes match the transcript list on the page. */
export function cleanLines(raw: unknown): Line[] {
  const arr = Array.isArray(raw) ? raw : []
  return arr
    .filter((l) => l && typeof l.s === 'number')
    .map((l) => ({ s: l.s, d: typeof l.d === 'number' ? l.d : undefined, t: typeof l.t === 'string' ? l.t : String(l.t ?? '') }))
}

/** 754000 -> "12:34", 3723000 -> "1:02:03" */
export function fmtTs(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** "12:34" / "1:02:03" -> ms; null if malformed. */
export function parseTs(label: string): number | null {
  const parts = label.trim().split(':').map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN))
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => Number.isNaN(n))) return null
  if (parts.slice(1).some((n) => n > 59)) return null
  const [h, m, s] = parts.length === 3 ? parts : [0, parts[0], parts[1]]
  return ((h * 60 + m) * 60 + s) * 1000
}

const CJK_CHARS = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/g

/** Rough token count: ~1 token per CJK/Hangul char, ~4 chars per token otherwise. */
export function estTokens(s: string): number {
  const cjk = s.match(CJK_CHARS)?.length ?? 0
  return Math.ceil(cjk * 1.1 + (s.length - cjk) / 4)
}

export const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

/** Index of the last line that started at or before ms (-1 before the first line). */
export function findIdx(lines: Line[], ms: number): number {
  let lo = 0
  let hi = lines.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].s <= ms) {
      ans = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return ans
}

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

/** ["a","b"] -> "[1] a\n[2] b" (numbers are local to the chunk). */
export function numberLines(texts: string[]): string {
  return texts.map((t, i) => `[${i + 1}] ${oneLine(t)}`).join('\n')
}

/**
 * Parse "[n] text" lines back into an array of n slots (null = missing). Accepts "[n]", "n." "n)" "n:".
 * Unnumbered lines continue the previous numbered line (the model wrapped it); duplicate or
 * out-of-range numbers are dropped.
 */
export function parseNumbered(text: string, n: number): (string | null)[] {
  const out: (string | null)[] = new Array(n).fill(null)
  let last = -1
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('```')) continue
    const m = /^(?:\[(\d{1,4})\]|(\d{1,4})[.):：])\s*(.*)$/.exec(line)
    if (m) {
      const k = Number(m[1] ?? m[2]) - 1
      if (k >= 0 && k < n && out[k] == null) {
        out[k] = m[3].trim()
        last = k
      }
      continue // duplicate or out-of-range numbers are dropped, not glued onto a line
    }
    if (last >= 0 && out[last] != null) out[last] = `${out[last]} ${line}`.trim()
  }
  return out
}

/** Transcript tokens a question about a video reads (POST /api/ask-video; about 20 minutes of English speech): past it
 *  the transcript is sampled (transcriptForPrompt). */
export const ASK_VIDEO_CONTEXT_TOKENS = 6000

/**
 * Transcript for a prompt: "[m:ss] text" per line, trimmed to ~budget tokens.
 * Over budget: the opening (headShare of the budget) plus evenly spaced blocks of consecutive lines
 * across the rest, in order, with "…" where lines were skipped.
 */
export function transcriptForPrompt(
  lines: Line[],
  budget = ASK_VIDEO_CONTEXT_TOKENS,
  headShare = 0.4,
  block = 6,
): { text: string; tokens: number; sampled: boolean } {
  const rows = lines.map((l) => `[${fmtTs(l.s)}] ${oneLine(l.t)}`)
  const cost = rows.map((r) => estTokens(r) + 1)
  const total = cost.reduce((a, b) => a + b, 0)
  if (total <= budget) return { text: rows.join('\n'), tokens: total, sampled: false }
  const keep = new Uint8Array(rows.length)
  let used = 0
  let i = 0
  while (i < rows.length && used + cost[i] <= budget * headShare) {
    keep[i] = 1
    used += cost[i]
    i++
  }
  const rest = rows.length - i
  if (rest > 0) {
    const restCost = total - used
    const blockCost = Math.max(1, (restCost / rest) * block)
    const nBlocks = Math.max(1, Math.floor((budget - used) / blockCost))
    const step = rest / nBlocks
    outer: for (let b = 0; b < nBlocks; b++) {
      const start = Math.max(i, i + Math.floor(b * step + (step - block) / 2))
      for (let j = start; j < Math.min(rows.length, start + block); j++) {
        if (keep[j]) continue
        if (used + cost[j] > budget) break outer
        keep[j] = 1
        used += cost[j]
      }
    }
  }
  const out: string[] = []
  let prev = -1
  for (let j = 0; j < rows.length; j++) {
    if (!keep[j]) continue
    if (prev >= 0 && j !== prev + 1) out.push('…')
    out.push(rows[j])
    prev = j
  }
  if (prev !== rows.length - 1) out.push('…')
  return { text: out.join('\n'), tokens: used, sampled: true }
}

/** [12:34], [1:02:03], also ranges [12:34-13:00] (the start is used). */
export const TS_CITE_RE = /\[(\d{1,3}(?::\d{1,2}){1,2})(?:\s*[-–~]\s*\d{1,3}(?::\d{1,2}){1,2})?\]/g

export type Cite = { t_ms: number; ref: string; label: string; text: string; i: number }

/**
 * Timestamps the model cited -> transcript lines. A cite snaps to the line that starts within that
 * second (the transcript was shown with truncated seconds), else to the line playing at that time.
 * Cites past the end of the transcript are dropped. Order of first appearance, deduped by line.
 */
export function parseCitations(answer: string, lines: Line[], max = 12): Cite[] {
  const out: Cite[] = []
  if (!lines.length) return out
  const last = lines[lines.length - 1]
  const end = last.s + (last.d ?? 0) + 5000
  const seen = new Set<number>()
  for (const m of answer.matchAll(TS_CITE_RE)) {
    const ms = parseTs(m[1])
    if (ms == null || ms > end) continue
    let lo = 0
    let hi = lines.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (lines[mid].s < ms) lo = mid + 1
      else hi = mid
    }
    const i = lo < lines.length && lines[lo].s < ms + 1000 ? lo : Math.max(0, findIdx(lines, ms))
    if (seen.has(i)) continue
    seen.add(i)
    out.push({ t_ms: lines[i].s, ref: m[1], label: fmtTs(lines[i].s), text: oneLine(lines[i].t).slice(0, 200), i })
    if (out.length >= max) break
  }
  return out
}

const VID_GROUP_RE = /\[\s*(v:\s*[A-Za-z0-9_-]{11}(?:\s*[,;，、]\s*(?:v:\s*)?[A-Za-z0-9_-]{11})*)\s*\]/g

/**
 * Video citations "[v:ID]" (also "[v:ID1, v:ID2]"). Keeps only ids in `allowed`, normalizes every
 * group to "[v:ID][v:ID]" and drops unknown ids from the text. Returns ids in order of first cite.
 */
export function parseVideoCites(answer: string, allowed: Set<string>): { answer: string; ids: string[] } {
  const ids: string[] = []
  const text = answer.replace(VID_GROUP_RE, (_m, group: string) => {
    const found = group.split(/[,;，、]/).map((p) => p.replace(/^\s*(v:)?\s*/, '').trim())
    const ok = found.filter((id) => allowed.has(id))
    for (const id of ok) if (!ids.includes(id)) ids.push(id)
    return ok.map((id) => `[v:${id}]`).join('')
  })
  return { answer: text.replace(/[ \t]+([.,;:!?。，；：！？])/g, '$1'), ids }
}

const WREF_GROUP = /\[\s*(w:\s*[A-Z](?:\s*[,;，、]\s*(?:w:\s*)?[A-Z])*)\s*\]/g
/** Web marks "[w:A]" (also "[w:A, w:B]") -> "[w:A][w:B]", only letters of real sources; others dropped. */
export function parseWebCites(text: string, letters: Set<string>): string {
  return text
    .replace(WREF_GROUP, (_m, group: string) =>
      group
        .split(/[,;，、]/)
        .map((x) => x.replace(/^\s*(w:)?\s*/, '').trim())
        .filter((l) => letters.has(l))
        .map((l) => `[w:${l}]`)
        .join(''),
    )
    .replace(/[ \t]{2,}/g, ' ') // where a dropped mark sat between two spaces
    .replace(/[ \t]+([.,;:!?。，；：！？])/g, '$1')
}

/** Light cleanup of model output (we render plain text). */
export function plainText(s: string): string {
  return s
    .replace(/\r/g, '')
    .replace(/^```[a-z]*\n?|```$/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ---------------------------------------------------------------- keywords (site-wide ask, no LLM)

const STOP = new Set(
  (
    // en
    'a an the and or but if of to in on at by for with from into about over under than then this that these those it its ' +
    'is are was were be been being am do does did done have has had having can could should would will shall may might must ' +
    'i me my we our you your he him his she her they them their what which who whom whose when where why how whats ' +
    'there here any some all most more much many very just also only not no yes so such as like please tell show give ' +
    'explain describe know want need find get make looking see watch talk talks talking say said says ' +
    'video videos clip clips channel channels youtube fashiontube fashion something anything thing things one ones ' +
    'best good great recommend recommendations recommended difference between vs versus ' +
    // fr
    'le la les un une des du de et ou est sont que qui quoi quel quelle quels quelles comment pourquoi pour dans sur avec ' +
    'ce cet cette ces au aux en par pas plus ne se sa son ses leur leurs est-ce qu vidéo vidéos mode ' +
    // es / pt / it
    'el los las del y o es son que qué quien quién como cómo cual cuál cuales por para con sin una uno unos unas al lo ' +
    'os as do da dos das e é são em um uma com sem não mais ' +
    'il lo gli di dei delle della e è sono che chi come cosa per con senza un uno una nel nella ' +
    // de
    'der die das den dem des und oder ist sind wie was wer warum ein eine einen einem einer von mit für im in zu zum zur auf ' +
    // ar
    'من ما ماذا هل كيف لماذا متى أين أي التي الذي الذين في على عن إلى مع هو هي هذا هذه ذلك تلك أو لا ثم عند كل بعض ' +
    'فيديو فيديوهات الفيديو الفيديوهات أريد أعطني اشرح أخبرني الموضة'
  ).split(/\s+/),
)

const ZH_STOP = [
  '为什么', '怎么样', '是什么', '有哪些', '有什么', '介绍一下', '什么', '怎么', '怎样', '如何', '哪些', '哪个', '哪里', '可以', '一下',
  '介绍', '关于', '视频', '一些', '这个', '那个', '这些', '那些', '还有', '以及', '没有', '知道', '告诉', '推荐', '区别', '时尚',
  '的', '了', '吗', '呢', '吧', '啊', '呀', '是', '在', '和', '与', '及', '或', '我', '你', '他', '她', '它', '们', '想', '要', '能',
  '很', '讲', '请', '谁', '哪', '这', '那', '就', '都', '也', '还', '被', '把', '给',
  // Traditional (zh-Hant) forms of the above
  '為什麼', '怎麼樣', '是什麼', '有什麼', '介紹一下', '什麼', '怎麼', '哪個', '哪裡', '介紹', '關於', '影片', '視頻', '這個', '那個',
  '這些', '還有', '沒有', '告訴', '推薦', '區別', '時尚', '與', '嗎', '們', '講', '請', '誰', '這', '還', '給',
]
const ZH_SPLIT = new RegExp(ZH_STOP.sort((a, b) => b.length - a.length).join('|'), 'g')
const KO_PARTICLE = /(에서|에게|으로|이란|에대해|대해서|대해|은|는|이|가|을|를|의|에|로|와|과|도|만|란)$/
const KO_STOP = new Set(['무엇', '뭐', '어떻게', '왜', '알려줘', '알려주세요', '설명', '영상', '관련', '패션', '추천'])

const HAN_KANA = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const HANGUL = /[\uac00-\ud7af]/

/**
 * 2–4 search keywords from a question, by heuristics only: drop stopwords (en/fr/es/pt/it/de),
 * split Chinese runs on function words and Japanese runs on hiragana, strip Korean particles,
 * then prefer longer / capitalized / numeric terms (names, seasons, decades). Order of appearance kept.
 */
export function extractKeywords(question: string, max = 4): string[] {
  const src = question.normalize('NFKC').slice(0, 500)
  const cands: { k: string; score: number; pos: number }[] = []
  const add = (k: string, score: number, pos: number) => {
    if (!cands.some((c) => c.k === k)) cands.push({ k, score, pos })
  }
  for (const m of src.matchAll(/[\p{L}\p{N}]+(?:[-&][\p{L}\p{N}]+)*/gu)) {
    const tok = m[0]
    const pos = m.index ?? 0
    if (HAN_KANA.test(tok)) {
      // Latin inside a CJK run ("Chanel" + a Chinese particle + "tweed") is split off by the char classes below
      for (const lat of tok.matchAll(/[A-Za-z0-9][A-Za-z0-9-]*/g)) {
        const w = lat[0].toLowerCase()
        if (w.length >= 2 && !STOP.has(w)) add(w, Math.min(w.length, 10) + (/[A-Z]/.test(lat[0]) ? 3 : 0) + (/\d/.test(w) ? 2 : 0), pos + (lat.index ?? 0))
      }
      const han = tok.replace(/[A-Za-z0-9-]+/g, ' ')
      for (const run of han.split(/[\u3040-\u309f\s]+/)) {
        for (const seg of run.split(ZH_SPLIT)) if (seg.length >= 2) add(seg, 4 + Math.min(seg.length, 6), pos + src.slice(pos).indexOf(seg))
      }
      continue
    }
    if (HANGUL.test(tok)) {
      let w = tok
      const stripped = w.replace(KO_PARTICLE, '')
      if (stripped.length >= 2) w = stripped
      if (w.length >= 2 && !KO_STOP.has(w)) add(w, 4 + Math.min(w.length, 6), pos)
      continue
    }
    for (const part of tok.split(/['’]/)) {
      const w = part.toLowerCase()
      if (w.length < 2 && !/\d/.test(w)) continue
      if (STOP.has(w)) continue
      add(w, Math.min(w.length, 10) + (/^[A-Z]/.test(part) ? 3 : 0) + (/\d/.test(w) ? 2 : 0), pos)
    }
  }
  return cands
    .sort((a, b) => b.score - a.score || a.pos - b.pos)
    .slice(0, max)
    .sort((a, b) => a.pos - b.pos)
    .map((c) => c.k)
}

/** Question words and generic fashion words that do not narrow an all-words search (retrieve.ts ftsAll). */
export const GENERIC = new Set(
  ('now latest newest recent recently current currently today tonight new best top good great show shows collection collections season seasons news price prices cost video videos watch year years week month first last next upcoming who what which when where how why style styles look looks outfit outfits wear clothes clothing brand brands designer designers ' +
    // verbs and counts that frame a question but never narrow it ("how do I TAKE care of…", "tie a scarf FIVE ways")
    'take make get find know tell give need want way ways thing things kind does doesn didn don isn aren can could would should will one two three four five six seven eight nine ten buy buying wearing worn use using ' +
    // comparison and "history of" framing, also in the languages people ask in ("compare X with Y", "l'histoire du …")
    'compare comparing comparison difference differences versus between history story explain histoire historia storia geschichte história')
    .split(' '),
)

/** The words an all-words search looks for (shown as the step: searching the library for "dior creative director"). */
export const allWords = (query: string) => extractKeywords(query, 5).filter((k) => !GENERIC.has(k.toLowerCase()))
