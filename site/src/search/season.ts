// Seasons in the spellings titles and queries use (pure; only erasable TypeScript, so node --test runs it directly).
// The library's own season model is the label's (ingest/label.ts normSeason): FW24, SS25, Couture FW24, Resort 2025,
// Pre-Fall 2024, Pre-Spring 2025; their entity pages are /e/fw24, /e/couture-fw24, /e/resort-2025, /e/pre-fall-2024.
// Titles say the same season many ways (FW24, F/W 24, AW24, Fall 2024, Fall-Winter 2024/25, Autumn/Winter 2024-2025,
// 24AW, 2024AW, Automne-Hiver 2024, Otono-Invierno 2024, Herbst/Winter 2024, the Chinese and Japanese year + autumn-winter
// characters, the Korean and Arabic season words with the year …), and the label's code is in the FTS text (summary_en carries the label's names), so search reads a
// query's season in any of these spellings and:
//   seasonsIn         every season a text names (title, query), as the label's codes
//   querySeason       the one season a query names: its codes, its entity slug, the FTS group of its spellings, the
//                     query without it
//   cardSeasons       a card's seasons: what its title says, else its labels (videos.facts)
//   seasonFit         a card against the query's season: 1 the same season, -1 only other seasons, 0 no season at all
// Rules: FW = AW = Fall/Winter = Autumn/Winter; "2024/25" belongs to FW24 (the first year names the season, as the label
// does); two-digit years: 00-40 = 20xx, 41-99 = 19xx (the label's pivot), years 1950-2040 only; a word season with a
// two-digit year needs an apostrophe or a range (Fall '24, Fall Winter 24/25: "fall 10 outfits" is no season); "summer"
// and "winter" alone are no season (Summer 2025 street style is about weather as often as about SS25); a bare year is no
// season; "couture" anywhere in the text makes it a couture season, "couture 2024" alone names both couture seasons of
// that year; Resort = Cruise, and Cruise 2024/25 names Resort 2024 and Resort 2025 (houses and the press count it
// either way).

/** One season named in a text: the label codes it stands for and where it is (folded text = the NFKC text, same length). */
export type SeasonMention = { keys: string[]; start: number; end: number }

/** Lower case, diacritics off, one character for one character (indices stay those of the NFKC text). */
export function foldSame(s: string): string {
  let out = ''
  for (const ch of s) {
    const d = ch.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    out += d.length === ch.length ? d : ch.toLowerCase().length === ch.length ? ch.toLowerCase() : ch
  }
  return out
}

const YEAR_MIN = 1950
const YEAR_MAX = 2040
/** 24 -> 2024, 98 -> 1998 (ingest/label.ts yyyy: over 40 is the 1900s). */
const fullYear = (y: string) => (y.length === 4 ? Number(y) : Number(y) > 40 ? 1900 + Number(y) : 2000 + Number(y))
const yy = (y: number) => String(y % 100).padStart(2, '0')

const SEP = "[\\s/\\-–—_.·・'’]*"
const L = '(?<![a-z0-9])'
const R = '(?![a-z0-9])'
/** a year, then maybe a second one: 2024/25, 2024-2025, 24/25, 2024 2025 (a space only before a four-digit one) */
const Y = "(?<y1>'?(?:19|20)\\d{2}|'?\\d{2})(?:\\s*[/\\-–—]\\s*(?<y2>(?:19|20)?\\d{2})|\\s+(?<y3>(?:19|20)\\d{2}))?"
const Y4 = '(?<y1>(?:19|20)\\d{2})'
const FW_CODE = 'f\\s?/\\s?w|a\\s?/\\s?w|fw|aw'
const SS_CODE = 's\\s?/\\s?s|ss'
const FW_WORDS = `fall(?:${SEP}winter)?|autumn(?:${SEP}winter)?|automne(?:${SEP}hiver)?|otono(?:${SEP}invierno)?|autunno(?:${SEP}inverno)?|outono(?:${SEP}inverno)?|herbst(?:${SEP}winter)?`
const SS_WORDS = `spring(?:${SEP}summer)?|printemps(?:${SEP}ete)?|primavera(?:${SEP}(?:verano|estate|verao))?|fruhjahr(?:${SEP}sommer)?|fruhling(?:${SEP}sommer)?`
const PRE_WORDS = `pre${SEP}fall(?:${SEP}winter)?|prefall|pre${SEP}spring(?:${SEP}summer)?|prespring|resort|cruise|croisiere|crociera|crucero`
const COUTURE_WORDS = `(?:haute${SEP})?couture|alta${SEP}costura`
/** Couture written anywhere in the text (also in Chinese, Japanese and Korean). */
const COUTURE_ANY = /(?<![a-z])(?:haute\s*)?couture(?![a-z])|alta\s*costura|高定|高级定制|高級訂製|高级订制|オートクチュール|오트쿠튀르/
const CJK_FW = '秋冬'
const CJK_SS = '春夏'
/** Arabic: autumn-winter / spring-summer before the year; a one-letter preposition joined to the season word ("for
 *  autumn") is part of the match, so it is not left behind as a word of the query. */
const AR_WORDS = `خريف${SEP}و?${SEP}شتاء|خريف|ربيع${SEP}و?${SEP}صيف|ربيع`

type Kind = 'FW' | 'SS' | 'PRE' | 'COUTURE'
type Pattern = { re: RegExp; kind: Kind; word: boolean }
const P = (src: string, kind: Kind, word = false): Pattern => ({ re: new RegExp(src, 'gd'), kind, word })
const PATTERNS: Pattern[] = [
  P(`${L}(?<w>${PRE_WORDS})${SEP}${Y}${R}`, 'PRE', true),
  P(`${L}${Y4}${SEP}(?<w>${PRE_WORDS})${R}`, 'PRE'),
  P(`${L}(?<w>pf)(?<y1>\\d{2})${R}`, 'PRE'),
  P(`${L}(?<w>${FW_CODE}|${SS_CODE})${SEP}${Y}${R}`, 'FW'),
  P(`${L}(?<y1>(?:19|20)?\\d{2})${SEP}(?<w>${FW_CODE}|${SS_CODE})${R}`, 'FW'),
  P(`${L}(?<w>${FW_WORDS}|${SS_WORDS})${SEP}${Y}${R}`, 'FW', true),
  P(`${L}${Y4}(?:\\s*[/\\-–—]\\s*(?<y2>(?:19|20)?\\d{2}))?${SEP}(?<w>${FW_WORDS}|${SS_WORDS})${R}`, 'FW'),
  P(`(?<!\\d)(?<y1>(?:19|20)?\\d{2})(?:\\s*[/\\-–—]\\s*(?<y2>(?:19|20)?\\d{2}))?\\s*年?\\s*(?<w>${CJK_FW}|${CJK_SS}|早秋|早春度假|度假)`, 'FW'),
  P(`(?<w>${CJK_FW}|${CJK_SS})\\s*${Y4}(?!\\d)`, 'FW'),
  P(`${L}${Y4}${SEP}(?<w>가을${SEP}겨울|봄${SEP}여름|가을|봄)`, 'FW'),
  P(`(?<w>가을${SEP}겨울|봄${SEP}여름)${SEP}${Y4}${R}`, 'FW'),
  P(`(?:[لبو]ـ?)?(?<w>${AR_WORDS})${SEP}${Y4}${R}`, 'FW'),
  P(`${L}(?<w>${COUTURE_WORDS})${SEP}${Y}${R}`, 'COUTURE', true),
  P(`${L}${Y4}${SEP}(?<w>${COUTURE_WORDS})${R}`, 'COUTURE'),
]

/** The label codes one match stands for ([] = not a season after all). */
function keysOf(kind: Kind, w: string, y1: number, y2: number | null, couture: boolean): string[] {
  const c = couture ? 'Couture ' : ''
  if (kind === 'COUTURE') return [`Couture SS${yy(y1)}`, `Couture FW${yy(y1)}`]
  if (kind === 'PRE' || /^(?:早秋|早春度假|度假)$/.test(w)) {
    if (w === 'pf' || w === '早秋' || /^pre.*fall|^prefall/.test(w)) return [`Pre-Fall ${y1}`]
    if (/^pre.*spring|^prespring/.test(w)) return [`Pre-Spring ${y1}`]
    // Resort = Cruise; a range names both years (Cruise 2024/25 is Resort 2024 or 2025, depending on who writes)
    return y2 === y1 + 1 ? [`Resort ${y1}`, `Resort ${y2}`] : [`Resort ${y1}`]
  }
  const ss = /^(?:s|spring|printemps|primavera|fruh|春夏|봄|ربيع)/.test(w)
  return [`${c}${ss ? 'SS' : 'FW'}${yy(y1)}`]
}

/** Every season the text names, in order, overlapping matches resolved to the longer one. */
export function seasonsIn(text: string): SeasonMention[] {
  const s = String(text ?? '').normalize('NFKC')
  if (!/\d/.test(s)) return []
  const f = foldSame(s)
  const couture = COUTURE_ANY.test(f)
  const found: (SeasonMention & { kind: Kind })[] = []
  for (const p of PATTERNS) {
    p.re.lastIndex = 0
    for (const m of f.matchAll(p.re)) {
      const g = m.groups ?? {}
      const raw1 = String(g.y1 ?? '')
      const apostrophe = raw1.startsWith("'") || /['’]\s*$/.test(f.slice(Math.max(0, (m.indices?.groups?.y1?.[0] ?? 0) - 2), m.indices?.groups?.y1?.[0] ?? 0))
      const d1 = raw1.replace(/^'/, '')
      const y1 = fullYear(d1)
      if (y1 < YEAR_MIN || y1 > YEAR_MAX) continue
      let end = (m.index ?? 0) + m[0].length
      let y2: number | null = null
      if (g.y2) {
        const v = fullYear(g.y2)
        y2 = g.y2.length === 2 ? Math.floor(y1 / 100) * 100 + Number(g.y2) : v
      } else if (g.y3) {
        // "Fall Winter 2024 2025": the second year belongs to the season only when it is the next one
        const v = Number(g.y3)
        if (v === y1 + 1) y2 = v
        else end = m.indices?.groups?.y3 ? m.indices.groups.y3[0] : end
      }
      // a word season with a two-digit year: only with an apostrophe or a range (Fall '24, Fall Winter 24/25)
      if (p.word && d1.length === 2 && !apostrophe && y2 == null) continue
      const keys = keysOf(p.kind, String(g.w ?? '').replace(/\s+/g, ''), y1, y2, couture)
      if (keys.length) found.push({ keys, start: m.index ?? 0, end: Math.max(end, m.index ?? 0), kind: p.kind })
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start))
  const out: SeasonMention[] = []
  let at = -1
  for (const x of found) {
    if (x.start < at) continue
    out.push({ keys: x.keys, start: x.start, end: x.end })
    at = x.end
  }
  return out
}

/** A card's seasons as label codes: what its title names (the uploader's own words), else its labels (videos.facts:
 *  "Chanel; FW24; Paris Fashion Week"). [] when neither names one. */
export function cardSeasons(title: string | null | undefined, facts?: string | null): string[] {
  const fromTitle = [...new Set(seasonsIn(title ?? '').flatMap((m) => m.keys))]
  if (fromTitle.length) return fromTitle
  const out: string[] = []
  for (const part of String(facts ?? '').split(';')) {
    const t = part.trim()
    const m = /^(Couture )?(SS|FW)(\d{2})(?: Menswear)?$/.exec(t) ?? /^(Resort|Pre-Fall|Pre-Spring) ((?:19|20)\d{2})$/.exec(t)
    if (!m) continue
    const key = m.length === 4 ? `${m[1] ?? ''}${m[2]}${m[3]}` : `${m[1]} ${m[2]}`
    if (!out.includes(key)) out.push(key)
  }
  return out
}

/** The query's season against a card's: 1 the same (a plain FW24 query takes Couture FW24 too), -1 the card names only
 *  other seasons, 0 the card names none. */
export function seasonFit(want: string[], have: string[]): 1 | 0 | -1 {
  if (!have.length) return 0
  return have.some((k) => want.includes(k)) ? 1 : -1
}

// ---------------------------------------------------------------- the query side

/** Words that, next to a season, only say "the show": a season names a collection, so a title need not repeat them
 *  (Chanel FW24 runway = Chanel FW24). They are left out of the keyword match when the query has another word to
 *  match, and a runway video is preferred instead (search/logic.ts). */
const SHOW_WORDS = new Set([
  'runway', 'runways', 'show', 'shows', 'catwalk', 'defile', 'defiles', 'desfile', 'desfiles', 'sfilata', 'sfilate', 'collection', 'collections',
  'collezione', 'coleccion', 'colecao', 'kollektion', 'fashionshow', 'full', 'fullshow', 'rtw', 'ready-to-wear', 'pret-a-porter',
  '秀', '大秀', '秀场', '秀場', '发布会', '發布會', '系列', 'コレクション', 'ショー', '컬렉션', '쇼', '패션쇼',
])
/** Words that qualify a season without naming anything else (the entity card still shows for "Prada FW23 menswear"). */
const QUALIFIERS = new Set(['menswear', 'womenswear', 'mens', 'womens', 'men', 'women', 'couture', 'haute', 'ready', 'to', 'wear', 'review', 'highlights', 'best', 'looks'])

export type QuerySeason = {
  /** the label codes a card may carry to be of this season */
  keys: string[]
  /** the season's entity page when the query names exactly one (fw24, couture-fw24, resort-2025, pre-fall-2024) */
  slug: string | null
  /** the FTS5 expression for the season in its common spellings (search/season.ts seasonFts) */
  fts: string
  /** the query without the season (NFKC, single spaces) */
  rest: string
  /** the words of `rest` the keyword match keeps (show words dropped when another word is left) */
  restWords: string[]
  /** show words were dropped (runway, show, collection …): prefer runway videos */
  show: boolean
  /** the last of `restWords` is the last word typed (the keyword match makes it a prefix: "Prada fall 2023 mensw"); not
   *  when the season or a dropped show word came after it */
  prefix: boolean
}

const slugOf = (key: string) => key.toLowerCase().replace(/\s+/g, '-')

/** Words of a text as the keyword match splits them (whitespace; punctuation the FTS tokenizer ignores is trimmed). */
const wordsOf = (s: string) =>
  s
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(Boolean)

/** The one season a query names (several different ones, or none: null). */
export function querySeason(query: string): QuerySeason | null {
  const s = String(query ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim()
  if (!s || s.length > 200) return null
  const ms = seasonsIn(s)
  if (!ms.length) return null
  const sig = (m: SeasonMention) => [...m.keys].sort().join('|')
  if (new Set(ms.map(sig)).size > 1) return null
  const keys0 = ms[0].keys
  // a plain half season takes its couture show too: FW24 lists Couture FW24
  const keys = keys0.length === 1 && /^(SS|FW)\d{2}$/.test(keys0[0]) ? [keys0[0], `Couture ${keys0[0]}`] : keys0
  let rest = ''
  let at = 0
  for (const m of ms) {
    rest += `${s.slice(at, m.start)} `
    at = m.end
  }
  rest += s.slice(at)
  rest = rest.replace(/\s+/g, ' ').trim()
  const words = wordsOf(rest)
  const isShow = (w: string) => SHOW_WORDS.has(foldSame(w))
  const keep = words.filter((w) => !isShow(w))
  const show = keep.length > 0 && keep.length < words.length
  const seasonLast = !s.slice(ms[ms.length - 1].end).trim()
  return {
    keys,
    slug: keys0.length === 1 ? slugOf(keys0[0]) : null,
    fts: seasonFts(keys0),
    rest,
    restWords: show ? keep : words,
    show,
    prefix: !seasonLast && words.length > 0 && !(show && isShow(words[words.length - 1])),
  }
}

/** The words of the query besides its season and the words that only qualify it (show words, menswear …): what must be a
 *  name for the season's card to show ("Chanel", "Raf Simons"). */
export function seasonRestName(qs: QuerySeason): string {
  return wordsOf(qs.rest)
    .filter((w) => !SHOW_WORDS.has(foldSame(w)) && !QUALIFIERS.has(foldSame(w).replace(/['’]s$/, 's')))
    .join(' ')
}

/** A narrower match for a season with nothing else to match (the agent's all-words search for "FW24" alone, which joins
 *  every match to its row to order them): the codes as one word (fw24, aw24, 24aw, 2024aw …) in titles only, as a lone
 *  word is searched there; other seasons their words in titles. "FW24" alone: 431 title matches before, about 900. */
export function seasonTitleFts(keys: string[]): string {
  const codes: string[] = []
  for (const key of keys) {
    const m = /^(?:Couture )?(SS|FW)(\d{2})$/.exec(key)
    if (!m) continue
    const y4 = String(fullYear(m[2]))
    for (const c of m[1] === 'FW' ? ['fw', 'aw'] : ['ss']) for (const t of [`${c}${m[2]}`, `${m[2]}${c}`, `${y4}${c}`]) if (!codes.includes(`"${t}"`)) codes.push(`"${t}"`)
  }
  const couture = keys.length === 2 && keys.every((k) => /^Couture (SS|FW)\d{2}$/.test(k))
  if (codes.length && !couture) return `title : (${codes.join(' OR ')})`
  return `title : ${seasonFts(keys)}`
}

/** FTS5 expression for one season in the spellings that find most of its videos, kept short because every term costs:
 *  FTS5 ranks each match against every term of the OR, so 25 spellings made "FW24" alone take 815 ms on the local copy
 *  (13 take 27 ms, the plain code 20 ms) for 2 % more matches. Codes match anywhere (the label's code is in summary_en:
 *  that alone finds 5,900 of the 6,854 videos any spelling finds for FW24); the words within one token of the year,
 *  either order (NEAR: Fall Winter 2024, 2024 Fall, Fall-Winter 2024/25). Left out: A/W and S/S with a slash (their
 *  one-letter tokens are in most rows), the season words of other languages (Automne-Hiver, Otono-Invierno, Herbst:
 *  17 more videos for 22 ms; such a title is still read as the season for the order, seasonsIn), two-digit years after
 *  a word (Fall Winter 24/25), summer / winter alone. */
export function seasonFts(keys: string[]): string {
  const terms: string[] = []
  const add = (t: string) => {
    if (!terms.includes(t)) terms.push(t)
  }
  const near = (a: string, b: string, n = 1) => add(`NEAR("${a}" "${b}", ${n})`)
  for (const key of keys) {
    let m = /^(Couture )?(SS|FW)(\d{2})$/.exec(key)
    if (m) {
      const y2 = m[3]
      const y4 = String(fullYear(y2))
      if (m[2] === 'FW') {
        for (const c of ['fw', 'aw']) for (const t of [`${c}${y2}`, `${y2}${c}`, `${y4}${c}`, `${c} ${y2}`, `${c} ${y4}`]) add(`"${t}"`)
        near('fall', y4)
        near('autumn', y4)
        near(y4, '秋 冬', 2)
      } else {
        for (const t of [`ss${y2}`, `${y2}ss`, `${y4}ss`, `ss ${y2}`, `ss ${y4}`]) add(`"${t}"`)
        near('spring', y4)
        near(y4, '春 夏', 2)
      }
      continue
    }
    m = /^(Resort|Pre-Fall|Pre-Spring) (\d{4})$/.exec(key)
    if (!m) continue
    const y4 = m[2]
    if (m[1] === 'Resort') {
      near('resort', y4)
      near('cruise', y4)
    } else if (m[1] === 'Pre-Fall') {
      near('pre fall', y4, 2)
      near('prefall', y4)
    } else {
      near('pre spring', y4, 2)
      near('prespring', y4)
    }
  }
  // couture of a year (both halves: "Balenciaga couture 2024"): the word couture, and the year or one of its codes
  if (keys.length === 2 && keys.every((k) => /^Couture (SS|FW)\d{2}$/.test(k))) {
    const y2 = keys[0].slice(-2)
    const codes = ['fw', 'aw', 'ss'].flatMap((c) => [`"${c}${y2}"`, `"${y2}${c}"`])
    return `(("couture" OR "costura") AND ("${fullYear(y2)}" OR ${codes.join(' OR ')}))`
  }
  return `(${terms.join(' OR ')})`
}
