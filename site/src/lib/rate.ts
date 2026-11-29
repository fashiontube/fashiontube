// Per-visitor limits on the work that reaches D1 uncached, and a site-wide ceiling on new searches. Counted only for
// requests the edge cache could not answer (index.tsx runs this after both edge caches), so a cached page never counts.
//
// Layer 1, the Workers Rate Limiting binding (wrangler.jsonc "ratelimits", binding RATE): free, no added latency, no
// D1 write. It counts per Cloudflare instance and syncs slowly (a local count, as Cloudflare documents it): it stops a
// browser or a script on one kept-alive connection, but a client that opens a new connection per request reaches other
// instances and passes. Its limit is fixed in the config (RATE_UNITS units per 60 s per key); each class weighs a request
// at RATE_UNITS / its limit (`delta`), so the limits themselves are vars that can be raised during the day:
//   RATE_SEARCH_PER_MIN   new searches: /search with a query, /api/search/*                         default 60
//   RATE_HEAVY_PER_MIN    /api/foryou, POST /api/lab, entity pages with parameters                  default 60
//   RATE_PAGES_PER_MIN    everything else that misses the edge cache (a search counts here too)     default 180
//   RATE_BEACON_PER_MIN   POST /api/b, the anonymous viewing statistics (index.tsx counts it in the  default 30
//                         route itself, under its own key prefix; over it the beacon is dropped with the usual 204)
// per visitor (CF-Connecting-IP; IPv6 per /64) per minute; "0" = that class is not limited.
//
// Layer 2, exact (strictGate): for the two classes that cost D1 the most, the same limits are counted again in the
// accounts database (USERS, table auth_limits, a one-minute window per class and visitor), one statement batch per
// request: a heavy request after the binding let it through; a search only when its data is not in KV either (a new
// search: lib/kv-swr.ts `miss`), together with
//   RATE_SEARCH_SITE_PER_MIN  new searches a minute for everyone together (default 90; D1 holds about 1.6 uncached
//                             searches a second); the agent access's uncached search_videos and learning_path count here
//                             too, and an AI question that will run takes 4 (its library searches: ai/guard.ts
//                             questionGate; a cached answer takes none).
// Over a visitor limit: 429 (index.tsx rateLimited). Over the site's: 503 with Retry-After and the site's "busy" answer.
// When USERS is missing or fails, the exact layer lets everything through (logged at most once a minute per isolate).
// A person browsing and searching fast does well under 20 misses a minute, a classroom of 30 behind one address about
// 100; one script at three requests a second is cut within the minute. Not counted: /mcp and /api/v1/* (hosted agents
// reach them from a few shared addresses: their own per-IP and site-wide counters, access/limits.ts), the beacon (only its
// own class above: a beacon is not a page), the session and sign-in routes (their own limits), /admin/*.
import { ipBucket } from '../ai/guard'

/** The binding as the runtime gives it (delta: how many units this request counts; Wrangler 4.157+ locally). */
export type RateBinding = { limit(o: { key: string; delta?: number }): Promise<{ success: boolean }> }
export type RateClass = 'search' | 'heavy' | 'pages' | 'beacon'
export type RateVars = { RATE_SEARCH_PER_MIN?: string; RATE_HEAVY_PER_MIN?: string; RATE_PAGES_PER_MIN?: string; RATE_BEACON_PER_MIN?: string; RATE_SEARCH_SITE_PER_MIN?: string }

/** The binding's limit per 60 s per key, in units (wrangler.jsonc ratelimits[RATE].simple.limit: keep the two equal). */
export const RATE_UNITS = 6000
export const RATE_PERIOD_S = 60
/** beacon: a viewer sends one when a page is hidden or left, after a tracked click, and every third Short (public/beacon.js,
 *  shorts.js): a few a minute, about 10 when swiping through Shorts fast. */
export const DEFAULT_RATES: Record<RateClass, number> = { search: 60, heavy: 60, pages: 180, beacon: 30 }
const VAR: Record<RateClass, keyof RateVars> = { search: 'RATE_SEARCH_PER_MIN', heavy: 'RATE_HEAVY_PER_MIN', pages: 'RATE_PAGES_PER_MIN', beacon: 'RATE_BEACON_PER_MIN' }

/** Requests a minute for this class (0 = not limited). */
export function rateLimitOf(env: RateVars, cls: RateClass): number {
  const raw = env[VAR[cls]]
  const n = raw == null || String(raw).trim() === '' ? DEFAULT_RATES[cls] : Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}
/** Units one request counts so that RATE_UNITS a minute is `perMinute` requests (rounded so the limit is never lower
 *  than asked; at most RATE_UNITS requests a minute). 0 = not limited. */
export const deltaFor = (perMinute: number) => (perMinute > 0 ? Math.max(1, Math.floor(RATE_UNITS / perMinute)) : 0)

const NOT_LIMITED_PATHS = [
  'mcp\\/?$',
  'api\\/v1(?:\\/|$)',
  'api\\/b$',
  'api\\/me(?:\\/|$)',
  'api\\/auth\\/',
  'admin\\/',
]
const NOT_LIMITED = new RegExp(`^\\/(?:${NOT_LIMITED_PATHS.join('|')})`)

/** The classes a request that missed the edge cache counts in, most specific first ([] = not limited). `kept`: the
 *  parameters its route reads (lib/edge-key.ts keptParams), for entity pages. */
export function rateClasses(method: string, path: string, sp: URLSearchParams, kept: [string, string][]): RateClass[] {
  if (method === 'OPTIONS' || NOT_LIMITED.test(path)) return []
  if ((path === '/search' && (sp.get('q') ?? '').trim()) || path.startsWith('/api/search/')) return ['search', 'pages']
  if (path === '/api/foryou' || (path === '/api/lab' && method === 'POST') || (/^\/e\/[^/]+$/.test(path) && kept.length)) return ['heavy', 'pages']
  return ['pages']
}

/** The first class this visitor is over (that request is refused), or null. Counts in each class until one refuses.
 *  Never throws: a binding that fails lets the request through. */
export async function overRate(rate: RateBinding | undefined, env: RateVars, ip: string, classes: RateClass[]): Promise<RateClass | null> {
  if (!rate || !classes.length) return null
  const who = ipBucket(ip || '0.0.0.0')
  for (const cls of classes) {
    const delta = deltaFor(rateLimitOf(env, cls))
    if (!delta) continue
    try {
      const { success } = await rate.limit({ key: `${cls}:${who}`, delta })
      if (!success) return cls
    } catch (err) {
      console.error('rate limit', String(err).slice(0, 160))
      return null
    }
  }
  return null
}

// ---------------------------------------------------------------- layer 2: exact, in the accounts database

/** New searches a minute for everyone together (RATE_SEARCH_SITE_PER_MIN; 0 = no ceiling). */
export const DEFAULT_SEARCH_SITE_PER_MIN = 90
export function siteSearchLimit(env: RateVars): number {
  const raw = env.RATE_SEARCH_SITE_PER_MIN
  const n = raw == null || String(raw).trim() === '' ? DEFAULT_SEARCH_SITE_PER_MIN : Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}
const WINDOW_MS = 60_000
export const SITE_SEARCH_KEY = 'r:site:search'
export const visitorKey = (cls: 'search' | 'heavy', ip: string) => `r:v:${cls}:${ipBucket(ip || '0.0.0.0')}`

export const GATE_SQL = {
  // ?1 key, ?2 window, ?3 expiry: counted always (a visitor over the limit stays over), the new count returned
  visitor:
    'INSERT INTO auth_limits (key, n, win, exp) VALUES (?1, 1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET n = CASE WHEN auth_limits.win = excluded.win THEN auth_limits.n + 1 ELSE 1 END, win = excluded.win, exp = excluded.exp RETURNING n',
  // ?1 key, ?2 window, ?3 expiry, ?4 limit, ?5 units (1 for a search): added only within the limit (a refused search
  // takes nothing of the site's minute)
  site:
    'INSERT INTO auth_limits (key, n, win, exp) VALUES (?1, ?5, ?2, ?3) ON CONFLICT(key) DO UPDATE SET n = CASE WHEN auth_limits.win = excluded.win THEN auth_limits.n + ?5 ELSE ?5 END, win = excluded.win, exp = excluded.exp WHERE auth_limits.win <> excluded.win OR auth_limits.n + ?5 <= ?4 RETURNING n',
  // the same, counted only when the visitor's own count (the statement before it in the batch: ?5 key) is within ?6, so
  // a visitor over their limit cannot use up everyone's minute
  siteIfVisitor:
    'INSERT INTO auth_limits (key, n, win, exp) SELECT ?1, 1, ?2, ?3 WHERE (SELECT n FROM auth_limits WHERE key = ?5 AND win = ?2) <= ?6 ON CONFLICT(key) DO UPDATE SET n = CASE WHEN auth_limits.win = excluded.win THEN auth_limits.n + 1 ELSE 1 END, win = excluded.win, exp = excluded.exp WHERE auth_limits.win <> excluded.win OR auth_limits.n + 1 <= ?4 RETURNING n',
} as const

export type Gate = { ok: true; ms: number } | { ok: false; scope: 'visitor'; cls: 'search' | 'heavy'; ms: number } | { ok: false; scope: 'site'; retryAfterS: number; ms: number }

/** USERS missing or failing is logged at most once a minute per isolate (a plain number: nothing is awaited across
 *  requests). Once per isolate (until 2026-11-26) hid a failure that started after the isolate's first one. */
export const FAIL_LOG_MS = 60_000
let failLoggedAt = -Infinity
function failOpen(reason: string, now = Date.now()) {
  if (now - failLoggedAt < FAIL_LOG_MS) return
  failLoggedAt = now
  console.error('rate gate open', reason.slice(0, 160))
}

/**
 * The exact layer for one request: the visitor's count of `cls` (when `visitor`) and the site's new searches (when
 * `site`), in one batch on the accounts database. `units`: how many of the site's new searches it takes (1, a search; an
 * AI question takes its library searches: ai/guard.ts questionGate), never more than the whole minute; only without a
 * visitor count. Never throws: without the database, or when it fails, it lets the request through.
 */
export async function strictGate(
  db: D1Database | undefined,
  env: RateVars,
  o: { ip: string; cls: 'search' | 'heavy'; visitor: boolean; site: boolean; units?: number },
  now = Date.now(),
): Promise<Gate> {
  const t0 = Date.now()
  const vLimit = o.visitor ? rateLimitOf(env, o.cls) : 0
  const sLimit = o.site ? siteSearchLimit(env) : 0
  if (!vLimit && !sLimit) return { ok: true, ms: 0 }
  if (!db) {
    failOpen('no USERS binding', now)
    return { ok: true, ms: 0 }
  }
  const win = Math.floor(now / WINDOW_MS)
  const exp = (win + 2) * WINDOW_MS
  const vKey = visitorKey(o.cls, o.ip)
  const stmts: D1PreparedStatement[] = []
  if (vLimit) stmts.push(db.prepare(GATE_SQL.visitor).bind(vKey, win, exp))
  const units = Math.min(sLimit, Math.max(1, Math.floor(o.units ?? 1)))
  if (sLimit) stmts.push(vLimit ? db.prepare(GATE_SQL.siteIfVisitor).bind(SITE_SEARCH_KEY, win, exp, sLimit, vKey, vLimit) : db.prepare(GATE_SQL.site).bind(SITE_SEARCH_KEY, win, exp, sLimit, units))
  let res: D1Result<{ n: number }>[]
  try {
    res = await db.batch<{ n: number }>(stmts)
  } catch (err) {
    failOpen(String((err as Error)?.message ?? err), now)
    return { ok: true, ms: Date.now() - t0 }
  }
  const ms = Date.now() - t0
  const n = (i: number) => {
    const v = res[i]?.results?.[0]?.n
    return v == null ? null : Number(v)
  }
  if (vLimit && (n(0) ?? Infinity) > vLimit) return { ok: false, scope: 'visitor', cls: o.cls, ms }
  if (sLimit && n(vLimit ? 1 : 0) == null) return { ok: false, scope: 'site', retryAfterS: Math.max(1, Math.ceil(((win + 1) * WINDOW_MS - now) / 1000)), ms }
  return { ok: true, ms }
}

/** Thrown from a cache's `miss` hook when the site's new searches of the minute are used up (the caller answers 503). */
export class SiteBusy extends Error {
  constructor(readonly retryAfterS: number) {
    super('site search ceiling')
  }
}
