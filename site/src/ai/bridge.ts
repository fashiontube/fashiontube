// Web -> library bridge, the pure part: which named shows, collections and people a web answer relies on, and how to
// look each one up in the library (entity slugs by primary key, a title FTS match). The lookups themselves are in
// bridge-db.ts. No imports and only erasable TypeScript, so node runs the tests directly (src/ai/agent.test.mjs).
//   shows    "<House> <season> <year>" from the web text and the source titles (Chanel Cruise 2026/27, Dior Spring
//            2027, SS26 …; Chinese season words and house names are read too). A season without a house takes the
//            house the question or the text names.
//   people   two or three capitalised words (Matthieu Blazy): kept only if the library has them as a person or a
//            designer (checked in bridge-db.ts), so a place or a phrase never shows up as a "miss".
//   named    names the final model call listed for the answer ("names"): looked up the same way.

export type BridgeTerm = { term: string; kind: 'show' | 'person' | 'named' }

/** Houses the bridge knows by name (a season without a house borrows one of these from the question or the text). */
export const HOUSES = [
  'Chanel', 'Dior', 'Louis Vuitton', 'Gucci', 'Hermès', 'Prada', 'Miu Miu', 'Saint Laurent', 'Balenciaga', 'Bottega Veneta', 'Loewe', 'Celine',
  'Valentino', 'Versace', 'Givenchy', 'Burberry', 'Fendi', 'Maison Margiela', 'Margiela', 'Comme des Garçons', 'Jacquemus', 'Alexander McQueen',
  'McQueen', 'Stella McCartney', 'Chloé', 'Lanvin', 'Balmain', 'Moncler', 'Ferragamo', 'Giorgio Armani', 'Armani', 'Dolce & Gabbana', 'Max Mara',
  'Sacai', 'Issey Miyake', 'Yohji Yamamoto', 'Rick Owens', 'Thom Browne', 'Marni', 'Jil Sander', 'Tom Ford', 'Ralph Lauren', 'Schiaparelli', 'Mugler',
  'Kenzo', 'Coperni', 'JW Anderson', 'Simone Rocha', 'Erdem', 'Junya Watanabe', 'Undercover', 'Dries Van Noten', 'Ann Demeulemeester',
  'Courrèges', 'Patou', 'Alaïa', 'Off-White', 'Moschino', 'Missoni', 'Etro', 'Ferragamo', 'Tod’s', 'Zegna', 'Loro Piana', 'Brioni', 'Khaite',
  'The Row', 'Proenza Schouler', 'Michael Kors', 'Marc Jacobs', 'Coach', 'Ganni', 'Acne Studios', 'Wales Bonner', 'Gaultier', 'Jean Paul Gaultier',
]

/** Chinese house names -> the Latin name the library uses. */
const ZH_HOUSES: [RegExp, string][] = [
  [/香奈儿|香奈兒|香奈爾/, 'Chanel'], [/迪奥|迪奧/, 'Dior'], [/路易威登|路易威?登/, 'Louis Vuitton'], [/古驰|古馳|古姿/, 'Gucci'], [/爱马仕|愛馬仕/, 'Hermès'],
  [/普拉达|普拉達/, 'Prada'], [/缪缪|繆繆/, 'Miu Miu'], [/圣罗兰|聖羅蘭/, 'Saint Laurent'], [/巴黎世家/, 'Balenciaga'], [/葆蝶家/, 'Bottega Veneta'],
  [/罗意威|羅意威/, 'Loewe'], [/思琳|瑟琳/, 'Celine'], [/华伦天奴|華倫天奴/, 'Valentino'], [/范思哲|凡賽斯|范思哲/, 'Versace'], [/纪梵希|紀梵希/, 'Givenchy'],
  [/博柏利|巴寶莉/, 'Burberry'], [/芬迪/, 'Fendi'], [/马吉拉|馬吉拉|梅森马吉拉/, 'Maison Margiela'], [/川久保玲/, 'Comme des Garçons'], [/麦昆|麥昆/, 'Alexander McQueen'],
  [/蔻依|蔻伊/, 'Chloé'], [/浪凡/, 'Lanvin'], [/巴尔曼|巴爾曼/, 'Balmain'], [/盟可睐|盟可睞/, 'Moncler'], [/菲拉格慕/, 'Ferragamo'], [/阿玛尼|亞曼尼|阿瑪尼/, 'Giorgio Armani'],
  [/杜嘉班纳|杜嘉班納/, 'Dolce & Gabbana'], [/麦丝玛拉|麥絲瑪拉/, 'Max Mara'], [/三宅一生/, 'Issey Miyake'], [/山本耀司/, 'Yohji Yamamoto'], [/夏帕瑞丽|夏帕瑞麗/, 'Schiaparelli'],
  // Japanese, Korean and Arabic spellings of the houses people ask about most (Ask v5: the answer's language follows the question)
  [/コム・?デ・?ギャルソン/, 'Comme des Garçons'], [/ヨウジ・?ヤマモト/, 'Yohji Yamamoto'], [/イッセイ・?ミヤケ/, 'Issey Miyake'], [/シャネル|샤넬|شانيل/, 'Chanel'],
  [/ディオール|디올|ديور/, 'Dior'], [/エルメス|에르메스|هيرميس/, 'Hermès'], [/グッチ|구찌|غوتشي/, 'Gucci'], [/プラダ|프라다|برادا/, 'Prada'], [/ルイ・?ヴィトン|루이\s?비통|لويس فويتون/, 'Louis Vuitton'],
  [/マルジェラ|마르지엘라/, 'Maison Margiela'], [/サカイ/, 'Sacai'], [/ジュンヤ・?ワタナベ/, 'Junya Watanabe'], [/アンダーカバー/, 'Undercover'], [/バレンシアガ|발렌시아가/, 'Balenciaga'],
  [/セリーヌ|셀린느/, 'Celine'], [/サンローラン|생로랑/, 'Saint Laurent'], [/ミュウミュウ|미우미우/, 'Miu Miu'],
]

/** Case-insensitive letters without the "i" flag (the house words before a season must stay capitalised). */
const ci = (w: string) => w.replace(/[a-zé]/g, (c) => (c === 'é' ? '[éÉeE]' : `[${c}${c.toUpperCase()}]`))
const SEASON_EN = ['cruise', 'resort', 'pre[- ]?fall', 'pre[- ]?spring', 'spring[/ -]summer', 'fall[/ -]winter', 'autumn[/ -]winter', 'haute couture', 'couture', "métiers d['’]art", 'spring', 'summer', 'fall', 'autumn', 'winter']
  .map((w) => w.replace(/[a-zé]+/g, (x) => ci(x)))
  .join('|')
const SEASON_RE = new RegExp(`^(?:${SEASON_EN})$`)
/** Chinese season words -> English. */
const ZH_SEASONS: [RegExp, string][] = [
  [/早春度假|度假系列|度假大秀|度假/, 'Cruise'], [/高级定制|高級訂製|高级订制|高定|高訂/, 'Haute Couture'], [/高级手工坊|高級手工坊|手工坊/, 'Métiers d’Art'],
  [/早秋/, 'Pre-Fall'], [/春夏/, 'Spring/Summer'], [/秋冬/, 'Fall/Winter'],
]

const titleCase = (w: string) => (w.length > 3 && w === w.toUpperCase() && /[A-Z]/.test(w) ? w[0] + w.slice(1).toLowerCase() : w)

function canonSeason(s: string): string {
  const t = s.toLowerCase().replace(/\s+/g, ' ')
  if (t === 'cruise' || t === 'resort') return t === 'cruise' ? 'Cruise' : 'Resort'
  if (/^pre[- ]?fall$/.test(t)) return 'Pre-Fall'
  if (/^pre[- ]?spring$/.test(t)) return 'Pre-Spring'
  if (/^spring[/ -]summer$/.test(t)) return 'Spring/Summer'
  if (/^(fall|autumn)[/ -]winter$/.test(t)) return 'Fall/Winter'
  if (t === 'haute couture' || t === 'couture') return 'Haute Couture'
  if (/^m[ée]tiers d['’]art$/.test(t)) return 'Métiers d’Art'
  return t[0].toUpperCase() + t.slice(1)
}

/** "26" -> "2026"; "2026" stays; "2026/27" and "2026-27" -> "2026/27". */
function canonYear(y: string, y2?: string): string {
  const full = y.length === 2 ? `20${y}` : y
  if (!y2) return full
  const tail = y2.length === 4 ? y2.slice(2) : y2
  return `${full}/${tail}`
}

/** Every house a text names with where it is written (`at`, `end`: offsets in the text), in order of appearance (the
 *  known list, then the Chinese / Japanese / Korean / Arabic names), each house once, at most 4. */
export function housesAt(text: string): { name: string; at: number; end: number }[] {
  const s = String(text ?? '')
  const found: { name: string; at: number; end: number }[] = []
  for (const h of HOUSES) {
    const re = new RegExp(`(^|[^\\p{Script=Latin}])${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{Script=Latin}])`, 'iu')
    const m = re.exec(s)
    if (m) found.push({ name: h, at: m.index + m[1].length, end: m.index + m[0].length })
  }
  for (const [re, name] of ZH_HOUSES) {
    const m = re.exec(s)
    if (m) found.push({ name, at: m.index, end: m.index + m[0].length })
  }
  // "Margiela" inside "Maison Margiela", "McQueen" inside "Alexander McQueen": the longer name only
  const sorted = found.sort((a, b) => a.at - b.at)
  const out: { name: string; at: number; end: number }[] = []
  for (const f of sorted) if (!out.some((o) => o.name === f.name) && !sorted.some((o) => o.name !== f.name && o.name.includes(f.name))) out.push(f)
  return out.slice(0, 4)
}

/** Every house a text names, in order of appearance (housesAt), at most 4. */
export function housesIn(text: string): string[] {
  return housesAt(text).map((h) => h.name)
}

/** A house named in a text: the known list (case-insensitive), then the Chinese names. */
export function houseIn(text: string): string | null {
  const s = String(text ?? '')
  let best: { name: string; at: number } | null = null
  for (const h of HOUSES) {
    const re = new RegExp(`(^|[^\\p{Script=Latin}])${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{Script=Latin}])`, 'iu')
    const m = re.exec(s)
    if (m && (!best || m.index < best.at)) best = { name: h, at: m.index }
  }
  if (best) return best.name
  for (const [re, name] of ZH_HOUSES) if (re.test(s)) return name
  return null
}

const LEAD_WORDS = new Set(['the', 'a', 'an', 'his', 'her', 'its', 'their', 'this', 'that', 'latest', 'first', 'new', 'next', 'last', 'upcoming', 'recent', 'debut', 'in', 'at', 'of', 'for', 'and', 'with', 'from'])

/** Shows and collections named in one text ("CHANEL Cruise 2026/27 show", "Dior Spring 2027", "SS26", and Chinese titles such as 2026/27 + the Chinese for Cruise collection). */
export function showTerms(text: string, houseHint: string | null): string[] {
  const out: string[] = []
  const push = (house: string | null, season: string, year: string) => {
    const h = house ?? houseHint
    if (!h) return
    const term = `${h} ${season} ${year}`
    if (!out.some((t) => t.toLowerCase() === term.toLowerCase())) out.push(term)
  }
  const s = String(text ?? '')
  // English: [House] Season Year[/YY]
  const re = new RegExp(`((?:[A-Z][\\p{L}&'’.-]*\\s+){0,3})(${SEASON_EN})\\s*['’]?(\\d{4}|\\d{2})(?:\\s*[/–-]\\s*(\\d{4}|\\d{2}))?(?![\\d])`, 'gu')
  for (const m of s.matchAll(re)) {
    if (m[3].length === 2 && !/^['’]/.test(s.slice((m.index ?? 0) + m[1].length + m[2].length).trim())) continue // "Spring 26" without an apostrophe: too loose
    const year = canonYear(m[3], m[4])
    if (Number(year.slice(0, 4)) < 1950 || Number(year.slice(0, 4)) > 2035) continue
    const words = m[1].trim().split(/\s+/).filter(Boolean)
    while (words.length && LEAD_WORDS.has(words[0].toLowerCase())) words.shift()
    const raw = words.map(titleCase).join(' ').replace(/['’]s$/, '')
    // a known house; otherwise the question's or the text's house; only without one, two capitalised words as they are
    const house = raw ? (houseIn(raw) ?? (!houseHint && words.length <= 2 && /^[A-Z]/.test(raw) ? raw : null)) : null
    push(house, canonSeason(m[2]), year)
  }
  // SS26 / FW25 / AW24
  for (const m of s.matchAll(/(?:([A-Z][\p{L}&'’.-]*(?:\s+[A-Z][\p{L}&'’.-]*){0,2})\s+)?\b(SS|FW|AW)\s?(\d{2})\b/gu)) {
    const season = m[2] === 'SS' ? 'Spring/Summer' : 'Fall/Winter'
    push(m[1] ? houseIn(m[1]) : null, season, `20${m[3]}`)
  }
  // year first, as Chinese titles write it: 2026/27 then the season word (ZH_SEASONS: Cruise collection, spring/summer …),
  // also after a house name in Chinese
  for (const m of s.matchAll(/(20\d{2})(?:\s*[/／-]\s*(\d{2,4}))?\s*(?:年)?\s*([^\s\d，。、,.]{1,8})/gu)) {
    const zh = ZH_SEASONS.find(([r]) => r.test(m[3]))
    const en = SEASON_RE.test(m[3]) ? canonSeason(m[3]) : null
    if (zh || en) push(houseIn(s.slice(Math.max(0, (m.index ?? 0) - 12), (m.index ?? 0) + 2)), zh ? zh[1] : en!, canonYear(m[1], m[2]))
  }
  return out
}

const NAME_STOP = new Set(
  'The A An And Or Of In On At By For With From To As Its His Her Their This That These Those Fashion Week Show Collection Cruise Resort Spring Summer Fall Autumn Winter Couture Paris Milan London New York Sydney Tokyo Seoul Shanghai Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February March April May June July August September October November December Art Deco Country Reserve Museum Grand Palais Creative Director Chief Executive House Maison Group CEO Vogue WWD ELLE GQ BoF Runway Designer Artistic Founder Chairman President Model Actress Actor Singer Photographer Stylist Editor Former Late Under'.split(
    ' ',
  ),
)

/** Words that put a name in a role the answer is about (designers, executives, a debut), in the languages web answers
 *  come back in. A name next to none of them (a guest, a model in the cast, a venue) is not looked up. */
const ROLE_NEAR = /creative director|artistic director|design director|head designer|designer|chief executive|\bceo\b|founder|appointed|succeed|successor|debut|collection|couturier|direttore creativo|directeur artistique|directrice artistique|director creativo|创意总监|創意總監|艺术总监|藝術總監|设计师|設計師|接任|继任|繼任/i

/** Two or three capitalised words that could be a person (verified against the library later), when a role word is
 *  within 40 characters in the same sentence. A possessive ends the name ("Matthieu Blazy's Cruise" -> Matthieu Blazy). */
export function personCandidates(text: string): string[] {
  const out: string[] = []
  const src = String(text ?? '')
  const WORD = `[A-Z]\\p{Ll}[\\p{L}-]*(?:['’](?!s(?![\\p{L}]))\\p{L}+)?`
  const re = new RegExp(`(?<![\\p{L}])(${WORD}(?:\\s+(?:(?:de|van|von|da|di|del|der|du|le|la)\\s+)?${WORD}){1,3})(?![\\p{L}])`, 'gu')
  for (const m of src.matchAll(re)) {
    const words = m[1].split(/\s+/)
    while (words.length && NAME_STOP.has(words[words.length - 1])) words.pop() // "Matthieu Blazy Cruise" -> "Matthieu Blazy"
    while (words.length && NAME_STOP.has(words[0])) words.shift() // "Designer Dries van Noten" -> "Dries van Noten"
    if (words.length < 2 || words.some((w) => NAME_STOP.has(w))) continue
    const name = words.join(' ')
    const at = m.index ?? 0
    const from = Math.max(0, at - 40, ...[...src.slice(0, at).matchAll(/[.!?。！？]/g)].map((x) => (x.index ?? 0) + 1))
    const stop = src.slice(at + name.length).search(/[.!?。！？]/)
    const to = Math.min(at + name.length + 40, stop < 0 ? src.length : at + name.length + stop)
    if (!ROLE_NEAR.test(src.slice(from, to))) continue
    if (!out.includes(name)) out.push(name)
  }
  return out.slice(0, 3)
}

/**
 * Terms to look up after a web answer: shows from the web text and the source titles (house borrowed from the question
 * or the text when a season is named alone), people from the web text, and the names the final model call listed.
 * Deduped (case-insensitive), at most 8.
 */
export function bridgeTerms(o: { question?: string; webText?: string; titles?: string[]; names?: string[] }): BridgeTerm[] {
  const hint = houseIn(o.question ?? '') ?? houseIn(o.webText ?? '') ?? houseIn((o.titles ?? []).join(' · '))
  const out: BridgeTerm[] = []
  const add = (term: string, kind: BridgeTerm['kind']) => {
    const t = term.replace(/\s+/g, ' ').trim().slice(0, 80)
    if (t.length < 3 || out.some((x) => x.term.toLowerCase() === t.toLowerCase())) return
    out.push({ term: t, kind })
  }
  for (const n of o.names ?? []) if (typeof n === 'string') add(n, 'named')
  for (const t of showTerms(o.webText ?? '', hint)) add(t, 'show')
  for (const title of o.titles ?? []) for (const t of showTerms(title, hint)) add(t, 'show')
  for (const p of personCandidates(o.webText ?? '')) add(p, 'person')
  return out.slice(0, 8)
}

/** Same slug rule as the exporter: NFKD, accents off, lowercase, runs of anything else -> "-". */
export const slugify = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

/** Entity slugs a term may be stored under: the name, and for a show the usual suffixes ("-show", "-fashion-show",
 *  "-collection"), a split season's own year (2026/27 -> 2027), cruise <-> resort, spring-summer -> spring / ss. */
export function termSlugs(term: string): string[] {
  const base = slugify(term)
  if (!base) return []
  const out = new Set([base])
  const m = /^(.*?)(cruise|resort|pre-fall|spring-summer|fall-winter|haute-couture|metiers-d-art|spring|summer|fall|autumn|winter)-((?:19|20)\d{2})(?:-(\d{2,4}))?$/.exec(base)
  if (m) {
    const [, house, season, y1, y2] = m
    // a split season is named by its second year: Cruise 2026/27 = "Cruise 2027" (Cruise 2026 is the season before)
    const years = y2 ? [`${y1}-${y2}`, y2.length === 2 ? `${y1.slice(0, 2)}${y2}` : y2] : [y1]
    const ALT: Record<string, string[]> = {
      cruise: ['cruise', 'resort'],
      resort: ['resort', 'cruise'],
      'spring-summer': ['spring-summer', 'spring', 'ss'],
      'fall-winter': ['fall-winter', 'fall', 'autumn-winter', 'fw', 'aw'],
      'haute-couture': ['haute-couture', 'couture'],
    }
    for (const s of ALT[season] ?? [season]) for (const y of years) for (const suf of ['', '-show', '-fashion-show', '-collection']) out.add(`${house}${s}-${y}${suf}`)
  }
  return [...out].slice(0, 48)
}

const ftsTok = (w: string) => `"${w.replace(/"/g, '')}"`

/** A show name: a season word and a year ("Chanel Cruise 2026/27", "Dior Spring/Summer 2027"). */
export const isShowTerm = (term: string) => /\b(cruise|resort|pre-?fall|spring|summer|fall|autumn|winter|couture|m[ée]tiers)\b/i.test(term) && /\b(19|20)\d{2}\b/.test(term)

/** A title-only FTS5 match for a term. A show: every word required, a split season's years and cruise/resort as
 *  alternatives (titles write "CHANEL | Cruise 2026/27"). Any other name: the words as one phrase ("Miami Art Week" must
 *  not match "Art Hearts Fashion Miami Swim Week"). null when the term has fewer than 2 usable words (too broad). */
export function termMatch(term: string): string | null {
  const words = slugify(term).split('-').filter((w) => w.length >= 2 || /^\d+$/.test(w))
  if (words.length < 2) return null
  if (!isShowTerm(term)) return `title : "${words.join(' ')}"`
  const parts: string[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    if (/^(19|20)\d{2}$/.test(w) && /^\d{2}$/.test(words[i + 1] ?? '')) {
      // "2026/27": the title says "2026/27" or "2027" (never "2026" alone: that is the season before)
      parts.push(`(${ftsTok(`${w.slice(0, 2)}${words[i + 1]}`)} OR (${ftsTok(w)} AND ${ftsTok(words[i + 1])}))`)
      i++
    } else if (w === 'cruise' || w === 'resort') parts.push(`(${ftsTok('cruise')} OR ${ftsTok('resort')})`)
    else if ((w === 'spring' || w === 'fall' || w === 'autumn') && (words[i + 1] === 'summer' || words[i + 1] === 'winter')) {
      parts.push(w === 'spring' ? ftsTok('spring') : `(${ftsTok('fall')} OR ${ftsTok('autumn')})`)
      i++
    } else if (w === 'haute' && words[i + 1] === 'couture') {
      parts.push(ftsTok('couture'))
      i++
    } else parts.push(ftsTok(w))
  }
  return `title : (${parts.join(' AND ')})`
}
