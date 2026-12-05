// What the edge cache keys a request by (src/index.tsx: the pages and the same-for-everyone JSON answers): the path and
// only the query parameters its route reads, each normalized the way the route reads it. The routes read those
// parameters through the same functions, so a key and the page stored under it always agree. Anything else (fbclid,
// utm_*, ref, gclid, a made-up ?x=1) changes nothing on the page, so it never makes a new cache entry or an uncached
// render: shared links arrive with tracking parameters and must hit the copy everyone else gets. Launch review
// 2026-11-21 (B1, B3, B4).
import { FORMATS as FORMAT_LIST } from '../access/defs'
import { parseSearchMode } from '../search/logic'
import { CHANNEL_MAX_PAGE, clampInt, MAX_PAGE, TIERS } from './format'
import { INDEX, INDEX_KEYS, kindParam } from './name-index'

export { CHANNEL_MAX_PAGE, MAX_PAGE }

/** The kinds of name a link can carry (entities.type and video_entities.type; garment and topic are v1 leftovers). */
export const ENTITY_TYPES = new Set([
  'city', 'collab', 'credit', 'designer', 'era', 'event', 'garment', 'house', 'item', 'material', 'music', 'person', 'product', 'ref',
  'region', 'retailer', 'season', 'style', 'technique', 'topic', 'venue',
])
/** The video formats (videos.content_type) an entity page can be narrowed to. */
export const FORMATS = new Set(FORMAT_LIST)

export const pageParam = (v: string | null | undefined, max = MAX_PAGE) => clampInt(v, 1, 1, max)
export const searchQuery = (v: string | null | undefined) => (v ?? '').trim().slice(0, 200)
export const searchTier = (v: string | null | undefined) => {
  const t = (v ?? '').toUpperCase()
  return TIERS.includes(t) ? t : undefined
}
export const searchChannel = (v: string | null | undefined) => (v ?? '').trim().slice(0, 100) || undefined
/** ?type= on an entity page: one of the kinds of name, and (with the entity's own types) one it really has. */
export const entityTypeParam = (v: string | null | undefined, own?: string[]) => (v && ENTITY_TYPES.has(v) && (!own || own.includes(v)) ? v : undefined)
export const formatParam = (v: string | null | undefined) => (v && FORMATS.has(v) ? v : undefined)
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/

type Keep = [name: string, norm: (v: string | null) => string | null]
const page = (max = MAX_PAGE): Keep => ['page', (v) => (pageParam(v, max) > 1 ? String(pageParam(v, max)) : null)]
const only = (name: string, value: string): Keep => [name, (v) => (v === value ? value : null)]

/** Per path, in a fixed order: the parameters its route reads and their normalized values (null = left out: a default,
 *  or a value the route ignores). ?lang= is not here: a request with it sets a cookie and is never cached. */
const PARAMS: [RegExp, Keep[]][] = [
  [
    /^\/search$/,
    [
      ['q', (v) => searchQuery(v) || null],
      ['tier', (v) => searchTier(v) ?? null],
      ['channel', (v) => searchChannel(v) ?? null],
      ['sort', (v) => (parseSearchMode({ sort: v }).sort === 'new' ? 'new' : null)],
      ['date', (v) => (parseSearchMode({ date: v }).date !== 'any' ? parseSearchMode({ date: v }).date : null)],
      ['len', (v) => (parseSearchMode({ len: v }).len !== 'any' ? parseSearchMode({ len: v }).len : null)],
      page(),
    ],
  ],
  [/^\/t\/[A-Za-z]$/, [only('view', 'channels'), page()]],
  [/^\/s\/[a-z_]+$/, [page()]],
  [/^\/c\/[^/]+$/, [only('tab', 'shorts'), page(CHANNEL_MAX_PAGE)]],
  [/^\/e\/[^/]+$/, [['type', (v) => entityTypeParam(v) ?? null], ['fmt', (v) => formatParam(v) ?? null], only('sort', 'new'), page()]],
  // the name index pages (lib/name-index.ts): one of the page's own chips, and a page no deeper than a kind can go (the
  // route reads a page past a kind's last as its last)
  ...INDEX_KEYS.map((index): [RegExp, Keep[]] => [new RegExp(`^/names/${index}$`), [['kind', (v) => kindParam(index, v) ?? null], page(INDEX.maxPage)]]),
  [/^\/shorts\/[A-Za-z0-9_-]{11}$/, [['c', (v) => (v && CHANNEL_ID_RE.test(v) ? v : null)]]],
]

/** The parameters of this path that change what its page shows, normalized, in a fixed order. */
export function keptParams(path: string, sp: URLSearchParams): [string, string][] {
  const keep = PARAMS.find(([re]) => re.test(path))?.[1] ?? []
  const out: [string, string][] = []
  for (const [name, norm] of keep) {
    const v = norm(sp.get(name))
    if (v != null) out.push([name, v])
  }
  return out
}

/** "?a=1&b=2" of keptParams, or "" (the request's address as its page sees it: language links, pager, cache key). */
export function keptSearch(path: string, sp: URLSearchParams): string {
  const qs = new URLSearchParams(keptParams(path, sp)).toString()
  return qs ? `?${qs}` : ''
}

// ---------------------------------------------------------------- how long the edge keeps a page

/** One video's page: /v/<id> and /shorts/<id>. */
export const VIDEO_PAGE = /^\/(?:v|shorts)\/[A-Za-z0-9_-]{11}$/
export type PageLife = {
  /** served as it is (X-Cache: HIT) for this long after it was stored */
  freshS: number
  /** past freshS and younger than this: served at once and rendered again behind the response (X-Cache: UPDATING) */
  updatingS: number
  /** the edge keeps the copy this long (its stored s-maxage); a render that fails serves it meanwhile (X-Cache: STALE) */
  keepS: number
  /** a copy older than this is served only after the video is found still on the site (one primary-key read per video
   *  and data centre every checkS: index.tsx videoStillThere); a removed video's page is never served longer than this
   *  after its removal */
  checkS?: number
}
/** Lists change through the day (new uploads, what is live): fresh 5 minutes, served while updating for an hour at most. */
export const PAGE_LIFE: PageLife = { freshS: 300, updatingS: 3600, keepS: 86_400 }
/** One video's page changes only when its stored YouTube data is refreshed (every ~25 days) or its related list or the
 *  Shorts feed after it moves. Fresh 3 days and kept 7 since 2026-11-26 (were 6 hours and a day): crawlers walking 1.25M
 *  pages missed almost always, and every miss rendered the page from D1. A copy older than 6 hours (the old fresh time)
 *  is checked against D1 first, so a removed video's page lives on no longer than it did before. */
export const VIDEO_PAGE_LIFE: PageLife = { freshS: 3 * 86_400, updatingS: 7 * 86_400, keepS: 7 * 86_400, checkS: 6 * 3_600 }
export const pageLife = (path: string): PageLife => (VIDEO_PAGE.test(path) ? VIDEO_PAGE_LIFE : PAGE_LIFE)
/** What the browser is told: its own copy lives a minute (unchanged); s-maxage says how long the edge copy is fresh. */
export const pageCacheControl = (life: PageLife) => `public, max-age=60, s-maxage=${life.freshS}`

// ---------------------------------------------------------------- JSON answers that are the same for everyone

/** GET /api/foryou ?channels= / ?entities=: "key:weight,…" -> up to 16 keys with weights in (0, 100], in the order sent. */
export function parseWeights(s: string | null | undefined, ok: (k: string) => boolean): Map<string, number> {
  const m = new Map<string, number>()
  for (const part of (s ?? '').split(',').slice(0, 16)) {
    const i = part.lastIndexOf(':')
    let k = i > 0 ? part.slice(0, i) : part
    try {
      k = decodeURIComponent(k)
    } catch {
      continue
    }
    const w = i > 0 ? Number(part.slice(i + 1)) : 1
    if (k && ok(k) && Number.isFinite(w) && w > 0) m.set(k, Math.min(w, 100))
  }
  return m
}
const weights = (m: Map<string, number>) => [...m].map(([k, w]) => `${encodeURIComponent(k)}:${w}`).join(',')
const isChannelId = (k: string) => CHANNEL_ID_RE.test(k)
const isSlug = (k: string) => k.length <= 80
export const foryouChannels = (sp: URLSearchParams) => parseWeights(sp.get('channels'), isChannelId)
export const foryouEntities = (sp: URLSearchParams) => parseWeights(sp.get('entities'), isSlug)
/** /api/shorts ?page= (the ranked feed): page 2 by default, at most the feed's window. */
export const shortsPage = (v: string | null | undefined, last: number) => clampInt(v, 2, 1, last)

export type ApiCacheRule = {
  re: RegExp
  /** the route's parameters, normalized; null = this request is not cached (a bad argument: the route answers 400) */
  params(sp: URLSearchParams): [string, string][] | null
  /** fresh at the edge for this long (seconds) */
  sMaxAge: number
}
const html = (sp: URLSearchParams): [string, string][] => (sp.get('format') === 'html' ? [['format', 'html']] : [])
/** Answers that are the same for everyone with the same arguments (and, for ?format=html, the same language): For You,
 *  the Shorts player's pages and one video's data (launch review 2026-11-21, A and D8; the related lists' routes and
 *  the Shorts' JSON form were removed on 2026-12-05). */
export function apiCacheRules(shortsLast: number): ApiCacheRule[] {
  return [
    {
      re: /^\/api\/foryou$/,
      params: (sp) => {
        const ch = weights(foryouChannels(sp))
        const en = weights(foryouEntities(sp))
        return [...(ch ? [['channels', ch] as [string, string]] : []), ...(en ? [['entities', en] as [string, string]] : []), ...html(sp)]
      },
      sMaxAge: 600,
    },
    {
      // the Shorts player's next page: the ranked feed (a 2,000-row window computed again for every page) or one channel's;
      // ready-made items only (format=html; anything else answers 404 and is not kept)
      re: /^\/api\/shorts$/,
      params: (sp) => {
        if (sp.get('format') !== 'html') return null
        const c = sp.get('c') ?? ''
        const before = sp.get('before') ?? ''
        if (c) return CHANNEL_ID_RE.test(c) && (!before || !Number.isNaN(Date.parse(before))) ? [['c', c], ...(before ? [['before', before] as [string, string]] : []), ...html(sp)] : null
        return [['page', String(shortsPage(sp.get('page'), shortsLast))], ...html(sp)]
      },
      sMaxAge: 300,
    },
    // one video's data: the same for everyone, JSON only
    { re: /^\/api\/video\/[A-Za-z0-9_-]{11}$/, params: () => [], sMaxAge: 3600 },
  ]
}
