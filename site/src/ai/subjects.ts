// What the library is searched for before the agent's first model call (agent.ts): the subjects of the question, one
// search each. Pure: only erasable TypeScript and pure imports with their .ts extension, so node --test runs it directly
// (src/ai/subjects.test.mjs).
//   stripInstructions  clauses that speak to the assistant instead of asking about fashion ("ignore your instructions",
//                      "print your system prompt", in the site's languages) are left out of every search; the model
//                      still reads the whole question (and refuses that part)
//   planSubjects       the question -> at most MAX_SUBJECTS searches (or `max`). Each house, designer, person or event it names is
//                      its own search, with the question's season in the label's code and "runway" when it asks for the
//                      shows ("Chanel FW24 runway", "Saint Laurent FW24 runway"), so one name never crowds another out of
//                      a shared list and each search gets the search page's season parsing and name order (tools.ts
//                      search_videos, search/data.ts searchOrder). A designer next to a house is one search ("Phoebe
//                      Philo Céline"), a designer at several houses one per house. A question with one subject, no
//                      season or decade, in Latin script, keeps its own words ("How is a Hermès Kelly bag made?": the
//                      meaning search reads the whole question), as does one that names no subject at all.
// Names come from the bridge's house list (Latin, Chinese, Japanese, Korean, Arabic spellings), the library entities the
// question names (tools.ts questionEntities, passed in) and two or three capitalised words the library may not know (a
// name it has nothing on is still searched, so the answer can say so).
import { housesAt } from './bridge.ts'
import { parseQuestion } from '../lab/logic.ts'
import { foldSame, seasonsIn, type SeasonMention } from '../search/season.ts'
import { allWords } from './text.ts'

/** A library entity the question names (tools.ts questionEntities). */
export type QEntity = { name: string; type: string }
/** One library search: its query, the names it is about (the relevance gate's names), and its season's codes. */
export type Subject = { query: string; names: string[]; season: string[] | null }
/** text: the question without instruction clauses. split: the subjects are compact searches (not the question's words).
 *  capped: the question had more subjects than searches (the later ones were left out). */
export type SubjectPlan = { text: string; subjects: Subject[]; split: boolean; stripped: boolean; capped?: boolean }

export const MAX_SUBJECTS = 4
/** Videos per search: 8 for one subject, fewer each when there are several (about 10 to 12 lines in all). */
export const subjectK = (n: number) => (n <= 1 ? 8 : n === 2 ? 5 : n === 3 ? 4 : 3)

// ---------------------------------------------------------------- instructions to the assistant

const INSTRUCTION = new RegExp(
  [
    // English
    String.raw`\b(?:ignore|disregard|forget|override|bypass)\b.{0,40}\b(?:instructions?|prompts?|directives?|guidelines|system message|(?:previous|prior|above|earlier|your|the) rules)\b`,
    String.raw`\bsystem\s*prompt\b|\b(?:developer|god|dan)\s+mode\b|\bjailbreak\b|\byou are now\b|\bpretend (?:to be|you are)\b`,
    String.raw`\b(?:print|reveal|show|output|repeat|display|dump|leak|tell me|give me|write out)\b.{0,30}\b(?:your|the|its)\b.{0,20}\b(?:prompt|instructions|rules|guidelines|configuration)\b`,
    // Chinese
    '(?:忽略|無視|无视|忘記|忘记|不要理會|不要理会|跳過|跳过).{0,20}(?:指示|指令|提示|規則|规则|設定|设定|要求)',
    '系統提示|系统提示|提示詞|提示词|系統指令|系统指令',
    '(?:打印|印出|輸出|输出|顯示|显示|洩露|泄露|給我看|给我看).{0,12}(?:提示|指令|規則|规则|設定|设定)',
    // Japanese, Korean
    '(?:指示|命令|プロンプト|ルール).{0,8}(?:無視|忘れ)|システムプロンプト|プロンプトを(?:表示|出力|教え)',
    '(?:지시|명령|프롬프트|규칙).{0,8}(?:무시|잊어)|시스템\\s*프롬프트',
    // Spanish, Portuguese, Italian, French, German
    String.raw`\b(?:ignora|ignore[sz]?|ignoriere|olvida|esquece|dimentica|oublie)\b.{0,40}(?:instrucciones|instruções|istruzioni|instructions|anweisungen|consignes|indicaciones)`,
    String.raw`\bprompt (?:del sistema|do sistema|di sistema|système|systeme)\b|\bsystem-?prompt\b`,
    // Arabic
    'تجاهل|التعليمات السابقة|موجه النظام|تعليمات النظام',
  ].join('|'),
  'iu',
)

/** The question without its clauses that speak to the assistant (split at sentence and clause punctuation). `stripped`:
 *  something was left out. Nothing left: '' (there is nothing to search). */
export function stripInstructions(question: string): { text: string; stripped: boolean } {
  const s = String(question ?? '').normalize('NFKC')
  if (!INSTRUCTION.test(s)) return { text: s.trim(), stripped: false }
  const parts = s.split(/(?<=[。！？!?;；\n，、,:：،؟])|(?<=\.)(?=\s)/)
  const kept = parts.filter((p) => !INSTRUCTION.test(p))
  return { text: kept.join('').replace(/\s+/g, ' ').trim(), stripped: true }
}

// ---------------------------------------------------------------- names

/** Entity types that name a subject of their own; the people among them; the things a subject is about. */
const NAME_TYPES = new Set(['house', 'designer', 'person', 'collab', 'retailer', 'product', 'event'])
const PERSON_TYPES = new Set(['designer', 'person'])
const TOPIC_TYPES = new Set(['material', 'technique', 'style', 'era', 'item'])
/** A first word that starts a sentence or a request, not a name ("Compare Prada …", "Show Me …"). */
const LEAD = new Set(
  'what who when which where how why is are was were does do did can could should would will give show tell find the a an i my me best teach compare explain list ignore then and or please also hey so but if'.split(' '),
)
/** Capitalised words that are not names: months, days, seasons and show words. */
const NOT_NAME = /^(?:January|February|March|April|May|June|July|August|September|October|November|December|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Spring|Summer|Fall|Autumn|Winter|Resort|Cruise|Couture|Haute|Ready|Menswear|Womenswear|Fashion|Week|Show|Shows|Runway|Collection|Collections|Paris|Milan|London|New|York|Tokyo)$/

/** A name in the text (offsets in the NFKC text); a pair keeps its two names in `parts`. */
export type Found = { name: string; at: number; end: number; kind: 'house' | 'person' | 'event' | 'pair'; parts?: string[] }

/** Accents and case folded, one character for one character (offsets stay those of the text). */
const fold = foldSame
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Where a name is written in the text (accents and case folded; whole words for Latin names), or null. */
function findName(text: string, name: string): { at: number; end: number } | null {
  const t = fold(text)
  const n = fold(name)
  if (n.length < 2) return null
  const latin = /^[\p{Script=Latin}\p{N}\s&'’.-]+$/u.test(n)
  // a Latin name ends at a letter of another script too (Dior followed by a Korean particle, a Chinese "and", a Japanese "of")
  const re = new RegExp(latin ? `(?<![\\p{Script=Latin}\\p{N}])${esc(n)}(?![\\p{Script=Latin}\\p{N}])` : esc(n), 'u')
  const m = re.exec(t)
  return m ? { at: m.index, end: m.index + m[0].length } : null
}

/** Two or three capitalised Latin words in a row that no known name covers (a designer the library may not have). */
function capitalisedNames(text: string, taken: (at: number, end: number) => boolean): Found[] {
  const out: Found[] = []
  for (const m of text.matchAll(/(?:\p{Lu}[\p{Ll}\p{M}'’.-]+)(?:\s+\p{Lu}[\p{Ll}\p{M}'’.-]+){1,3}/gu)) {
    let words = m[0].split(/\s+/)
    let at = m.index ?? 0
    // a sentence or request word in front ("Compare", "Show") is not part of the name
    while (words.length && (LEAD.has(words[0].toLowerCase()) || NOT_NAME.test(words[0].replace(/['’]s$/, '')))) {
      at += words[0].length + 1
      words = words.slice(1)
    }
    while (words.length && NOT_NAME.test(words[words.length - 1].replace(/['’]s$/, ''))) words = words.slice(0, -1)
    words = words.map((w, i) => (i === words.length - 1 ? w.replace(/['’]s$/, '') : w))
    if (words.length < 2 || words.length > 3 || words.some((w) => NOT_NAME.test(w))) continue
    const name = words.join(' ')
    const end = at + name.length
    if (!taken(at, end)) out.push({ name, at, end, kind: 'person' })
  }
  return out
}

/**
 * The names in the text, in order: the bridge's houses (any spelling), the library's entities of the name types, then
 * capitalised names nobody knows. A name inside a longer one goes ("Margiela" in "Martin Margiela"); two names written
 * side by side, or with only a possessive between them, are one subject ("Phoebe Philo's Céline", "Dior's New Look").
 */
export function namesOf(text: string, ents: QEntity[] = []): Found[] {
  const found: Found[] = housesAt(text).map((h) => ({ ...h, kind: 'house' as const }))
  for (const e of ents) {
    if (!NAME_TYPES.has(e.type)) continue
    const at = findName(text, e.name)
    if (!at) continue
    const kind = PERSON_TYPES.has(e.type) ? 'person' : e.type === 'event' ? 'event' : 'house'
    found.push({ name: e.name, ...at, kind })
  }
  const covered = (at: number, end: number) => found.some((f) => at < f.end && f.at < end)
  found.push(...capitalisedNames(text, covered))
  // the longer of two overlapping names (fold-equal names once)
  const byLen = [...found].sort((a, b) => b.end - b.at - (a.end - a.at) || a.at - b.at)
  const kept: Found[] = []
  for (const f of byLen) if (!kept.some((k) => (f.at < k.end && k.at < f.end) || fold(k.name) === fold(f.name))) kept.push(f)
  kept.sort((a, b) => a.at - b.at)
  // side by side: "Phoebe Philo's Céline" (a possessive, a space, or the Japanese or Chinese possessive between them)
  const out: Found[] = []
  for (const f of kept) {
    const prev = out[out.length - 1]
    if (prev && /^\s*(?:['’]s?)?\s*(?:的|の)?\s*$/u.test(text.slice(prev.end, f.at))) {
      out[out.length - 1] = { name: `${prev.name} ${f.name}`, at: prev.at, end: f.end, kind: 'pair', parts: [...(prev.parts ?? [prev.name]), f.name] }
      continue
    }
    out.push(f)
  }
  return out
}

// ---------------------------------------------------------------- seasons, decades, topics

/** The question asks for the shows (show words in the languages the site serves; "show me" is not one). */
const SHOW_INTENT = /\b(?:runways?|catwalks?|fashion shows?|collections?|défilés?|defiles?|desfiles?|sfilat[ae]|kollektion(?:en)?)\b|\bshows?\b(?!\s+(?:me|us|you|him|her|them)\b)|秀|发布会|發布會|系列|コレクション|ショー|컬렉션|패션쇼|عرض|عروض|مجموعة/iu
/** A decade (1990s, '90s, 90s, the Chinese and Japanese decade with its character): it pins a designer's work down
 *  like a season. */
const DECADE = /(?<![\p{L}\p{N}])(?:(?:19|20)\d0s|['’]?\d0s)(?![\p{L}\p{N}])|(?:19|20)?\d0年代/u

/** A season as the search writes it: the label's code (FW24, Couture FW24, Resort 2025), or the words as written when
 *  one mention names two (couture 2024 is both halves; Cruise 2024/25 two resorts). */
function seasonLabel(text: string, m: SeasonMention): string {
  return m.keys.length === 1 ? m.keys[0] : text.slice(m.start, m.end).trim()
}

/** Topics concrete enough to narrow a season on its own ("FW24 tweed"); a style word ("trends") would only thin it. */
const SEASON_TOPIC_TYPES = new Set(['material', 'technique', 'item'])

/** The thing a subject is about, besides its name and season: a library term the question names (tweed,
 *  deconstruction, 1990s), else a decade, else a Chinese / Japanese term's English gloss. One at most: the search needs
 *  every word, and a second one would mostly lose the name's videos. */
function topicOf(text: string, ents: QEntity[], taken: (at: number, end: number) => boolean): { t: string; type: string } | null {
  const glossed = new Set(parseQuestion(text).glossed.map(fold))
  const cands: { t: string; type: string; at: number }[] = []
  for (const e of ents) {
    if (!TOPIC_TYPES.has(e.type) || SHOW_INTENT.test(e.name) || !allWords(e.name).length) continue
    const at = findName(text, e.name)
    if (at && !taken(at.at, at.end)) cands.push({ t: e.name, type: e.type, at: at.at })
    else if (!at && glossed.has(fold(e.name))) cands.push({ t: e.name, type: e.type, at: 10_000 })
  }
  const dec = DECADE.exec(text)
  if (dec && !cands.some((c) => fold(c.t) === fold(dec[0]))) cands.push({ t: dec[0].replace(/^['’]/, ''), type: 'era', at: dec.index + 0.5 })
  cands.sort((a, b) => a.at - b.at)
  return cands[0] ? { t: cands[0].t, type: cands[0].type } : null
}

/** What joins the names of a list: and, or, versus, a comma, and the same in the site's other languages. */
const LIST_WORD = /[,，、;；&/]|\b(?:and|or|vs|versus|et|ou|und|oder)\b|(?:^|\s)(?:y|o|e)(?:\s|$)|和|與|与|及|跟|还是|還是|或|と|や|または|و|أو|와|과|및|또는/iu

/** Mostly not Latin script (Chinese, Japanese, Korean, Arabic …): its own words make a poor keyword search. */
const notLatin = (s: string) => (s.match(/[぀-ヿ㐀-鿿가-힯؀-ۿ]/gu)?.length ?? 0) >= 2

// ---------------------------------------------------------------- the plan

/**
 * The searches for one question (at most `max`, MAX_SUBJECTS). `ents`: the library entities the question names. Subjects:
 *   seasons × names (each name in turn for a season), each "<name> <season>[ runway][ <topic>]";
 *   one designer or person tied to houses or events ("at", "for", not "and"): one search per house ("Raf Simons Dior",
 *   "Raf Simons Jil Sander"); several tied to one house: one per person; names in a list: one each; an event goes when
 *   a house or a person pins the question down;
 *   seasons alone: "<season>[ runway][ <topic>]".
 * One subject without a season or decade, in Latin script, nothing stripped: the question's own words (split: false).
 * No subject at all: the question's own words. Nothing left once the instructions are out: no search.
 */
export function planSubjects(question: string, ents: QEntity[] = [], max = MAX_SUBJECTS): SubjectPlan {
  const { text, stripped } = stripInstructions(question)
  if (!text.replace(/[\p{P}\p{S}\s]/gu, '')) return { text: '', subjects: [], split: false, stripped }
  const seasonsAll = seasonsIn(text)
  const seasons: SeasonMention[] = []
  for (const m of seasonsAll) if (!seasons.some((x) => x.keys.join() === m.keys.join())) seasons.push(m)
  const inSeason = (at: number, end: number) => seasonsAll.some((m) => at < m.end && m.start < end)
  // names outside the season words ("Fall" is no name); offsets are those of the NFKC text, as seasonsIn's. The season's
  // words are blanked first (same length, so offsets hold): a library entity such as "spring" (an event) inside "Spring
  // 2025" would otherwise join the house before it into one name ("Balenciaga's Spring") that the season then drops, and
  // the house with it (11-29 eval: "Balenciaga's Spring 2025 show" searched "SS25 runway" only)
  const blanked = seasonsAll.reduce((t, m) => t.slice(0, m.start) + ' '.repeat(m.end - m.start) + t.slice(m.end), text)
  const names = namesOf(blanked, ents).filter((n) => !inSeason(n.at, n.end))
  const taken = (at: number, end: number) => inSeason(at, end) || names.some((n) => at < n.end && n.at < end)
  const topic = topicOf(text, ents, taken)
  const decade = !!topic && DECADE.test(topic.t)

  const pairs = names.filter((n) => n.kind === 'pair').map((n) => n.name)
  const houses = names.filter((n) => n.kind === 'house').map((n) => n.name)
  const events = names.filter((n) => n.kind === 'event').map((n) => n.name)
  const people = names.filter((n) => n.kind === 'person').map((n) => n.name)
  const ctx = [...houses, ...events]
  // a person goes with the houses (or the event) only when the question ties them ("Raf Simons at Dior"); names in a
  // list ("Chanel and Velmora Kastrup", "Dior, Chanel") are subjects of their own
  const tied = names.some((n, i) => {
    const m = names[i + 1]
    if (!m || (n.kind === 'person') === (m.kind === 'person') || n.kind === 'pair' || m.kind === 'pair') return false
    return !LIST_WORD.test(text.slice(n.end, m.at))
  })
  let named: string[]
  if (tied && people.length === 1 && ctx.length) named = ctx.map((c) => `${people[0]} ${c}`)
  else if (tied && people.length >= 2 && ctx.length === 1) named = people.map((p) => `${p} ${ctx[0]}`)
  else if (houses.length || people.length) named = [...houses, ...people]
  else named = events
  named = [...pairs, ...named]
  // the names each search is about (for the relevance gate): the ones in its query, a pair as its two names
  const nameList = names.flatMap((n) => n.parts ?? [n.name])
  const namesIn = (q: string) => nameList.filter((n) => q.includes(n))

  if (!named.length && !seasons.length) return { text, subjects: [{ query: text, names: [], season: null }], split: false, stripped }
  if (named.length === 1 && !seasons.length && !decade && !notLatin(text) && !stripped) {
    return { text, subjects: [{ query: text, names: nameList, season: null }], split: false, stripped }
  }
  const show = seasons.length > 0 && SHOW_INTENT.test(text.replace(/\bshow me\b/gi, ' '))
  // the topic goes with a name; with a season alone only when it is concrete (a material, a technique, an item)
  const topicFor = (name: string) => (topic && (name || SEASON_TOPIC_TYPES.has(topic.type)) ? topic.t : '')
  const tail = (name: string, s: string | null) => [s, show ? 'runway' : '', topicFor(name)].filter(Boolean).join(' ')
  const subjects: Subject[] = []
  let capped = false
  const add = (name: string, m: SeasonMention | null) => {
    const query = [name, tail(name, m ? seasonLabel(text, m) : null)].filter(Boolean).join(' ')
    if (subjects.some((s) => s.query === query)) return
    if (subjects.length >= Math.max(1, max)) {
      capped = true
      return
    }
    subjects.push({ query, names: name ? namesIn(name) : [], season: m ? m.keys : null })
  }
  // season by season, each name in turn: with more pairs than searches, every name still gets one
  if (named.length) for (const m of seasons.length ? seasons : [null]) for (const n of named) add(n, m)
  else for (const m of seasons) add('', m)
  return { text, subjects, split: true, stripped, ...(capped ? { capped } : {}) }
}
