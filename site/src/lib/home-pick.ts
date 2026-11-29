// The home page per reader language (README, Home). The shelves are computed once for every language (index.tsx
// loadHome, KV home:v1) with more candidates than a shelf shows; each reader's cards are chosen from them here, at
// render, without D1. The rule is not settled yet: it lives in this file only, so it is easy to change.
//
//   readable = the channel's language is the reader's interface language, or English, or "multi" (several languages);
//              a channel whose language is missing or unknown counts as readable
//   a shelf  = its readable candidates in their order; the others, in their order, only fill a shelf that would
//              otherwise be short, and never the Live shelf

//   the Live shelf = streams of fashion institutions only (LIVE_TIERS), then the language rule above. Live and upcoming
//              streams are not labeled before they air (fashion_relevance is NULL), so only their channel can be judged:
//              a sneaker creator's game stream or a shopping stream must not lead the home page. /live lists them all.
//   next to fashion = watches and reselling for profit (nextToFashion): on every home shelf, the home Shorts row and the
//              /shorts feed they come after every other candidate, in their order, so they only fill (fashionFirst; the
//              language rule applies after it). Search, browse, the tier, channel and name pages list them as before.
//              2026-11-29: watches and "flip for profit" videos must not lead the home page.

/** Channel categories (channels.category, docs/STANDARD.md §4) whose videos are next to fashion rather than of it:
 *  watch brands, watch reviews, media and podcasts, watch dealers, and creators who resell for profit. */
export const NEXT_TO_FASHION: readonly string[] = ['watch', 'watch-review', 'watch-media', 'watch-podcast', 'watch-resale', 'resale-creator']
/** Label categories (v2 `cat`) of what people wear: a watch video that has one of them is a fashion video too. */
const WORN = new Set(['apparel', 'footwear', 'bags', 'lingerie', 'swimwear', 'bridal', 'makeup', 'skincare', 'haircare', 'fragrance', 'nails'])

/** A card next to fashion: its channel's category is in NEXT_TO_FASHION, or its label's categories (`cats`) name watches
 *  and nothing worn (a jeweller's or a house's watch: Jacob & Co., Louis Vuitton's watchmaking). A card without these
 *  fields (a value stored before they were read, or a stream not labeled yet on another channel) is fashion. */
export function nextToFashion(x: { channel_category?: string | null; cats?: string | null }): boolean {
  if (NEXT_TO_FASHION.includes(String(x.channel_category ?? '').trim().toLowerCase())) return true
  const cats = String(x.cats ?? '').split(',').map((s) => s.trim())
  return cats.includes('watches') && !cats.some((c) => WORN.has(c))
}

/** The candidates in their order, the ones next to fashion after all the others (both keep their own order). */
export function fashionFirst<T extends { channel_category?: string | null; cats?: string | null }>(cands: T[]): T[] {
  const later = cands.filter(nextToFashion)
  return later.length ? [...cands.filter((x) => !nextToFashion(x)), ...later] : cands
}

/** Channel tiers whose streams the home page's Live shelf takes: houses and designers (K), runway and fashion weeks (P),
 *  magazines (D), industry media (E, F), museums (J), schools (Q, R). */
export const LIVE_TIERS: readonly string[] = ['K', 'P', 'D', 'E', 'F', 'J', 'Q', 'R']
/** May this stream be on the home page's Live shelf? (by its channel's tier; the card's `tier`) */
export const liveEligible = (x: { tier?: string | null }) => LIVE_TIERS.includes(String(x.tier ?? ''))

/** /live for one reader (2026-11-29; a 24/7 swimwear loop was its only live stream and Japanese sneaker
 *  gacha, Spanish sales streams and school graduations first among the upcoming ones): the streams the reader can
 *  follow first (readable), and, with `byTier` (live and upcoming: not labeled before they air), those of fashion
 *  institutions (liveEligible) first in each group; every stream stays on the page, each group in its own order. */
export function liveForReader<T extends { tier?: string | null; channel_language?: string | null }>(cands: T[], readerLang: string, byTier: boolean): T[] {
  const rank = (x: T) => (readable(x.channel_language, readerLang) ? 0 : 2) + (byTier && !liveEligible(x) ? 1 : 0)
  return cands
    .map((x, i) => ({ x, i, r: rank(x) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((e) => e.x)
}

/** Channel languages every reader gets, whatever the interface language. */
export const ALWAYS_READABLE = ['en', 'multi']

/** Other names of a base language that channels.language might hold (Cantonese and Mandarin read as zh). Regional
 *  variants (zh-TW, pt-BR, en_GB) need no entry: the part before the first - or _ is the base. */
const ALIASES: Record<string, string> = { yue: 'zh', cmn: 'zh' }

/** Values that say nothing about the language: counted as missing. */
const UNKNOWN = new Set(['', 'und', 'unknown', 'zxx', 'none', 'null'])

/** The base language of a channel language or an interface language: 'zh-Hant' -> 'zh', 'pt-BR' -> 'pt',
 *  'yue' -> 'zh', 'EN' -> 'en'; '' when missing or unknown. */
export function baseLang(tag: string | null | undefined): string {
  const base = String(tag ?? '').trim().toLowerCase().split(/[-_]/)[0]
  if (UNKNOWN.has(base) || !/^[a-z]{2,8}$/.test(base)) return ''
  return ALIASES[base] ?? base
}

/** Can a reader of this interface language follow a video of a channel in that language? `also`: more base languages
 *  the reader reads (the search page adds the languages of the query's script: search/logic.ts queryLangs). */
export function readable(channelLang: string | null | undefined, readerLang: string, also: readonly string[] = []): boolean {
  const ch = baseLang(channelLang)
  return !ch || ALWAYS_READABLE.includes(ch) || ch === baseLang(readerLang) || also.includes(ch)
}

/**
 * Up to `n` cards of one shelf for one reader: the readable candidates in their order, then (when `fill`) the others
 * in their order, only as many as the shelf still needs. `fill` false (the Live shelf) = readable ones only, so the
 * result is empty when nothing is readable. Cards without `channel_language` (values stored before it existed) are
 * readable, so the result is the first n candidates, as before.
 */
export function pickForReader<T extends { channel_language?: string | null }>(cands: T[], readerLang: string, n: number, fill: boolean, also: readonly string[] = []): T[] {
  const out: T[] = []
  const rest: T[] = []
  for (const x of cands) {
    if (out.length >= n) break
    if (readable(x.channel_language, readerLang, also)) out.push(x)
    else if (fill) rest.push(x)
  }
  for (const x of rest) {
    if (out.length >= n) break
    out.push(x)
  }
  return out
}
