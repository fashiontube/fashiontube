// The home page's name shelves: houses, designers, and seasons, styles & eras (2026-11-29: under the video shelves three
// walls of grey name pills with raw counts looked cut off from a page of pictures, and "Houses" opened with Nike,
// Jordan, Rolex and MAC). Each shelf is a row of picture tiles, the tier tiles' own anatomy: a cover taken from one
// of the name's own videos, the name, its count.
//
//   which names  houses: the house names (entities.type 'house') whose videos show clothes and runway shows, by count
//                (houseKind below); beauty brands, sneaker and sportswear brands, watchmakers and jewellers are not
//                fashion houses and are left to search and their own pages. Designers: by count. Seasons, styles &
//                eras: the latest shown seasons, then styles and eras by count, alternately (the shelf's heading says
//                what it holds; items, materials and techniques were on it before).
//   the cover    the best of a bounded sample of the name's videos (pickCover): an editorial picture (a runway archive,
//                the house's own channel, a magazine), long, about the name, recent; never a cover another tile
//                shows. A name without a usable video is left out (the candidates outnumber the tiles).
//   the reads    index.tsx loadNames: the candidates by idx_entities_type (one read per type, `LIMIT`), then one sample
//                per name (db.nameSampleStmt: the first links of the name by primary key, their video rows by primary
//                key). Computed by the cron with the rest of the home data (KV home:v1), and only every NAMES_EVERY_MS:
//                the cron keeps the names of the value stored before until then.
import { cardSeasons, foldSame } from '../search/season'
import { nextToFashion } from './home-pick'

/** One tile: the name (entities row) and the id of the video whose picture is its cover. */
export type NameCard = { slug: string; type: string; name: string; count: number; cover: string }
/** The three shelves, and when they were computed (ms). Missing in values stored before 2026-11-29: the page then shows
 *  the name pills of `houses`, `designers` and `topics`, as before. */
export type HomeNames = { at: number; houses: NameCard[]; designers: NameCard[]; topics: NameCard[] }
/** A name as the candidate statements return it. */
export type NameRow = { slug: string; type: string; name: string; count: number }
/** One video of a name's sample (db.nameSampleStmt): listed long videos only. */
export type NameSample = {
  video_id: string
  title: string | null
  published_at: string | null
  duration_sec: number | null
  content_type: string | null
  cats: string | null
  fashion_relevance: number | null
  band_rank: number | null
  /** the channel's tier (A–Z, docs/STANDARD.md §3), kept on the video row */
  tier?: string | null
}

/** Names per shelf: about three desktop rows' worth, two screens on a phone. */
export const NAMES_PER_SHELF = 15
/** A shelf with fewer names is not drawn (the pills of the stored lists stand in). */
export const NAMES_MIN = 4
/** The cron recomputes the names this often; in between it keeps those of the value stored before. */
export const NAMES_EVERY_MS = 6 * 3_600_000
/** Candidates read per shelf and links sampled per name (houses need more: the sample also decides what a house is). */
export const NAME_CANDIDATES = { house: 80, designer: 24, season: 40, style: 16, era: 16 } as const
export const NAME_SAMPLE = { house: 200, other: 60 } as const

/** Label categories (v2 `cat`) of clothes: what a fashion house's videos show besides its beauty line. */
const CLOTHES = new Set(['apparel', 'bags', 'lingerie', 'swimwear', 'bridal'])
/** A sample video's label categories (v2 `cat`, comma-separated in videos.cats). */
export const catsOf = (x: Pick<NameSample, 'cats'>) => String(x.cats ?? '').split(',').map((s) => s.trim()).filter(Boolean)

/**
 * What a house name is, from its sample (the labels of its own videos, nothing written by hand):
 *   'house'  shows collections: at least 3 % of the sample are runway videos and at least 20 % of the labeled ones
 *            show clothes (Chanel, Dior, Giorgio Armani; also with a big beauty line)
 *   'label'  a clothes brand that does not show: at least half of the labeled videos show clothes (Uniqlo, Zara, Levi's)
 *   'other'  beauty (MAC, NARS), sneakers and sportswear (Nike, Jordan), watches and jewellery (Rolex, Cartier)
 * Measured on the local copy (2026-11-29, 200 links each): of the 80 largest house names 22 are houses (Saint Laurent
 * the closest, 4 % runway), 6 labels, and the 52 others are beauty, sneaker, sportswear and watch names.
 */
export function houseKind(sample: NameSample[]): 'house' | 'label' | 'other' {
  const labeled = sample.filter((x) => catsOf(x).length)
  if (!sample.length || !labeled.length) return 'other'
  const runway = sample.filter((x) => x.content_type === 'runway').length / sample.length
  const clothes = labeled.filter((x) => catsOf(x).some((c) => CLOTHES.has(c))).length / labeled.length
  if (runway >= 0.03 && clothes >= 0.2) return 'house'
  return clothes >= 0.5 ? 'label' : 'other'
}

/**
 * What a cover should look like, per kind of name (2026-11-29: covers must read as editorial pictures, not creators'
 * thumbnails with big lettering, reactions or a product on a table): points for the channel the picture comes from
 * (the video's `tier`, the channel's tier: P runway archives and fashion weeks, K houses and designers, D E F
 * magazines, H local media, J industry media, Q museums, S documentaries, interviews and fashion film, B fashion
 * history; every other tier is creators, reviews, styling, resale, beauty or brands of other things: 0) and for the
 * format; `named`: points when the title names the name, `own` when the title begins with it ("Kim Jones on Dior"),
 * and with `mustName` only such a video is a cover (a designer's tile should show the designer). `archive`: a title
 * that names a year more than 6 years back costs a point (an old show's picture is soft); not for designers, styles
 * and eras, whose old pictures are the point. A cover always comes from one of the tiers in `from`: a name with no
 * such video in its sample is left out (a creator's thumbnail never stands in).
 */
type CoverTaste = { from: Record<string, number>; fmt: Record<string, number>; named: number; own: number; mustName: boolean; archive: boolean }
/** Houses and seasons: the show itself, from a runway archive or the house's own channel. */
const SHOWS: CoverTaste = {
  from: { P: 3, K: 3, D: 1.5, E: 1.5, F: 1.5, H: 1.5, J: 1.5, Q: 1.5, S: 1 },
  fmt: { runway: 2, campaign: 1, lookbook: 1, backstage: 1, documentary: 0.5, interview: 0.5, history: 0.5 },
  named: 1,
  own: 0,
  mustName: false,
  archive: true,
}
/** Designers: a portrait in an interview, or their show, from houses, runway channels, magazines and interview channels
 *  (a documentary's thumbnail is often a title card). */
const PEOPLE: CoverTaste = {
  from: { K: 2.5, P: 2.5, D: 2.5, E: 2.5, F: 2.5, S: 2.5, H: 1.5, J: 1.5, Q: 1.5, B: 1.5 },
  fmt: { interview: 2, runway: 1.5, backstage: 1.5, documentary: 1, campaign: 1, history: 1 },
  named: 2,
  own: 1,
  mustName: true,
  archive: false,
}
/** Styles and eras: magazines, museums, fashion history, houses and runways. */
const IDEAS: CoverTaste = {
  from: { D: 2, E: 2, F: 2, K: 2, P: 2, Q: 2, S: 2, B: 2, H: 1, J: 1 },
  fmt: { history: 1.5, documentary: 1.5, runway: 1, lookbook: 1, campaign: 1, backstage: 1 },
  named: 1,
  own: 0,
  mustName: false,
  archive: false,
}
const TASTE: Record<string, CoverTaste> = { house: SHOWS, season: SHOWS, designer: PEOPLE, style: IDEAS, era: IDEAS }
const YEAR_MS = 365.25 * 86_400_000
/** The earliest year a title names (1950–2049), or null. */
const titleYear = (title: string) => {
  const ys = [...title.matchAll(/(?<!\d)(19[5-9]\d|20[0-4]\d)(?!\d)/g)].map((m) => Number(m[1]))
  return ys.length ? Math.min(...ys) : null
}

/** A shouted title ("DIOR! JONATHAN ANDERSON IN HOLLYWOOD!", "WHAT DOES THIS LOOK LIKE?"): an exclamation mark, or
 *  mostly capitals over at least 12 Latin letters. Such videos nearly always carry the same words in big letters on
 *  their thumbnail. The two covers rejected on 11-29 (Dior, Kanye West) both shouted. */
export function shouts(title: string): boolean {
  if (/[!\uFF01]/.test(title)) return true // also the full-width mark
  const letters = title.match(/[A-Za-zÀ-ÖØ-öø-ÿ]/g) ?? []
  return letters.length >= 12 && letters.filter((c) => c !== c.toLowerCase()).length / letters.length > 0.6
}

/** Where the title names this name: 'start', 'in' or null. Seasons in any spelling (FW24 = Fall/Winter 2024 = AW24),
 *  else the folded name. */
function titleNames(title: string, name: NameRow): 'start' | 'in' | null {
  if (name.type === 'season') return cardSeasons(title).includes(name.name) ? 'in' : null
  const n = foldSame(name.name).trim()
  if (n.length < 2) return null
  const at = foldSame(title).indexOf(n)
  return at < 0 ? null : title.slice(0, at).trim() === '' ? 'start' : 'in'
}

/**
 * The cover of one tile: the best video of the sample that no earlier tile uses, or null when none is usable (under a
 * minute, about watches and nothing worn, not from an editorial channel, a designer's not named in the title, or
 * every one taken). Score: the kind of channel and the format (TASTE: at most 5 for a show from a runway archive or
 * the house's own channel), the title names it (+1; a designer +2, +3 at the title's start), the whole video about
 * fashion +0.5, a featured channel +0.5, up to +1 for being new (nothing past 6 years), -1 for an old show's title and
 * -2 for a shouted one (`shouts`: lettering on the picture).
 * `loose` (the name index pages, lib/name-index.ts, where a name must not vanish for want of an editorial picture): any
 * channel (a creator's picture counts 0 for its channel), a watch video (-1: the cover of a watchmaker) and, failing all
 * else, a clip (-3); still never a cover already used, and a designer's still a video whose title names them (another
 * house's show tagged with their name is not their picture).
 */
export function pickCover(sample: NameSample[], name: NameRow, used: Set<string>, now = Date.now(), loose = false): string | null {
  const taste = TASTE[name.type] ?? IDEAS
  const lastYear = new Date(now).getUTCFullYear() - 6
  let best: { id: string; score: number; at: number } | null = null
  for (const x of sample) {
    if (used.has(x.video_id)) continue
    const clip = (x.duration_sec ?? 0) < 60
    // a watch review is no cover for "vintage" (lib/home-pick.ts: watches come after fashion on the home page)
    const watch = nextToFashion({ cats: x.cats })
    if (!loose && (clip || watch)) continue
    const from = taste.from[x.tier ?? ''] ?? 0
    const title = x.title ?? ''
    const named = titleNames(title, name)
    if ((!loose && !from) || (taste.mustName && !named)) continue
    const at = Date.parse(x.published_at ?? '') || 0
    const age = Math.min(6, Math.max(0, (now - at) / YEAR_MS))
    const year = taste.archive ? titleYear(title) : null
    const score =
      from +
      (taste.fmt[x.content_type ?? ''] ?? 0) +
      (named ? taste.named : 0) +
      (named === 'start' ? taste.own : 0) +
      (x.fashion_relevance === 3 ? 0.5 : 0) +
      (x.band_rank === 0 ? 0.5 : 0) +
      (1 - age / 6) -
      (year != null && year < lastYear ? 1 : 0) -
      (shouts(title) ? 2 : 0) -
      (watch ? 1 : 0) -
      (clip ? 3 : 0)
    if (!best || score > best.score || (score === best.score && at > best.at)) best = { id: x.video_id, score, at }
  }
  return best?.id ?? null
}

/** Plain seasons (SS24, FW26) newest show first: SS(Y) is shown in September of Y-1, FW(Y) in February of Y. */
const showOrder = (s: NameRow) => {
  const m = /^(SS|FW)(\d{2})$/.exec(s.name)
  return m ? Number(m[2]) * 2 + (m[1] === 'FW' ? 1 : 0) : -1
}

/** The third shelf's candidates in shelf order: the 4 latest plain seasons, then styles and eras alternately, by count. */
export function topicOrder(seasons: NameRow[], styles: NameRow[], eras: NameRow[]): NameRow[] {
  const latest = seasons.filter((s) => showOrder(s) >= 0).sort((a, b) => showOrder(b) - showOrder(a)).slice(0, 4)
  const mixed: NameRow[] = []
  for (let i = 0; i < Math.max(styles.length, eras.length); i++) {
    if (styles[i]) mixed.push(styles[i])
    if (eras[i]) mixed.push(eras[i])
  }
  return [...latest, ...mixed]
}

/** Tiles in candidate order: each with its cover, names without one left out, at most NAMES_PER_SHELF. */
export function nameCards(cands: NameRow[], samples: Map<string, NameSample[]>, used: Set<string>, now = Date.now()): NameCard[] {
  const out: NameCard[] = []
  for (const e of cands) {
    if (out.length >= NAMES_PER_SHELF) break
    const cover = pickCover(samples.get(e.slug) ?? [], e, used, now)
    if (!cover) continue
    used.add(cover)
    out.push({ slug: e.slug, type: e.type, name: e.name, count: e.count, cover })
  }
  return out
}

/** The houses shelf's candidates: houses that show collections, then clothes labels to fill; each group by count. */
export function houseOrder(houses: NameRow[], samples: Map<string, NameSample[]>): NameRow[] {
  const kind = new Map(houses.map((h) => [h.slug, houseKind(samples.get(h.slug) ?? [])]))
  return [...houses.filter((h) => kind.get(h.slug) === 'house'), ...houses.filter((h) => kind.get(h.slug) === 'label')]
}
