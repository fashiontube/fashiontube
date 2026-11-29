// /search, entity pages and guide lists: the pure part (only erasable TypeScript; it imports other pure modules with
// their .ts extension, so `node --test src/search/search.test.mjs` runs it directly).
//   isQuestion        a query that reads as a question: the search page mounts the AI answer at once
//   askKind/ASK_KEYS  the "Ask" chips for a keyword query (i18n keys with {name}), by the entity's type
//   entitySlugCandidates  a query -> the entity slugs it may name exactly (whole query, alias, a house name)
//   arrangeResults    one ordered result window -> duplicates collapsed, re-ranked with the data's priors (entity tag
//                     and name, fashion relevance, featured band, length), the first 12 composed: ≤ 2 per channel, no
//                     channel back to back, short brand clips and (fashion names) beauty videos held back
//                     (deterministic, so paging stays stable)
//   shortMatches      a Short belongs in the search row only with every query word in its title, or the entity's tag
//   topEntityOrder    an entity page's "Top": round-robin over the explaining formats, clips after
//   rankRelated       co-occurrence rows (a bounded sample) -> related names, popular names discounted
//   rankTopics        the names most common among the top results
//   titleGlobs        GLOB patterns that say "the title names this entity" (entity pages: subject first)
//   parseIdList / cleanTitle   /guides/play?ids=&t= input
//   semanticHits      the late vector results of /api/search/semantic, with its I/O injected (tested with fakes)
//   parseSearchMode   /search ?sort=new &date=week|month|year &len=under4|4-20|over20 (unknown values: the default)
//   walkPick / packWalk   the recent walk the date filters and "Newest" search inside (search/data.ts recentWalk)
//   mergeNewest       candidate lists -> one list, newest first
// Nothing here looks at YouTube view or like counts (Developer Policies III.E.4): there is no "most viewed" sort.
import { houseIn, slugify as bridgeSlug } from '../ai/bridge.ts'
import { ALIASES, parseQuestion, slugify } from '../lab/logic.ts'
import { baseLang } from '../lib/home-pick.ts'
import { cardSeasons, querySeason, seasonFit, seasonRestName } from './season.ts'

const ACCENTS = /[\u0300-\u036f]/g

// ---------------------------------------------------------------- question or keywords

/** Words that open a question, per UI language (lower case, compared at the start of the query). */
const Q_START = [
  // en
  'who', 'what', "what's", 'whats', 'when', 'where', "where's", 'why', 'how', "how's", 'is', 'are', 'was', 'were', 'can', 'could', 'should',
  'which', 'whose', 'does', 'do', 'did', 'will', 'would', 'tell me', 'explain', 'teach me', 'show me',
  // es / pt
  'qué', 'que', 'cómo', 'como', 'cuál', 'cuáles', 'quién', 'quiénes', 'dónde', 'cuándo', 'por qué', 'o que', 'o quê', 'por que', 'qual', 'quais',
  'quem', 'onde', 'quando',
  // fr
  "qu'est-ce", 'qu’est-ce', 'quel', 'quelle', 'quels', 'quelles', 'comment', 'pourquoi', 'qui', 'où', 'quand', 'est-ce',
  // de
  'wie', 'was', 'warum', 'wer', 'wo', 'wann', 'welche', 'welcher', 'welches', 'wieso', 'weshalb',
  // it
  'come', 'cosa', "cos'è", 'cos’è', 'perché', 'chi', 'dove', 'quale', 'quali',
  // ar
  'ما', 'ماذا', 'كيف', 'لماذا', 'من', 'أين', 'متى', 'هل', 'أي',
]
const Q_START_RE = new RegExp(`^(?:${Q_START.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=[\\s,،]|$)`, 'iu')
/** Question words inside the text (no spaces in CJK): zh, zh-Hant, ja, ko. */
const Q_INSIDE = /怎么|怎麼|如何|什么|什麼|为什么|為什麼|哪|吗|嗎|谁|誰|是否|呢[?？]?$|どう|なぜ|何(?:が|を|は|で|の|か)|どこ|いつ|ですか|ますか|でしょう|とは[?？]?$|무엇|뭐|어떻게|왜|누구|어디|언제|인가요|나요|까요|일까/u
const CJK_CHAR = /[぀-ヿ㐀-鿿가-힯]/gu

/** Does the query read like a question? It ends with a question mark (also full-width or Arabic), starts with a question word, carries a CJK question
 *  word, or is long (6+ words; 16+ CJK characters count the same). */
export function isQuestion(raw: string): boolean {
  const q = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().replace(/^[¿¡"“'‘(«]+\s*/, '')
  if (!q) return false
  if (/[?？؟]\s*$/.test(q)) return true
  if (Q_START_RE.test(q)) return true
  if (Q_INSIDE.test(q)) return true
  const cjk = q.match(CJK_CHAR)?.length ?? 0
  const words = q.replace(CJK_CHAR, ' ').split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w)).length
  return words + Math.floor(cjk / 3) >= 6
}

// ---------------------------------------------------------------- "Ask" chips

export type AskKind = 'house' | 'designer' | 'style' | 'other'
const STYLE_TYPES = new Set(['style', 'technique', 'era', 'material', 'item', 'garment'])
export const askKind = (type: string | null | undefined): AskKind =>
  type === 'house' ? 'house' : type === 'designer' ? 'designer' : STYLE_TYPES.has(type ?? '') ? 'style' : 'other'

/** May a keyword query have "Ask" chips ("What is {name}?")? Only with a letter or a digit in some script ("👗✨" has
 *  none), and not when it reads as markup (a tag, a character reference, a script address): those chips only repeat the
 *  noise. The search itself is unchanged. */
export function askable(raw: string): boolean {
  const q = String(raw ?? '').normalize('NFKC')
  if (!/[\p{L}\p{N}]/u.test(q)) return false
  return !/[<>]|&#?[a-z0-9]+;|javascript:/i.test(q)
}

/** i18n keys (each with {name}) of the chips for a keyword query, by what the query is. */
export const ASK_KEYS: Record<AskKind, string[]> = {
  house: ['ask.house_known', 'ask.house_now', 'ask.house_seasons'],
  designer: ['ask.designer_start', 'ask.designer_signature'],
  style: ['ask.what', 'ask.teach'],
  other: ['ask.what', 'ask.start', 'ask.new'],
}

// ---------------------------------------------------------------- entity named by the whole query

/** Slugs the query may name exactly: the whole query (two slug rules: "&" as "and" and as a space), its alias, a
 *  house name when the house is the whole query (Chanel in Chinese -> chanel), the glossary's English for a Chinese term
 *  (pattern making in Chinese -> pattern-cutting). Nothing for a query that only contains a name among other words. */
export function entitySlugCandidates(query: string): string[] {
  const q = String(query ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().replace(/^[@#]/, '').replace(/[?？!！.。]+$/, '').trim()
  if (!q || q.length > 80) return []
  const out: string[] = []
  const add = (s: string | null | undefined) => {
    if (s && s.length >= 2 && !out.includes(s)) out.push(s)
  }
  for (const s of [slugify(q), bridgeSlug(q)]) {
    add(s)
    add(ALIASES[s])
  }
  const house = houseIn(q)
  if (house) {
    const hs = bridgeSlug(house)
    const latin = /[A-Za-z]/.test(q)
    // the house is the whole query: same slug, or a CJK-only query of a few characters (a Chinese house name)
    if (hs === bridgeSlug(q) || (!latin && !/\s/.test(q) && [...q].length <= 5)) {
      add(hs)
      add(slugify(house))
      add(ALIASES[hs])
    }
  }
  if (!/[A-Za-z]/.test(q) && !/\s/.test(q) && [...q].length <= 6) {
    const g = parseQuestion(q).glossed
    if (g.length === 1) add(slugify(g[0]))
  }
  // the whole query is one season in any spelling (AW24, Fall/Winter 2024, 2024 + the autumn-winter characters): its page
  const qs = querySeason(q)
  if (qs?.slug && !qs.rest) add(qs.slug)
  return out.slice(0, 8)
}

/** The season page to show for a query that names a house (or a designer, a person) and one season: "Chanel FW24
 *  runway" -> fw24. `name` = the rest of the query once the season and the words that only qualify it (runway, show,
 *  menswear, couture …) are out; `house` = it is a house the bridge knows (no lookup needed); otherwise the caller
 *  checks that `nameSlugs` is a name in the library. null when the query names no season, two seasons, or a season
 *  that is not one page (couture 2024 is two). */
export function seasonCard(query: string): { slug: string; house: boolean; nameSlugs: string[] } | null {
  const qs = querySeason(query)
  if (!qs?.slug || !qs.rest) return null
  const name = seasonRestName(qs)
  if (!name) return { slug: qs.slug, house: true, nameSlugs: [] }
  const h = houseIn(name)
  const house = !!h && bridgeSlug(h) === bridgeSlug(name)
  return { slug: qs.slug, house, nameSlugs: house ? [] : [...new Set([slugify(name), bridgeSlug(name)])].filter((s) => s.length >= 2) }
}

/** Kinds of name next to which a season names a show (a house's, a designer's …). */
export const SEASON_NAME_TYPES = new Set(['house', 'designer', 'person', 'collab', 'event'])

export type EntityRow = { slug: string; type: string; name: string; count: number; facets?: string | null }

/** The first candidate the library has as a real page (3+ videos, not a "ref" leftover). */
export function pickQueryEntity<T extends EntityRow>(cands: string[], found: T[]): T | null {
  const by = new Map(found.map((e) => [e.slug, e]))
  for (const s of cands) {
    const e = by.get(s)
    if (e && e.count >= 3 && e.type !== 'ref') return e
  }
  return null
}

/** Names whose short brand clips may lead their own search (a house's campaign is a fair first result for "prada").
 *  For everything else (a style, a technique, an idea, no entity at all) the query is a concept. */
const NAME_TYPES = new Set(['house', 'designer', 'person', 'collab', 'event', 'venue', 'retailer', 'credit', 'music', 'city'])
export const isConceptQuery = (entityType: string | null | undefined) => !entityType || !NAME_TYPES.has(entityType)

// ---------------------------------------------------------------- result order

export type Arrangeable = {
  video_id: string
  channel_id: string
  title: string | null
  duration_sec: number | null
  content_type?: string | null
  live_status?: string | null
  tier?: string | null
  band_rank?: number | null
  channel_score?: number | null
  fashion_relevance?: number | null
}

/** Title key for duplicate detection: NFKC, lower case, letters and digits only, single spaces. */
export const normTitle = (s: string | null | undefined) =>
  String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

/** b is the better copy of the same video: a featured channel (band 0) over a listed one, then the higher channel
 *  vetting score. Ties keep the one ranked first. */
const betterCopy = (b: Arrangeable, a: Arrangeable) => {
  const ra = a.band_rank ?? 3
  const rb = b.band_rank ?? 3
  if (rb !== ra) return rb < ra
  return (b.channel_score ?? 0) > (a.channel_score ?? 0)
}

/**
 * One card per video seen twice: the same channel with the same title (two uploads of one campaign), or the same
 * title and length (±1 s) on two channels (a re-upload). The better channel's copy stays, at the first copy's place.
 */
export function collapseDuplicates<T extends Arrangeable>(list: T[]): T[] {
  const out: T[] = []
  const at = new Map<string, number>()
  for (const v of list) {
    const t = normTitle(v.title)
    const keys = t ? [`c|${v.channel_id}|${t}`] : [`id|${v.video_id}`]
    const d = v.duration_sec ?? 0
    const cross = t.length >= 8 && d > 0 ? [d - 1, d, d + 1].map((x) => `d|${t}|${x}`) : []
    const hit = [...keys, ...cross].map((k) => at.get(k)).find((i) => i != null)
    const own = [...keys, ...(t.length >= 8 && d > 0 ? [`d|${t}|${d}`] : [])]
    if (hit == null) {
      const i = out.push(v) - 1
      for (const k of own) at.set(k, i)
      continue
    }
    if (betterCopy(v, out[hit])) out[hit] = v
    for (const k of own) at.set(k, hit)
  }
  return out
}

/** Formats a brand clip comes in (a campaign, a fashion film, a lookbook cut, an unlabeled ad). */
const CLIP_FORMATS = new Set(['campaign', 'fashion_film', 'lookbook', 'other', ''])
/** A very short brand clip: under 60 s, not a stream, in one of the clip formats. */
export const isBrandClip = (v: Arrangeable) =>
  (v.duration_sec ?? 0) > 0 && (v.duration_sec ?? 0) < 60 && v.live_status !== 'live' && v.live_status !== 'upcoming' && CLIP_FORMATS.has(v.content_type ?? '')

/** A kind of video held back at the head of a list: it waits until `lead` videos of other kinds are placed. */
export type Hold<T> = { held: (v: T) => boolean; lead: number }

/**
 * The first `first` cards of a ranked list, picked greedily in rank order under four rules: at most `perChannel` per
 * channel, never two of one channel back to back, and each hold (brand clips, beauty videos …) waits for its lead.
 * When nothing left fits, the rules give way one by one: back to back first, then the holds, then the channel cap.
 * The rest follows in rank order. Deterministic for the same list, so paging stays stable.
 */
export function composeHead<T extends { channel_id: string }>(list: T[], o: { first?: number; perChannel?: number; holds?: Hold<T>[] } = {}): T[] {
  const first = o.first ?? 12
  const per = o.perChannel ?? 2
  const holds = o.holds ?? []
  const pool = [...list]
  const out: T[] = []
  const n = new Map<string, number>()
  const fits = (v: T, relax: number) => {
    if (relax < 3 && (n.get(v.channel_id) ?? 0) >= per) return false
    if (relax < 1 && out.length && out[out.length - 1].channel_id === v.channel_id) return false
    if (relax < 2) for (const h of holds) if (h.held(v) && out.filter((x) => !h.held(x)).length < h.lead) return false
    return true
  }
  while (out.length < first && pool.length) {
    let i = -1
    for (let relax = 0; relax <= 3 && i < 0; relax++) i = pool.findIndex((v) => fits(v, relax))
    const [v] = pool.splice(Math.max(0, i), 1)
    n.set(v.channel_id, (n.get(v.channel_id) ?? 0) + 1)
    out.push(v)
  }
  return [...out, ...pool]
}

/** Beauty tiers (I beauty brands, Y beauty creators): they do not lead a fashion query. */
const BEAUTY_TIERS = new Set(['I', 'Y'])
export const isBeauty = (v: Arrangeable) => BEAUTY_TIERS.has(v.tier ?? '')
/** Hold beauty-tier videos back for this query: the resolved entity is a fashion name (a style, a designer …, or a
 *  house the bridge knows as a fashion house: Prada's fragrance reviews do not lead "prada"); any other house only
 *  when the window is not overwhelmingly beauty (a beauty house such as MAC keeps its channels in front). */
export function holdBeautyFor(e: { type: string; name: string } | null | undefined, list: Arrangeable[]): boolean {
  if (!e || !['style', 'house', 'designer', 'era', 'technique', 'item', 'material', 'person', 'collab'].includes(e.type)) return false
  if (e.type !== 'house') return true
  const fashionHouse = houseIn(e.name)?.toLowerCase() === e.name.toLowerCase()
  return fashionHouse || list.filter(isBeauty).length < list.length * 0.7
}

export type RankSignals = {
  /** videos of the window that carry the resolved entity's tag */
  tagged?: Set<string>
  /** the title names the resolved entity (titleNamesEntity); for a house and a season (Chanel FW24): the house */
  named?: (title: string | null) => boolean
  /** the query names a season (search/season.ts): the card's own season against it (1 the same, -1 only others, 0 none) */
  season?: (v: Arrangeable & { facts?: string | null }) => 1 | 0 | -1
  /** the query asked for the show next to its season (runway, show, collection …: words the keyword match left out) */
  runway?: boolean
}

/** A query with a season: a video of that season (by its title, else its labels) gains SEASON_MATCH, a video of only
 *  other seasons loses SEASON_OTHER, one that names none stays as it is. Together (1.1) more than the relevance base
 *  spans (1 at the top, 0.1 at the window's end), so the season leads ("Chanel FW24 runway": FW24 shows before the SS24
 *  and FW18 shows that the meaning search brings, measured on production 11-25), and a video of another season is kept,
 *  after the season's (a preference, not a filter: never dropped). */
export const SEASON_MATCH = 0.5
export const SEASON_OTHER = -0.6
/** The show was asked for (runway, show, collection next to a season): a runway video gains this much. */
export const RUNWAY_HINT = 0.2

/** The language-free score of each card of a window (the relevance order as a decaying base plus the priors). */
function windowScores<T extends Arrangeable>(list: T[], sig: RankSignals = {}): number[] {
  return list.map((v, i) => {
    const tagged = sig.tagged?.has(v.video_id) ?? false
    const named = sig.named?.(v.title) ?? false
    const d = v.duration_sec ?? 0
    const fit = sig.season ? sig.season(v) : 0
    return (
      1 / (1 + i / 8) +
      (tagged && named ? 0.6 : tagged || named ? 0.3 : 0) +
      (v.fashion_relevance === 3 ? 0.25 : v.fashion_relevance === 2 ? 0.08 : 0) +
      (v.band_rank === 0 ? 0.15 : 0) +
      (d >= 180 ? 0.2 : d > 0 && d < 60 ? -0.35 : 0) +
      (fit === 1 ? SEASON_MATCH : fit === -1 ? SEASON_OTHER : 0) +
      (sig.runway && v.content_type === 'runway' ? RUNWAY_HINT : 0)
    )
  })
}

/**
 * Re-rank one result window with priors the data has (keyword rank alone favours short titles): the relevance order
 * as a decaying base, plus the resolved entity's tag and its name in the title (the video is about it), the label's
 * fashion relevance (3 = about fashion), a featured channel, a substantial length (3 min+); short clips lose a little;
 * the query's season (SEASON_MATCH / SEASON_OTHER). Deterministic for the same window, so paging stays stable. Never
 * YouTube views or likes.
 */
export function rerankWindow<T extends Arrangeable>(list: T[], sig: RankSignals = {}): T[] {
  const s = windowScores(list, sig)
  return list
    .map((v, i) => ({ v, i, s: s[i] }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.v)
}

/**
 * The signals of one search's window: the resolved entity's tag and its name in the title, as before; for a query with a
 * season (search/season.ts) also each card's own season (its title, else its labels), the show words' runway hint, and
 * as "named" the rest of the query (a house: Chanel, Maison Margiela -> margiela; else the words as written) instead of
 * the season page the query resolves to.
 */
export function searchSignals(query: string, e: { type: string; name: string } | null, tagged: Set<string>): RankSignals {
  const qs = querySeason(query)
  if (!qs) return { tagged, named: e ? titleNamesEntity(e.name, e.type) : undefined }
  const name = seasonRestName(qs)
  const house = name ? houseIn(name) : null
  const named = house ? titleNamesEntity(house, 'house') : name ? titleNamesEntity(name, 'other') : e && e.type !== 'season' ? titleNamesEntity(e.name, e.type) : undefined
  return { tagged, named, season: (v) => seasonFit(qs.keys, cardSeasons(v.title, v.facts)), runway: qs.show }
}

/** A card without the label's names (read for the window's order only, never kept with the page's data). */
export function withoutFacts<T extends { facts?: string | null }>(v: T): Omit<T, 'facts'> {
  if (!('facts' in v)) return v
  const { facts: _facts, ...rest } = v
  return rest
}

/** One window ready to be put in a reader's order: duplicates collapsed, each card's language-free score, and the holds
 *  that apply. The same for every reader, so it is computed once and kept with the search's data (KV); composeWindow
 *  puts it in order for one reader at render. */
export type Prepared<T> = { cards: T[]; s: number[]; concept: boolean; beauty: boolean }

export function prepareWindow<T extends Arrangeable>(list: T[], o: { concept: boolean; entity?: { type: string; name: string } | null; signals?: RankSignals }): Prepared<T> {
  const cards = collapseDuplicates(list)
  return { cards, s: windowScores(cards, o.signals), concept: o.concept, beauty: holdBeautyFor(o.entity, cards) }
}

/**
 * A window in order: by score (plus, for a reader, the language term, readerTerm, and for a bare house or designer
 * name the upload's age, ageTerm), then the first 12 composed (composeHead): at most 2 per channel, never two of one
 * channel back to back, short brand clips held back behind 6 substantial videos (concept queries) or 4 (a house, a
 * designer, a person), and for a fashion name beauty-tier videos held back behind 6 others. Without a reader: the order
 * every reader had before 2026-11-26.
 */
export function composeWindow<T extends ReaderCard>(p: Prepared<T>, reader?: Reader): T[] {
  const ranked = p.cards
    .map((v, i) => ({ v, i, s: (p.s[i] ?? 0) + (reader ? readerTerm(v, reader) + (reader.bare ? ageTerm(v.published_at, reader.now) : 0) : 0) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.v)
  const holds: Hold<T>[] = [{ held: isBrandClip, lead: p.concept ? 6 : 4 }]
  if (p.beauty) holds.push({ held: isBeauty, lead: 6 })
  if (reader?.bare) holds.push({ held: (v) => !isSubstance(v), lead: SUBSTANCE_LEAD })
  return composeHead(ranked, { first: 12, perChannel: 2, holds })
}

/** A bare name's first places go to substance (2026-11-29: a 31-second clip and perfume reviews led "dior" while the
 *  window had the house's shows): a video of 3 minutes or more in a format that explains a house or a person (the name
 *  page's Top formats: runway, review, documentary, interview, history, backstage, lecture, podcast, news), read from
 *  the card's length and label (no new read). Other videos wait for SUBSTANCE_LEAD of them; the beauty tiers' own hold
 *  (6) still applies, so a perfume review is not among them for a fashion house. */
export const isSubstance = (v: Arrangeable) => (v.duration_sec ?? 0) >= 180 && TOP_FORMATS.includes(v.content_type ?? '')
export const SUBSTANCE_LEAD = 3

/** A bare name's window with its recent substantial matches (ai/search.ts recentMatches, in keyword rank order) taking
 *  every other place from the top: window[0], recent[0], window[1], recent[1] …, then the rest; a card in both keeps
 *  its first place. Its priors then order the window as any other (the age prior and the substance hold included). */
export function withRecent<T extends { video_id: string }>(window: T[], recent: T[]): T[] {
  const out: T[] = []
  const seen = new Set<string>()
  const add = (v: T | undefined) => {
    if (!v || seen.has(v.video_id)) return
    seen.add(v.video_id)
    out.push(v)
  }
  for (let i = 0; i < Math.max(window.length, recent.length); i++) {
    add(window[i])
    add(recent[i])
  }
  return out
}

/**
 * The search page's order for one result window: duplicates collapsed; re-ranked with the priors above; then the first
 * 12 composed (composeWindow). The order before any reader's language (prepareWindow + composeWindow).
 */
export function arrangeResults<T extends Arrangeable>(list: T[], o: { concept: boolean; entity?: { type: string; name: string } | null; signals?: RankSignals }): T[] {
  return composeWindow(prepareWindow(list, o))
}

// ---------------------------------------------------------------- the reader's language (soft, never a filter)
// The home page's rule (lib/home-pick.ts readable: the channel's language is the interface language, English or
// "multi", or unknown), applied to search as a prior, not a sort: a video the reader may not follow loses LANG_PENALTY
// in the window's score, so a much better match in another language still leads and nothing is dropped; for a reader
// of another language than English, English and multi lose LANG_NOT_OWN (their own language first, then English, then
// the rest). The query's own script counts as the reader's language (queryLangs: Korean text in the English interface
// keeps Korean videos where they were). Two cases keep their place whatever the language: the title carries the whole
// query (two words or more, or two CJK characters or more: the video the reader typed), and the channel is the name
// asked for (a house's own channel for its name). Newest stays newest; the agent access (no interface language) is not
// touched.
// A bare house or designer name (2026-11-29; bareName: "dior", "Bottega Veneta", "Phoebe Philo": the whole query is
// the name, no year, no season) asks for the house or the person as they are, so two things change for it: a title
// carrying the name keeps no place in another language (every video about the house carries it: the French, Taiwanese
// and Spanish ELLE clips led "Bottega Veneta"), and an upload loses a little with age (ageTerm: nothing in its first 3
// years, AGE_LOSS from 8 years on; the 10-year-old 1-2 minute jewellery clips led "dior"). A query with a year, a
// season or other words is unchanged ("Dior 1997 couture" wants the archive; a title typed out keeps its place).

/** What a card needs for the reader's order. */
export type ReaderCard = Arrangeable & { channel_language?: string | null; channel_name?: string | null; published_at?: string | null }
/** What the reader's order depends on: the interface language, the languages of the query's script, the query, and
 *  the names it asks for (the resolved entity, a house in the query); `bare`: the query is a bare house or designer
 *  name (bareName), `now`: the time its ages are counted from (the render's; tests fix it). */
export type Reader = { lang: string; also: string[]; query: string; names: string[]; bare?: boolean; now?: number }

/** The search route's reader (index.tsx), also what scripts/search-measure.mjs measures with. */
export function searchReader(lang: string, query: string, entity: { type: string; name: string; seasonVia?: boolean } | null | undefined, now?: number): Reader {
  return { lang, also: queryLangs(query), query, names: [query, entity?.name ?? ''].filter(Boolean), bare: bareName(query, entity), ...(now != null ? { now } : {}) }
}

/** Is the query a bare house or designer name: it resolves to one (the whole query names it: search/data.ts
 *  resolveQueryEntity), with no digit (a year, a decade, a season's number) and no season in it? */
export function bareName(query: string, e: { type: string; seasonVia?: boolean } | null | undefined): boolean {
  return !!e && !e.seasonVia && (e.type === 'house' || e.type === 'designer') && !/\d/.test(query) && !querySeason(query)
}

/** The most an upload's age takes off a bare name's results: less than the language penalty (0.5) and the entity's tag
 *  and name in the title (0.6), so an old video clearly about the name still leads a recent one that is not. */
export const AGE_LOSS = 0.3
/** Years before an upload starts to lose (AGE_FROM_Y), and when it has lost all of AGE_LOSS (AGE_FULL_Y). */
export const AGE_FROM_Y = 3
export const AGE_FULL_Y = 8

/** An upload's term in a bare name's order: 0 for its first AGE_FROM_Y years, then down to -AGE_LOSS at AGE_FULL_Y
 *  (counted in whole days, so a window keeps one order through a day); 0 without a date. */
export function ageTerm(publishedAt: string | null | undefined, now = Date.now()): number {
  const t = Date.parse(String(publishedAt ?? ''))
  if (!Number.isFinite(t)) return 0
  const share = (Math.floor((now - t) / DAY_MS) / 365.25 - AGE_FROM_Y) / (AGE_FULL_Y - AGE_FROM_Y)
  return share > 0 ? -AGE_LOSS * Math.min(1, share) : 0
}

/** The loss of a video in a language the reader may not follow: less than the entity's tag and name in the title
 *  (0.6), so such a video that is clearly about the query still leads ones that are not. Among videos of equal priors it
 *  moves the second result to about the twelfth, the first to about the eighth (the first 8 were 4 languages for
 *  "dior" on the local copy, 2026-11-26); deeper down, where scores are closer, further. */
export const LANG_PENALTY = 0.5
/** What English and multi (and the interface language, for a query in another script) give up to the reader's own
 *  language: second, not last. */
export const LANG_NOT_OWN = 0.2

/** The base languages a query's script stands for (Hangul ko, kana ja, Han zh and ja, Arabic ar, Cyrillic ru and uk,
 *  Thai th, Devanagari hi, Hebrew he, Greek el). Latin script says nothing. */
export function queryLangs(query: string): string[] {
  const q = String(query ?? '')
  const out: string[] = []
  if (/[가-힯ᄀ-ᇿ㄰-㆏]/u.test(q)) out.push('ko')
  if (/[぀-ヿ]/u.test(q)) out.push('ja')
  else if (/[㐀-䶿一-鿿豈-﫿]/u.test(q)) out.push('zh', 'ja')
  if (/[؀-ۿݐ-ݿ]/u.test(q)) out.push('ar')
  if (/[Ѐ-ӿ]/u.test(q)) out.push('ru', 'uk')
  if (/[฀-๿]/u.test(q)) out.push('th')
  if (/[ऀ-ॿ]/u.test(q)) out.push('hi')
  if (/[֐-׿]/u.test(q)) out.push('he')
  if (/[Ͱ-Ͽ]/u.test(q)) out.push('el')
  return out
}

const foldText = (s: string | null | undefined) =>
  ` ${String(s ?? '').normalize('NFKD').replace(ACCENTS, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `

/** The title carries the whole query (two words or more, or two CJK characters or more), as written. */
export function titleHasQuery(title: string | null | undefined, query: string): boolean {
  const q = foldText(query).trim()
  const cjk = (q.match(/[぀-ヿ㐀-鿿가-힯]/gu) ?? []).length
  if (!q || (!q.includes(' ') && cjk < 2)) return false
  const t = foldText(title)
  return t.includes(` ${q} `) || (cjk >= 2 && t.includes(q))
}

/** A video's term in the reader's order. The reader's own languages: the query's script when it has one (queryLangs),
 *  else the interface language (English and multi for an English interface). 0 for those and for a channel without a
 *  language; -LANG_NOT_OWN for the interface language, English and multi when they are not the own ones (a French
 *  reader: English after French; Korean text in the English interface: English after Korean); else -LANG_PENALTY, but
 *  0 for the named channel's and, unless the query is a bare name (Reader.bare), for the whole query's video. */
export function readerTerm(v: { title?: string | null; channel_language?: string | null; channel_name?: string | null }, r: Reader): number {
  const ch = baseLang(v.channel_language)
  if (!ch) return 0
  const ui = baseLang(r.lang)
  const own = r.also.length ? r.also : ui === 'en' ? ['en', 'multi'] : [ui]
  if (own.includes(ch)) return 0
  if (ch === ui || ch === 'en' || ch === 'multi') return -LANG_NOT_OWN
  if (!r.bare && titleHasQuery(v.title, r.query)) return 0
  const name = foldText(v.channel_name).trim()
  if (name && r.names.some((n) => foldText(n).trim() === name)) return 0
  return -LANG_PENALTY
}

/** One page of a kept window for one reader: the window in the reader's order (composeWindow), the page's slice, then
 *  the keyword hits past the window that the page shows (`fill`, the same for every reader). */
export type Win<T> = Prepared<T> & { start: number; size: number; fill: T[] }
export function readerPage<T extends ReaderCard>(w: Win<T>, r?: Reader): T[] {
  const page = composeWindow(w, r).slice(w.start, w.start + w.size)
  return [...page, ...w.fill.slice(0, Math.max(0, w.size - page.length))]
}

/** Does a title name an entity (whole words; accents and case folded)? The distinctive word of a house or person
 *  counts (Maison Margiela -> margiela). */
export function titleNamesEntity(name: string, type: string): (title: string | null) => boolean {
  const fold = (x: string) => ` ${x.normalize('NFKD').replace(ACCENTS, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
  const base = fold(name).trim()
  const needles = new Set([base])
  const words = base.split(' ').filter((w) => w.length >= 5)
  if (['house', 'designer', 'person', 'collab'].includes(type) && words.length && base.includes(' ')) needles.add(words.sort((a, b) => b.length - a.length)[0])
  return (title) => {
    if (!base) return false
    const t = fold(title ?? '')
    for (const n of needles) if (t.includes(` ${n} `)) return true
    return false
  }
}

/**
 * The Shorts row keeps a Short only when its title carries every word of the query (or the query as a phrase) or the
 * Short carries the resolved entity's tag: one shared word ("luxury" in "luxury pret") is not enough.
 */
export function shortMatches(query: string, title: string | null, tagged: boolean, facts?: string | null): boolean {
  if (tagged) return true
  // a season in the query: the Short is of that season (its title in any spelling, else its labels) and carries the
  // other words (the show words dropped, as the keyword match does)
  const qs = querySeason(query)
  if (qs) return seasonFit(qs.keys, cardSeasons(title, facts)) === 1 && (!qs.restWords.length || shortMatches(qs.restWords.join(' '), title, false))
  const fold = (x: string) => ` ${String(x ?? '').normalize('NFKD').replace(ACCENTS, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
  const t = fold(title ?? '')
  const q = fold(query).trim()
  if (!q) return false
  if (t.includes(` ${q} `)) return true
  return q.split(' ').every((w) => (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(w) ? t.includes(w) : t.includes(` ${w} `)))
}

// ---------------------------------------------------------------- related names

export type CoRow = EntityRow & { n: number }

/** Co-occurring names (rows from a bounded sample of the entity's links) -> best first. Score = shared videos ÷ √(the
 *  name's own size), so Miuccia Prada beats Louis Vuitton on the Prada page although LV co-occurs more often. At
 *  least 2 shared videos; `types` limits what may show. */
export function rankRelated<T extends CoRow>(rows: T[], o: { types: string[]; max: number; minShared?: number }): T[] {
  const min = o.minShared ?? 2
  return rows
    .filter((r) => r.n >= min && o.types.includes(r.type) && r.type !== 'ref')
    .map((r) => ({ r, s: r.n / Math.sqrt(Math.max(1, r.count)) }))
    .sort((a, b) => b.s - a.s || b.r.n - a.r.n)
    .slice(0, o.max)
    .map((x) => x.r)
}

/** The related rows of a sample in key order (arbitrary over time) with the designers of the entity's newest videos
 *  added (2026-11-29: Chanel's row had Virginie Viard and Karl Lagerfeld but not Matthieu Blazy, Dior's no Jonathan
 *  Anderson): a designer on at least 2 of the newest counts the larger of its sample count and its newest count times
 *  `scale` (the sample's size over the newest's, so both are counts per sample). Only designers: houses, people and
 *  seasons of the newest videos are the news of the moment (another house's show, this season's guests) and keep their
 *  sample's count; the past designers keep theirs, so the row shows the house's designers then and now. */
export function withRecentDesigners<T extends CoRow>(sample: T[], newest: T[], scale: number): T[] {
  const out = new Map(sample.map((r) => [r.slug, r]))
  for (const r of newest) {
    if (r.type !== 'designer' || r.n < 2) continue
    const n = Math.round(r.n * scale)
    const had = out.get(r.slug)
    if (!had || n > had.n) out.set(r.slug, { ...(had ?? r), n })
  }
  return [...out.values()]
}

/** Types an entity's "related" block shows: houses, designers, people, seasons, plus the entity's own kind (styles
 *  next to a style, techniques next to a technique). */
export function relatedTypes(selfType: string): string[] {
  const base = ['house', 'designer', 'person', 'season', 'collab']
  return STYLE_TYPES.has(selfType) || selfType === 'event' ? [...base, selfType] : base
}

/** Names common among the top results (rows: n = how many of them carry it), minus the ones already shown. */
export function rankTopics<T extends CoRow>(rows: T[], o: { skip: Set<string>; max: number }): T[] {
  const ok = new Set(['house', 'designer', 'person', 'style', 'technique', 'era', 'season', 'event', 'material', 'item', 'collab', 'region'])
  return rows
    .filter((r) => r.n >= 2 && ok.has(r.type) && !o.skip.has(r.slug))
    .map((r) => ({ r, s: r.n / Math.pow(Math.max(1, r.count), 0.25) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, o.max)
    .map((x) => x.r)
}

// ---------------------------------------------------------------- "the title names it"

/** GLOB patterns over ' ' || lower(title) || ' ' that are true when the title names the entity (whole words). SQLite's
 *  lower() folds ASCII only, so the name goes in with and without accents; a house's or person's distinctive word
 *  (Maison Margiela -> margiela, 5+ letters) counts too. At most 4. */
export function titleGlobs(name: string, type: string): string[] {
  const base = String(name ?? '').toLowerCase().replace(/[[\]*?]/g, '').replace(/\s+/g, ' ').trim()
  if (base.length < 2) return []
  const plain = base.normalize('NFKD').replace(ACCENTS, '')
  const needles = [base, plain]
  const words = plain.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 5)
  if (['house', 'designer', 'person', 'collab'].includes(type) && words.length > 1 && plain.includes(' ')) needles.push(words.sort((a, b) => b.length - a.length)[0])
  const W = '[^a-z0-9]'
  // D1 refuses a LIKE or GLOB pattern longer than 50 bytes ("LIKE or GLOB pattern too complex"): a name of 31 bytes or
  // more would make the whole page fail (seen 2026-11-17 on "Mercedes-Benz Fashion Week Madrid"). Such a needle is
  // left out; its videos are then ordered without the "title names it" signal.
  return [...new Set(needles.filter((x) => x.length >= 2))].slice(0, 4).map((x) => `*${W}${x}${W}*`).filter(fitsD1Pattern)
}

/** D1's limit for a LIKE or GLOB pattern, in bytes. */
export const D1_PATTERN_MAX_BYTES = 50
export const fitsD1Pattern = (pattern: string) => new TextEncoder().encode(pattern).length <= D1_PATTERN_MAX_BYTES

// ---------------------------------------------------------------- entity page order

export type EntityCandRow = {
  video_id: string
  channel_id: string
  content_type: string | null
  band_rank: number | null
  published_at: string | null
  duration_sec: number | null
  is_short: number
  named: number
  /** the title names a year before 2020 (db.entityCandidatesStmt) */
  archival?: number
}
export type EntitySort = 'top' | 'new'

const newer = (a: EntityCandRow, b: EntityCandRow) => (b.published_at ?? '').localeCompare(a.published_at ?? '') || a.video_id.localeCompare(b.video_id)
/** Formats that explain a name, in the order "Top" takes them: the shows, then the critics' reading, the story, the
 *  people; every other format follows by how many videos it has. */
const TOP_FORMATS = ['runway', 'review', 'documentary', 'interview', 'history', 'backstage', 'lecture', 'podcast', 'news']
/** Rounds the explaining formats take alone before the rest join the round-robin. */
const LEAD_ROUNDS = 2
const isClipRow = (x: EntityCandRow) => (x.duration_sec ?? 0) > 0 && (x.duration_sec ?? 0) < 60

/**
 * "Top" for an entity page. Inside each format: the title names it first (the video is about it, not a passing tag),
 * then current over archival (a title naming a year before 2020), the last year's videos, featured channels, newest. Across formats: round-robin in TOP_FORMATS order (a runway
 * show, a review, a documentary, an interview, … then the next of each; two rounds of these before hauls, lookbooks,
 * vlogs and the rest join), so the page leads with what explains the name instead of one format's wall. Clips under 60 s come after every substantial video; at most 2 per channel in
 * the first 12, never two of one channel back to back there.
 */
export function topEntityOrder<T extends EntityCandRow>(list: T[], now = Date.now()): T[] {
  const yearAgo = new Date(now - 365 * 86_400_000).toISOString()
  const inBucket = (a: T, b: T) =>
    (b.named ? 1 : 0) - (a.named ? 1 : 0) ||
    (a.archival ? 1 : 0) - (b.archival ? 1 : 0) ||
    ((b.published_at ?? '') >= yearAgo ? 1 : 0) - ((a.published_at ?? '') >= yearAgo ? 1 : 0) ||
    (b.band_rank === 0 ? 1 : 0) - (a.band_rank === 0 ? 1 : 0) ||
    newer(a, b)
  const robin = (rows: T[]) => {
    const buckets = new Map<string, T[]>()
    for (const x of rows) {
      const k = x.content_type || 'other'
      buckets.set(k, [...(buckets.get(k) ?? []), x])
    }
    for (const b of buckets.values()) b.sort(inBucket)
    const lead = TOP_FORMATS.filter((f) => buckets.has(f))
    const rest = [...buckets.keys()].filter((f) => !TOP_FORMATS.includes(f)).sort((a, b) => buckets.get(b)!.length - buckets.get(a)!.length)
    // the explaining formats go round twice before the others (hauls, lookbooks, vlogs …) join in
    const out: T[] = []
    const next = new Map<string, number>()
    for (let round = 0; out.length < rows.length && round <= rows.length + LEAD_ROUNDS; round++)
      for (const f of round < LEAD_ROUNDS ? lead : [...lead, ...rest]) {
        const i = next.get(f) ?? 0
        const x = buckets.get(f)![i]
        if (!x) continue
        next.set(f, i + 1)
        out.push(x)
      }
    return out
  }
  const full = robin(list.filter((x) => !isClipRow(x)))
  const clips = list.filter(isClipRow).sort(inBucket)
  return composeHead([...full, ...clips], { first: 12, perChannel: 2, holds: [{ held: isClipRow, lead: 12 }] })
}

/**
 * An entity page's candidates -> its long videos in page order, its Shorts (12) and the formats it has.
 *   top (default)  topEntityOrder; with a format filter: that format, substantial videos first, as inside a bucket
 *   new            newest first
 * `fmt` keeps one format (videos.content_type); `formats` counts every long candidate, most common first ('other'
 * and unlabeled left out).
 */
export function orderEntityCands<T extends EntityCandRow>(cands: T[], o: { sort: EntitySort; fmt?: string | null; now?: number }): { long: T[]; shorts: T[]; formats: [string, number][] } {
  const long = cands.filter((x) => !x.is_short)
  const counts = new Map<string, number>()
  for (const x of long) if (x.content_type && x.content_type !== 'other') counts.set(x.content_type, (counts.get(x.content_type) ?? 0) + 1)
  const formats = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const list = o.fmt ? long.filter((x) => x.content_type === o.fmt) : long
  const ordered = o.sort === 'new' ? [...list].sort(newer) : topEntityOrder(list, o.now)
  const shorts = cands.filter((x) => x.is_short).sort((a, b) => (b.named ? 1 : 0) - (a.named ? 1 : 0) || newer(a, b))
  return { long: ordered, shorts, formats }
}

/** FTS5 match for "the title carries this name as a phrase" (CJK split per character, as the exporter indexes it). */
export function titlePhraseMatch(name: string): string | null {
  const text = String(name ?? '')
    .normalize('NFKC')
    .replace(/["*^:(){}]/g, ' ')
    .replace(/([\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff])/g, ' $1 ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length >= 2 ? `title : "${text}"` : null
}

// ---------------------------------------------------------------- /guides/play?ids=&t=

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
/** Up to `max` distinct valid video ids from "a,b,c" (spaces allowed); anything else is skipped. */
export function parseIdList(raw: string | null | undefined, max = 12): string[] {
  const out: string[] = []
  for (const part of String(raw ?? '').split(/[\s,]+/)) {
    if (VIDEO_ID.test(part) && !out.includes(part)) out.push(part)
    if (out.length >= max) break
  }
  return out
}

/** A list title from the URL: control and direction-override characters removed, spaces collapsed, ≤ 120 chars. */
export function cleanTitle(raw: string | null | undefined): string {
  const s = String(raw ?? '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return [...s].slice(0, 120).join('').trim()
}

// ---------------------------------------------------------------- late semantic results

export type SemanticState = 'ok' | 'empty' | 'off' | 'cap' | 'timeout' | 'error'
export type SemanticDeps = {
  /** the query vector, waited for up to the route's budget (qvec.queryVectorWithin) */
  vector(): Promise<{ v: number[] | null; state: 'ok' | 'cap' | 'timeout' | 'error' }>
  /** nearest neighbours of a vector (Vectorize, with the page's filters) */
  query(v: number[], n: number): Promise<{ id: string; score: number }[]>
  /** ids the page already shows as cards (its keyword window) */
  shown(): Promise<string[]>
  floor: number
  limit: number
}

/** Vector hits over the relevance floor that the page does not show yet, best first (≤ 2 × limit: the caller drops
 *  unlisted ones while turning them into cards). Never throws. */
export async function semanticHits(d: SemanticDeps): Promise<{ state: SemanticState; ids: string[] }> {
  const [vec, shown] = await Promise.all([d.vector().catch(() => ({ v: null, state: 'error' as const })), d.shown().catch(() => [] as string[])])
  if (!vec.v) return { state: vec.state === 'ok' ? 'error' : vec.state, ids: [] }
  let hits: { id: string; score: number }[]
  try {
    hits = await d.query(vec.v, Math.min(100, Math.max(d.limit * 3, 24)))
  } catch {
    return { state: 'error', ids: [] }
  }
  const skip = new Set(shown)
  const ids: string[] = []
  for (const h of hits) {
    if (h.score < d.floor || skip.has(h.id) || ids.includes(h.id)) continue
    ids.push(h.id)
    if (ids.length >= d.limit * 2) break
  }
  return { state: ids.length ? 'ok' : 'empty', ids }
}

// ---------------------------------------------------------------- sort and filters (/search?sort=&date=&len=)

/** Relevance (the page's composed order, the default) or newest first. Never views or likes (III.E.4). */
export type SearchSort = 'relevance' | 'new'
/** Upload date, rolling: the last 7, 30 or 365 days. */
export type SearchDate = 'any' | 'week' | 'month' | 'year'
/** Length: under 4 minutes, 4 to 20, over 20 (YouTube's buckets). */
export type SearchLen = 'any' | 'under4' | '4-20' | 'over20'
export type SearchMode = { sort: SearchSort; date: SearchDate; len: SearchLen }

export const SEARCH_DATES = ['week', 'month', 'year'] as const
export const SEARCH_LENS = ['under4', '4-20', 'over20'] as const
export const DEFAULT_MODE: SearchMode = { sort: 'relevance', date: 'any', len: 'any' }

const oneOf = <T extends string>(raw: unknown, allowed: readonly T[]): T | null => {
  const s = String(raw ?? '').trim().toLowerCase()
  return (allowed as readonly string[]).includes(s) ? (s as T) : null
}

/** The URL's ?sort= ?date= ?len=; a missing or unknown value is the default (no error). */
export function parseSearchMode(p: { sort?: string | null; date?: string | null; len?: string | null }): SearchMode {
  return { sort: oneOf(p.sort, ['new'] as const) ?? 'relevance', date: oneOf(p.date, SEARCH_DATES) ?? 'any', len: oneOf(p.len, SEARCH_LENS) ?? 'any' }
}
export const isDefaultMode = (m: SearchMode) => m.sort === 'relevance' && m.date === 'any' && m.len === 'any'
export const hasFilter = (m: SearchMode) => m.date !== 'any' || m.len !== 'any'
/** The mode's part of a cache key: '' for the default, so the keys of plain searches stay what they were. */
export const modeKey = (m: SearchMode) => (isDefaultMode(m) ? '' : `${m.sort}.${m.date}.${m.len}`)

/** A /search URL with these filters (the page number dropped: a new order starts at page 1). */
export function searchHref(o: { q: string; tier?: string; handle?: string }, m: SearchMode): string {
  const sp = new URLSearchParams({ q: o.q })
  if (o.tier) sp.set('tier', o.tier)
  if (o.handle) sp.set('channel', o.handle)
  if (m.sort !== 'relevance') sp.set('sort', m.sort)
  if (m.date !== 'any') sp.set('date', m.date)
  if (m.len !== 'any') sp.set('len', m.len)
  return `/search?${sp}`
}

const DAY_MS = 86_400_000
export const DATE_DAYS: Record<Exclude<SearchDate, 'any'>, number> = { week: 7, month: 30, year: 365 }
/** The upload-date filter's lower bound as videos.published_at stores it (ISO 8601 UTC), or null for any time. */
export const sinceIso = (date: SearchDate, now = Date.now()): string | null =>
  date === 'any' ? null : new Date(now - DATE_DAYS[date] * DAY_MS).toISOString().replace(/\.\d{3}Z$/, 'Z')
/** The same bound in Vectorize metadata (published_at YYYYMMDD): a day wider; cards are checked again. */
export const sinceDayNum = (iso: string) => Number(iso.slice(0, 10).replace(/-/g, ''))

/** Seconds, both ends included. A video without a known length (a live stream) fits no length filter. */
export const LEN_RANGE: Record<Exclude<SearchLen, 'any'>, [number, number]> = { under4: [1, 239], '4-20': [240, 1200], over20: [1201, 1_000_000_000] }
export const lenRange = (len: SearchLen): [number, number] | undefined => (len === 'any' ? undefined : LEN_RANGE[len])
export function fitsLen(sec: number | null | undefined, len: SearchLen): boolean {
  const r = lenRange(len)
  return !r || (sec != null && sec >= r[0] && sec <= r[1])
}
/** A card or candidate inside the upload-date and length filters. */
export const fitsFilters = (v: { published_at: string | null; duration_sec: number | null }, since: string | null, len: SearchLen) =>
  (!since || (v.published_at ?? '') >= since) && fitsLen(v.duration_sec, len)

export type Dated = { video_id: string; published_at: string | null }
export const newestFirst = (a: Dated, b: Dated) => (b.published_at ?? '').localeCompare(a.published_at ?? '') || a.video_id.localeCompare(b.video_id)
/** Candidate lists -> one list, each video once (its first copy), newest first; ties by id, so paging is stable. */
export function mergeNewest<T extends Dated>(...lists: T[][]): T[] {
  const by = new Map<string, T>()
  for (const list of lists) for (const x of list) if (!by.has(x.video_id)) by.set(x.video_id, x)
  return [...by.values()].sort(newestFirst)
}

// ---- the recent walk: the newest long videos (≤ WALK_MAX, the last WALK_DAYS days), the same for every query and kept
// in KV (search/data.ts recentWalk). Date filters and "Newest" find a query's matches among them by FTS rowid, which
// needs only the query's doclist (no rank, no row reads; db.ftsAmongStmt), so they are exact for that span and cheaper
// than an ordinary search. Older matches come from the query's best keyword matches (db.searchPool).

export type WalkRow = { video_id: string; rid: string; published_at: string; duration_sec: number | null; tier: string | null; channel_id: string }
/** rows newest first; `from` = the oldest upload time the walk holds every video since */
export type Walk = { at: number; from: string; rows: WalkRow[] }
type PackedWalk = { v: 1; at: number; from: string; ids: string; rid: string[]; t: number[]; d: number[]; tier: string; ch: number[]; chans: string[] }

const isoOfSec = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
/** Rows as arrays (ids joined: a video id is 11 characters; channels by index): about a third of the objects' size. */
export function packWalk(w: Walk): PackedWalk {
  const rows = w.rows.filter((r) => r.video_id.length === 11 && /^\d+$/.test(r.rid))
  const chans: string[] = []
  const at = new Map<string, number>()
  const ch = rows.map((r) => {
    let i = at.get(r.channel_id)
    if (i == null) at.set(r.channel_id, (i = chans.push(r.channel_id) - 1))
    return i
  })
  return {
    v: 1,
    at: w.at,
    from: w.from,
    ids: rows.map((r) => r.video_id).join(''),
    rid: rows.map((r) => r.rid),
    t: rows.map((r) => Math.floor(Date.parse(r.published_at) / 1000)),
    d: rows.map((r) => r.duration_sec ?? -1),
    tier: rows.map((r) => (r.tier && r.tier.length === 1 ? r.tier : '-')).join(''),
    ch,
    chans,
  }
}
export function unpackWalk(x: unknown): Walk | null {
  const p = x as Partial<PackedWalk> | null
  if (!p || p.v !== 1 || typeof p.ids !== 'string' || !Array.isArray(p.rid) || !Array.isArray(p.t) || !Array.isArray(p.d) || typeof p.tier !== 'string' || !Array.isArray(p.ch) || !Array.isArray(p.chans)) return null
  const n = p.rid.length
  if (p.ids.length !== n * 11 || p.t.length !== n || p.d.length !== n || p.tier.length !== n || p.ch.length !== n) return null
  const rows: WalkRow[] = []
  for (let i = 0; i < n; i++)
    rows.push({ video_id: p.ids.slice(i * 11, i * 11 + 11), rid: p.rid[i], published_at: isoOfSec(p.t[i]), duration_sec: p.d[i] < 0 ? null : p.d[i], tier: p.tier[i] === '-' ? null : p.tier[i], channel_id: p.chans[p.ch[i]] ?? '' })
  return { at: Number(p.at) || 0, from: String(p.from ?? ''), rows }
}

/** The walk's videos inside the page's filters (upload date, length, tier, channel). */
export const walkPick = (w: Walk, o: { since: string | null; len: SearchLen; tier?: string; channelId?: string }): WalkRow[] =>
  w.rows.filter((r) => fitsFilters(r, o.since, o.len) && (!o.tier || r.tier === o.tier) && (!o.channelId || r.channel_id === o.channelId))
/** Does the walk hold every video since `since` (a date filter it can answer alone)? */
export const walkCovers = (w: Walk, since: string | null) => !!since && !!w.from && since >= w.from

// ---- the tier walk: every video of a small tier (db.TIER_WALK_MAX) with its FTS rowid, the same for every query in that
// tier and kept in KV (search/data.ts tierWalk). A tier-filtered search finds a query's matches among them by FTS rowid
// (db.ftsAmongStmt, ranked), so it ranks the query's doclist and reads no video row, where the plain statement read the
// video row of every match until its page was full. `big`: the tier has more videos than that (the capped statement).

export type TierRow = { video_id: string; rid: string; short: boolean }
export type TierWalk = { at: number; big: boolean; rows: TierRow[] }
type PackedTierWalk = { v: 1; at: number; big: 0 | 1; ids: string; rid: string[]; s: string }

/** Rows as arrays (ids joined: a video id is 11 characters; `s` = 1 for a Short): about half the objects' size. */
export function packTierWalk(w: TierWalk): PackedTierWalk {
  const rows = w.rows.filter((r) => r.video_id.length === 11 && /^\d+$/.test(r.rid))
  return { v: 1, at: w.at, big: w.big ? 1 : 0, ids: rows.map((r) => r.video_id).join(''), rid: rows.map((r) => r.rid), s: rows.map((r) => (r.short ? '1' : '0')).join('') }
}
export function unpackTierWalk(x: unknown): TierWalk | null {
  const p = x as Partial<PackedTierWalk> | null
  if (!p || p.v !== 1 || typeof p.ids !== 'string' || !Array.isArray(p.rid) || typeof p.s !== 'string') return null
  const n = p.rid.length
  if (p.ids.length !== n * 11 || p.s.length !== n) return null
  const rows: TierRow[] = []
  for (let i = 0; i < n; i++) rows.push({ video_id: p.ids.slice(i * 11, i * 11 + 11), rid: String(p.rid[i]), short: p.s[i] === '1' })
  return { at: Number(p.at) || 0, big: p.big === 1, rows }
}
