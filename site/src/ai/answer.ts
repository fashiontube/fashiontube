// The answer engine's pure part (Ask v5). Imports only other pure modules (text.ts, ../lab/logic.ts) and only
// erasable TypeScript, so node runs the tests directly (src/ai/agent.test.mjs).
//   questionLang   the language a question is written in: the answer follows it; the UI language only when unclear
//   subjectWords / gateAnchors / isRelevant / strengthOf
//                  the relevance gate: a video is about the question when its vector score clears the read embedding
//                  profile's floor (exact cosine, embed-model.ts: g256 0.76; the caller passes it) or the
//                  question's subject is in its title or tags (lab/logic tieOf: the subject's names, or 2
//                  of its words; a season by the card's own season, in any spelling). Library strength = how many
//                  of the videos a search showed pass it (weak: < 3).
//   cleanBlocks    the model's structured parts (facts, steps, list, compare, timeline) -> checked, capped components;
//                  marks inside them checked like the body's ([v:ID] only ids shown this turn, [w:X] only real letters)
//   playOf         the "Play all" link: a lab-shaped question -> /guides/play?q=…&shape=…; else the cited videos ->
//                  /guides/play?ids=…&t=<headline> (at most 12)
//   kindOf         answer | watch (the viewer asked for videos) | path (an ordered list) | brief (what is hot)
//   normalizeMessages  the conversation as the model gets it (an unanswered question is dropped, never merged)
import { buildAnchors, decideShape, parseQuestion, tieOf, type Anchors, type Shape } from '../lab/logic.ts'
import { extractKeywords, oneLine, parseVideoCites, parseWebCites, plainText } from './text.ts'
import { cardSeasons, seasonFit } from '../search/season.ts'

// ---------------------------------------------------------------- the question's language

/** Characters that exist only in Traditional / only in Simplified Chinese (pairs in the same order). */
const TRAD = '們這個麼為說來時會與後學體國還點對樣裡發開關間門見長東車書買賣讓請識讀變總經過應該當從無實現覺錢錯戰歲顯飾裝貴質襯褲襪帶顏設計風麗紅綠藍黃傳統條場視頻誰嗎現創監髮臉膚級訂舊單參區戶頭腳兒衛線網價鑽寶圍紗綢織絲氣溫'
const SIMP = '们这个么为说来时会与后学体国还点对样里发开关间门见长东车书买卖让请识读变总经过应该当从无实现觉钱错战岁显饰装贵质衬裤袜带颜设计风丽红绿蓝黄传统条场视频谁吗现创监发脸肤级订旧单参区户头脚儿卫线网价钻宝围纱绸织丝气温'
const TRAD_SET = new Set(TRAD)
const SIMP_SET = new Set(SIMP)

/** Function words per Latin-script language (lower case). */
const WORDS: Record<string, Set<string>> = {
  en: new Set('the a an is are was were what how why where which who when do does did i my you your of to in on and with for can should it this that best between'.split(' ')),
  fr: new Set('le la les des du une est sont quel quelle quels quelles comment pourquoi où que qui avec pour dans sur au aux je mon ma mes vous votre histoire entre'.split(' ')),
  es: new Set('el los las del una es son qué cómo por dónde cuál cuáles quién con para mi mis tu su sus yo historia lo hay'.split(' ')),
  pt: new Set('o os da do das dos um uma é são como onde qual quais quem com para meu minha você seu sua não história'.split(' ')),
  it: new Set('il lo gli della delle del di che come perché dove quale quali chi con per nel nella mio mia sono è storia tra'.split(' ')),
  de: new Set('der die das den dem des und ist sind wie was wo warum welche welcher wer mit für nicht ich mein meine ein eine einen geschichte zwischen'.split(' ')),
}
const ACCENTS: [RegExp, string, number][] = [
  [/[çêëîïûœ]/g, 'fr', 0.5],
  [/[ñ¿¡]/g, 'es', 1],
  [/[ãõ]/g, 'pt', 1],
  [/[ßäöü]/g, 'de', 0.5],
  [/[ìò]/g, 'it', 0.5],
]

/**
 * The language a question is written in, as a UI language code (en, zh, zh-Hant, ja, ko, es, pt, de, fr, it, ar), or
 * null when it cannot be told (a bare name, a link): then the answer uses the UI language. Kana -> Japanese, Hangul ->
 * Korean, Arabic script -> Arabic, Han -> Chinese (Traditional or Simplified by the characters only one script has; a
 * tie takes the UI's Chinese, else Traditional), Latin -> the language with the most function words. A Latin brand name
 * inside a Chinese question does not make it English: CJK characters weigh against twice the Latin word count.
 */
export function questionLang(question: string, ui = 'en'): string | null {
  const s = String(question ?? '').normalize('NFKC')
  const n = (re: RegExp) => s.match(re)?.length ?? 0
  const kana = n(/[぀-ヿ]/g)
  const hangul = n(/[가-힯ᄀ-ᇿ]/g)
  const han = n(/[㐀-䶿一-鿿豈-﫿]/g)
  const arabic = n(/[؀-ۿݐ-ݿ]/g)
  const latinWords = (s.match(/[A-Za-zÀ-ÿ]+(?:['’][A-Za-zÀ-ÿ]+)?/g) ?? []).length
  const latinWeight = latinWords * 2
  if (kana >= 1 && kana + han >= latinWeight) return 'ja'
  if (hangul >= 2 && hangul >= latinWeight) return 'ko'
  if (arabic >= 2 && arabic >= latinWeight) return 'ar'
  if (han >= 2 && han >= latinWeight) {
    let t = 0
    let sp = 0
    for (const ch of s) {
      if (TRAD_SET.has(ch)) t++
      else if (SIMP_SET.has(ch)) sp++
    }
    if (t > sp) return 'zh-Hant'
    if (sp > t) return 'zh'
    return ui === 'zh' ? 'zh' : 'zh-Hant'
  }
  if (!latinWords) return null
  const low = s.toLowerCase().replace(/’/g, "'")
  const score: Record<string, number> = { en: 0, fr: 0, es: 0, pt: 0, it: 0, de: 0 }
  for (const w of low.split(/[^a-zà-ÿ']+/)) {
    if (!w) continue
    const base = w.replace(/'.*$/, '')
    for (const [lang, set] of Object.entries(WORDS)) if (set.has(w) || set.has(base)) score[lang]++
  }
  score.fr += (low.match(/\b(?:l|d|qu|c|j|n|s)'[a-zà-ÿ]/g) ?? []).length // l'histoire, qu'est-ce
  for (const [re, lang, w] of ACCENTS) score[lang] += (low.match(re)?.length ?? 0) * w
  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1])
  const [best, second] = ranked
  if (best[1] < 1) return null
  if (best[1] === second[1]) return ranked.filter(([, v]) => v === best[1]).some(([l]) => l === ui) ? ui : 'en'
  return best[0]
}

// ---------------------------------------------------------------- relevance gate and library strength

/** Words that frame a question but never tell what it is about (lab/logic topicWords drops the genre words). */
const WEAK = new Set(
  ('take make get find know tell give need want way ways thing things kind does doesn didn don isn aren can could would should will shall may might ' +
    'much many more most very really also just like good best better great new old latest current now today first second third last next ' +
    'one two three four five six seven eight nine ten look looks looking wear wearing worn use using used buy buying bought show shows video videos watch ' +
    'difference compare versus work works mean means meaning explain about tips guide getting start begin teach learn learning zero scratch ' +
    'minute minutes hour hours day days week weeks month hot trending key made received happened become became hi hello please')
    .split(' '),
)

/** The question's subject words (keywords minus framing words and small numbers), in the order written. */
export function subjectWords(text: string): string[] {
  return extractKeywords(String(text ?? ''), 6).filter((k) => !WEAK.has(k.toLowerCase()) && !/^\d{1,3}$/.test(k))
}

/** What ties a video to this text: its subject words, plus names the library knows for it (entities, houses). */
export function gateAnchors(text: string, names: string[] = []): Anchors {
  return buildAnchors(subjectWords(text).join(' '), names)
}

export type GateRow = { video_id: string; title?: string | null; facts?: string | null }

/** Words of a season or of "the show" in a query (FW24, 2024, fall, runway, collection, and the show words of the
 *  site's other languages). */
const SEASON_WORD = /^(?:(?:fw|aw|ss|pf)\d{2}|(?:19|20)\d{2}|fall|autumn|winter|spring|summer|resort|cruise|couture|haute|prefall)$/
const SHOW_WORD = /^(?:runways?|shows?|catwalks?|collections?|defiles?|défilés?|desfiles?|sfilat[ae]|rtw|秀|大秀|秀场|秀場|发布会|發布會|系列|コレクション|ショー|컬렉션|쇼|패션쇼)$/u

/** The anchors without the season's and the show's words: with the query's season known (search/season.ts), a card's
 *  own season stands for them, in any spelling ("Fall-Winter 2024/25" is FW24), instead of the words themselves. */
function withoutSeason(a: Anchors): Anchors {
  const words = a.words.filter((w) => !SEASON_WORD.test(w) && !SHOW_WORD.test(w))
  return { ...a, words, need: Math.min(2, words.length) }
}

/**
 * About the question: vector score over the floor, or the subject's names / words in the title or tags. `season`: the
 * query's season codes (search/season.ts querySeason keys): a name ties whatever the card's season (the search page's
 * order puts that season first; the lookup line says which); other words only on a card not of another season; the
 * season alone ("FW24 runway") on a card of that season.
 */
export function isRelevant(r: GateRow, a: Anchors, score: number | undefined, floor: number, season?: string[]): boolean {
  if (score != null && score >= floor) return true
  if (!season?.length) return tieOf(r, a) != null
  const s = withoutSeason(a)
  if (s.phrases.length) return tieOf(r, s) != null
  const fit = seasonFit(season, cardSeasons(r.title, r.facts))
  if (s.words.length) return fit !== -1 && tieOf(r, s) != null
  return fit === 1
}

const normHay = (s: string | null | undefined) =>
  ` ${(s ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `

/**
 * The gate for Shorts, stricter than for videos (a Short is shown as is; the model never reads it first). A question
 * that names a house or a person: that name in the Short's title or tags AND one of the question's other subject words
 * ("Dior" alone lets a foundation ad into a question about the Bar jacket). Otherwise every subject word (up to 3),
 * a hyphenated one as a whole ("white T-shirts" is not "white shirts"). CJK words count as substrings.
 */
export function shortsGate(text: string, names: string[]): (r: GateRow) => boolean {
  const phrases = [...new Set(names.map((n) => normHay(n).trim()).filter((n) => n.length >= 3))]
  const nameWords = new Set(phrases.flatMap((p) => p.split(' ')))
  const words = subjectWords(text)
    .map((w) => normHay(w).trim())
    .filter((w) => w && !nameWords.has(w) && !w.split(' ').every((x) => nameWords.has(x)))
  const has = (hay: string, w: string) => (/^[\p{Script=Latin}\p{N} ]+$/u.test(w) ? hay.includes(` ${w} `) || hay.includes(` ${w.replace(/s$/, '')} `) : hay.includes(w))
  if (!phrases.length && !words.length) return () => false
  return (r) => {
    const hay = `${normHay(r.title)}|${normHay(r.facts)}`
    if (phrases.length) return phrases.some((p) => hay.includes(` ${p} `)) && (!words.length || words.some((w) => has(hay, w)))
    return words.slice(0, 3).every((w) => has(hay, w))
  }
}

/**
 * How a shown video ties to the question, for the model's lookup line: the name it carries, the subject words it has
 * and the ones it lacks ("matches: winter, wedding · missing: scotland"), or a meaning match. The model decides
 * whether the missing part matters (a bridal-gown film has "winter wedding" but is no use to a guest). `season`: the
 * query's season codes: the card's own season is said instead of its season words ("season FW24", "other season:
 * SS24", "season not stated").
 */
export function tieNote(r: GateRow, a: Anchors, score: number | undefined, floor: number, season?: string[]): string {
  const hay = `${normHay(r.title)}|${normHay(r.facts)}`
  const has = (w: string) => hasTerm(hay, w)
  const aa = season?.length ? withoutSeason(a) : a
  const names = aa.phrases.filter(has)
  const inName = (w: string) => names.some((n) => n.split(' ').includes(w))
  const hit = aa.words.filter((w) => has(w) && !inName(w))
  const miss = aa.words.filter((w) => !has(w) && !inName(w))
  const own = season?.length ? cardSeasons(r.title, r.facts) : []
  const fit = season?.length ? seasonFit(season, own) : 0
  const parts = [
    names.length ? `about ${names.join(', ')}` : '',
    season?.length ? (fit === 1 ? `season ${season[0]}` : fit === -1 ? `other season: ${own.slice(0, 2).join(', ')}` : 'season not stated') : '',
    hit.length ? `matches: ${hit.join(', ')}` : '',
    score != null && score >= floor ? `meaning match ${score.toFixed(2)}` : '',
    miss.length ? `missing: ${miss.join(', ')}` : '',
  ].filter(Boolean)
  return parts.join(' · ')
}

/** A term in a normalized title/tags text: Latin words and numbers whole (a Han or kana neighbour is a boundary too:
 *  Chanel and FW written in Chinese around 2024 still has 2024), other scripts as a substring. */
function hasTerm(hay: string, w: string): boolean {
  if (!/^[\p{Script=Latin}\p{N} ]+$/u.test(w)) return hay.includes(w)
  const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\p{Script=Latin}\\p{N}])${esc}(?![\\p{Script=Latin}\\p{N}])`, 'u').test(hay)
}

/** A season code (FW24, AW23, SS25, PF24) or a year: a term that pins one show or one year down. */
const SEASON_OR_YEAR = /^(?:(?:fw|aw|ss|pf)\d{2}|(?:19|20)\d{2})$/

/**
 * How many of the question's season, year and name terms a video lacks: tieNote's "missing", counting only the terms
 * that pin the subject down (FW24, 2024, Chanel), not the others ("runway", "review"). A name is there when it is in the
 * title or tags as written or word by word. The agent access search puts the videos that lack none first.
 */
export function missingPins(r: GateRow, a: Anchors, season?: string[]): number {
  const hay = `${normHay(r.title)}|${normHay(r.facts)}`
  const has = (w: string) => hasTerm(hay, w)
  // the question names a season (search/season.ts querySeason keys): a video of that season in any spelling has its
  // season and year terms (FW24 asked, "Fall-Winter 2024/25" in the title; Fall/Winter 2024 asked, FW24 in the labels)
  // and a video of only other seasons lacks them all, whatever year its title shows (Spring Summer 2024 for Fall 2024)
  const fit = season?.length ? seasonFit(season, cardSeasons(r.title, r.facts)) : 0
  const pins = fit === 1 ? 0 : a.words.filter((w) => SEASON_OR_YEAR.test(w) && (fit === -1 || !has(w))).length
  const names = a.phrases.filter((p) => !has(p) && !p.split(' ').every(has)).length
  return pins + names
}

/** Library strength: how many of the rows pass the gate. */
export function strengthOf(rows: GateRow[], a: Anchors, scores: Record<string, number> | undefined, floor: number): number {
  return rows.filter((r) => isRelevant(r, a, scores?.[r.video_id], floor)).length
}
export const WEAK_LIBRARY = 3

// ---------------------------------------------------------------- blocks

export type Block =
  | { type: 'facts'; title?: string; rows: { k: string; v: string }[] }
  | { type: 'steps'; title?: string; items: { title: string; text: string }[] }
  | { type: 'list'; title?: string; items: { name: string; note: string }[] }
  | { type: 'compare'; title?: string; a: string; b: string; rows: { k: string; a: string; b: string }[] }
  | { type: 'timeline'; title?: string; items: { when: string; what: string }[] }
export type BlockType = Block['type']
export const BLOCK_TYPES: BlockType[] = ['facts', 'steps', 'list', 'compare', 'timeline']
export const MAX_BLOCKS = 2
const CAP: Record<BlockType, number> = { facts: 6, steps: 7, list: 8, compare: 6, timeline: 8 }
const ALIAS: Record<string, BlockType> = {
  fact: 'facts', facts: 'facts', quick_facts: 'facts', keyfacts: 'facts', key_facts: 'facts',
  steps: 'steps', step: 'steps', howto: 'steps', how_to: 'steps',
  list: 'list', items: 'list', bullets: 'list',
  compare: 'compare', comparison: 'compare', versus: 'compare', vs: 'compare', table: 'compare',
  timeline: 'timeline', history: 'timeline', dates: 'timeline',
}

/** Checks the marks in one piece of block text: [v:ID] only for allowed ids, [w:X] only for real letters. */
export type Marks = { ids: Set<string>; letters: Set<string> }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const pick = (o: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) {
    const v = o[k]
    if (typeof v === 'string' || typeof v === 'number') return String(v)
  }
  return ''
}
/** A label: one line, no marks, no markdown, capped. */
const label = (s: string, max: number) => {
  // a list marker the model wrote ("1. ", "- ", "• "), never the digits of a year
  const t = oneLine(plainText(s).replace(/\[(?:v|w):[^\]]*\]/g, '').replace(/^\s*(?:[-*•]\s+|\d{1,2}[.)]\s+)/, ''))
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

/**
 * One block from the model -> a checked block, or null when it is malformed or too thin (a list of one is not a list).
 * Loose shapes are accepted (rows as [k, v] pairs, items as "Name: note" strings, common key aliases). Cited ids
 * found in the text are added to `cited` in order.
 */
export function cleanBlock(raw: unknown, m: Marks, cited: string[] = []): Block | null {
  if (!isObj(raw)) return null
  const type = ALIAS[String(raw.type ?? raw.kind ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')]
  if (!type) return null
  /** Text that may carry marks: checked, one line, capped. */
  const text = (s: string, max: number) => {
    const v = parseVideoCites(oneLine(plainText(s)), m.ids)
    for (const id of v.ids) if (!cited.includes(id)) cited.push(id)
    const t = parseWebCites(v.answer, m.letters).trim()
    return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
  }
  const title = label(pick(raw, ['title', 'heading', 'label']), 80)
  const list = (v: unknown) => (Array.isArray(v) ? v : []).slice(0, 12)
  const rowsIn = list(raw.rows ?? raw.items ?? raw.facts ?? raw.entries ?? raw.steps)
  const withTitle = <T extends Block>(b: T): T => (title ? { ...b, title } : b)
  const cap = CAP[type]
  switch (type) {
    case 'facts': {
      const rows = rowsIn
        .map((r) => (Array.isArray(r) ? { k: label(String(r[0] ?? ''), 40), v: text(String(r[1] ?? ''), 220) } : isObj(r) ? { k: label(pick(r, ['k', 'key', 'label', 'name', 'title']), 40), v: text(pick(r, ['v', 'value', 'text', 'note']), 220) } : null))
        .filter((r): r is { k: string; v: string } => !!r && !!r.k && !!r.v)
        .slice(0, cap)
      return rows.length >= 2 ? withTitle({ type, rows }) : null
    }
    case 'steps': {
      const items = rowsIn
        .map((r) => {
          if (typeof r === 'string') {
            const [h, ...rest] = r.split(/:\s+/)
            return rest.length && h.length <= 60 ? { title: label(h, 80), text: text(rest.join(': '), 300) } : { title: '', text: text(r, 300) }
          }
          return isObj(r) ? { title: label(pick(r, ['title', 'step', 'name', 'heading']), 80), text: text(pick(r, ['text', 'detail', 'details', 'description', 'how', 'note']), 300) } : null
        })
        .filter((r): r is { title: string; text: string } => !!r && (!!r.text || !!r.title))
        .slice(0, cap)
      return items.length >= 2 ? withTitle({ type, items }) : null
    }
    case 'list': {
      const items = rowsIn
        .map((r) => {
          if (typeof r === 'string') {
            const mm = /^(.{2,60}?)(?:\s[—–-]\s|:\s)(.+)$/.exec(r)
            return mm ? { name: label(mm[1], 80), note: text(mm[2], 220) } : { name: label(r, 80), note: '' }
          }
          return isObj(r) ? { name: label(pick(r, ['name', 'title', 'label', 'item']), 80), note: text(pick(r, ['note', 'text', 'why', 'description', 'detail']), 220) } : null
        })
        .filter((r): r is { name: string; note: string } => !!r && !!r.name)
        .slice(0, cap)
      return items.length >= 2 ? withTitle({ type, items }) : null
    }
    case 'compare': {
      const a = label(pick(raw, ['a', 'left', 'x', 'first']), 60)
      const b = label(pick(raw, ['b', 'right', 'y', 'second']), 60)
      const rows = rowsIn
        .map((r) =>
          Array.isArray(r)
            ? { k: label(String(r[0] ?? ''), 40), a: text(String(r[1] ?? ''), 160), b: text(String(r[2] ?? ''), 160) }
            : isObj(r)
              ? { k: label(pick(r, ['k', 'key', 'aspect', 'label', 'name']), 40), a: text(pick(r, ['a', 'left', 'x']), 160), b: text(pick(r, ['b', 'right', 'y']), 160) }
              : null,
        )
        .filter((r): r is { k: string; a: string; b: string } => !!r && !!r.k && (!!r.a || !!r.b))
        .slice(0, cap)
      return a && b && rows.length >= 2 ? withTitle({ type, a, b, rows }) : null
    }
    case 'timeline': {
      const items = rowsIn
        .map((r) => {
          if (typeof r === 'string') {
            const mm = /^(.{2,24}?)(?::\s|\s[—–-]\s)(.+)$/.exec(r)
            return mm ? { when: label(mm[1], 24), what: text(mm[2], 240) } : null
          }
          return isObj(r) ? { when: label(pick(r, ['when', 'year', 'date', 'period']), 24), what: text(pick(r, ['what', 'event', 'text', 'note']), 240) } : null
        })
        .filter((r): r is { when: string; what: string } => !!r && !!r.when && !!r.what)
        .slice(0, cap)
      return items.length >= 2 ? withTitle({ type, items }) : null
    }
  }
  return null
}

/** The model's blocks -> at most MAX_BLOCKS checked ones (malformed ones dropped). `cited` collects their [v:ID]s. */
export function cleanBlocks(raw: unknown, m: Marks, cited: string[] = []): Block[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) ? [raw] : []
  const out: Block[] = []
  for (const r of list) {
    if (out.length >= MAX_BLOCKS) break
    const b = cleanBlock(r, m, cited)
    if (b) out.push(b)
  }
  return out
}

/**
 * The block a question's shape calls for, as a hint for the brief (the model still decides whether the content has
 * that shape): X versus Y -> compare, a how-to -> steps, where to buy / best … / which ones -> list, a history -> timeline.
 */
export function blockHint(question: string): BlockType | null {
  const q = String(question ?? '')
  if (/\b(compare|comparison|versus|vs\.?|difference between|differ from|better than)\b|对比|對比|比较|比較|区别|區別|差別|差异|差異|違い|比べ|차이|비교|compar|différence|unterschied|differenza|diferencia|diferença|الفرق|قارن/i.test(q)) return 'compare'
  if (/^\s*how (do|can|should|to) (i|you|we|one)?\b|\bhow to\b|\bsteps?\b|\bstep by step\b|怎么|怎麼|如何|步骤|步驟|やり方|方法|하는 법|comment (faire|entretenir|nouer)|cómo|como (cuidar|fazer)|wie (pflege|mache|binde)|come (curare|fare)|كيف/i.test(q)) return 'steps'
  if (/\bwhere (can|do|to) .{0,20}(buy|shop|find)\b|\bbest\b|\bwhich (brands?|shops?|stores?|ones?)\b|\btrends?\b|哪里买|哪裡買|推荐|推薦|趋势|趨勢|どこで|où acheter|dónde comprar|onde comprar|wo kaufe|dove comprare/i.test(q)) return 'list'
  if (/\bhistory\b|\bhow did .{2,40} (start|begin|change|evolve)\b|\bevolution\b|历史|歷史|歴史|역사|histoire|historia|storia|geschichte|história/i.test(q)) return 'timeline'
  return null
}

// ---------------------------------------------------------------- kind and "Play all"

export type Kind = 'answer' | 'watch' | 'path' | 'brief'

/** The answer's layout: the planned form, unless there is nothing to show for it (watch / path need cited videos). */
export function kindOf(form: Kind, cited: number): Kind {
  if (form === 'watch') return cited ? 'watch' : 'answer'
  if (form === 'path') return cited >= 2 ? 'path' : 'answer'
  return form
}

/** The /lab (guides) shape of a question: path, board or syllabus by its rules, or null. `entityType` = the type of the
 *  library entity the question names (a board needs a house or a designer). */
export function labShape(question: string, entityType: string | null): Shape | null {
  return decideShape(parseQuestion(question), entityType)
}

export type Play = { url: string; n: number; minutes: number; shape?: Shape }
export const PLAY_MAX = 12

/**
 * "Play all", for path-like answers and whenever the answer cites 3 or more videos. A lab-shaped question plays the
 * guide built for it (/guides/play?q=…&shape=…); otherwise the cited videos in answer order (/guides/play?ids=…&t=…).
 * n and minutes describe the cited videos (at most 12).
 */
export function playOf(o: { question: string; shape: Shape | null; kind: Kind; cited: { video_id: string; duration: number | null }[]; headline: string }): Play | null {
  const list = o.cited.slice(0, PLAY_MAX)
  const pathy = o.kind === 'path' || !!o.shape
  if (!(list.length >= 3 || (pathy && list.length >= 1))) return null
  const minutes = Math.max(1, Math.round(list.reduce((s, v) => s + (v.duration ?? 0), 0) / 60))
  if (o.shape) return { url: `/guides/play?q=${encodeURIComponent(o.question.trim().slice(0, 300))}&shape=${o.shape}`, n: list.length, minutes, shape: o.shape }
  const t = oneLine(o.headline).slice(0, 120)
  return { url: `/guides/play?ids=${list.map((v) => v.video_id).join(',')}${t ? `&t=${encodeURIComponent(t)}` : ''}`, n: list.length, minutes }
}

// ---------------------------------------------------------------- the conversation

export const MAX_HISTORY = 8
const MAX_USER_CHARS = 600
const MAX_ASSISTANT_CHARS = 1500
type Msg = { role: 'user' | 'assistant'; content: string }

/**
 * Trim, drop leading assistant turns, keep the last `max` messages (MAX_HISTORY) + the question. Two user turns in a row mean the first
 * one was never answered (the page closed mid-answer, or it failed): it is dropped, never merged into the next question
 * (11-15: /ask?q=B opened while A was still unanswered in the tab answered A and B as one). Consecutive assistant turns
 * are merged.
 */
export function normalizeMessages(raw: Msg[], max = MAX_HISTORY): Msg[] {
  const out: Msg[] = []
  for (const m of raw) {
    // web marks refer to the sources of that earlier answer, which the model no longer sees
    const text = m.role === 'assistant' ? String(m.content ?? '').replace(/\s?\[w:[A-Z]\]/g, '') : String(m.content ?? '')
    const content = text.trim().slice(0, m.role === 'user' ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS)
    if (!content) continue
    if (!out.length && m.role !== 'user') continue
    const prev = out[out.length - 1]
    if (prev && prev.role === m.role) {
      if (m.role === 'user') prev.content = content // the earlier question got no answer: the later one replaces it
      else prev.content = `${prev.content}\n\n${content}`.slice(0, MAX_ASSISTANT_CHARS)
    } else out.push({ role: m.role, content })
  }
  let tail = out.slice(-(Math.max(0, Math.floor(max)) + 1))
  while (tail.length && tail[0].role !== 'user') tail = tail.slice(1)
  return tail
}
