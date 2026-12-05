import { Hono, type Context } from 'hono'
import { getCookie } from 'hono/cookie'
import type { AppEnv } from './env'
import * as q from './lib/db'
import { isolateCache } from './lib/isolate-cache'
import { keyHash, swr, swrPut, type SwrCtx } from './lib/kv-swr'
import { fashionFirst, LIVE_TIERS, liveEligible, liveForReader, pickForReader } from './lib/home-pick'
import { type HomeNames, houseOrder, NAME_CANDIDATES, NAME_SAMPLE, nameCards, type NameRow, type NameSample, NAMES_EVERY_MS, topicOrder } from './lib/home-names'
import { INDEX, INDEX_KINDS, indexHref, indexPage, isIndexKey, kindParam, readIndex } from './lib/name-index'
import { looksAutomated, overLimit, parseBeacon, writeBeacon } from './lib/behavior'
import { LANG_RE, previewText, thumb, thumbHi, thumbSet, THUMB_SIZES, TIERS, VIDEO_ID_RE } from './lib/format'
import { isChinese } from './i18n'
import { langMiddleware } from './middleware/lang'
import { aiRouter } from './ai/router'
import { channelAsks, companionGate, floatGate, gateTag, homeAskGate, homeAsks, nameAsks, pageAskGate, type PageAsk, ringGate, tierAsks, videoQuestions } from './ai/entry'
import { labRouter, guideHref, readyGuides } from './lab/router'
import { accessRouter, readCapped } from './access/router'
import { accessOn } from './access/switch'
import { accountRouter } from './account/router'
import { accountsOpen } from './account/session'
import { httpsOnly } from './lib/https'
import { channelMatches, DEFAULT_SEARCH_VECTOR_DAILY_MAX, keywordWindowIds, searchLongVideos, tierMatches } from './ai/search'
import { queryVectorWithin } from './ai/qvec'
import { readProfile } from './ai/embed-model'
import type { Filters } from './ai/retrieve'
import { aiEnv, numVar } from './ai/types'
import { getIndex, vectorFloor, VectorizeIndex } from './ai/vector'
import { entityAbout, entityAboutKept, entityPage, recentWalk, searchOrder, searchTopics, taggedAmong, tierWalk } from './search/data'
import {
  queryLangs,
  readerPage,
  searchReader,
  ASK_KEYS,
  askable,
  bareName,
  askKind,
  fitsFilters,
  isDefaultMode,
  isQuestion,
  modeKey,
  parseSearchMode,
  semanticHits,
  shortMatches,
  sinceIso,
  withoutFacts,
} from './search/logic'
import { querySeason } from './search/season'
import { channelHref, tileName, VideoCardView } from './views/components'
import { EntityPage, type EntityGuides, entityDescription, pageTypes } from './views/entity'
import { ASSET_VERSION, type Brand, Layout, type LayoutProps } from './views/layout'
import {
  AboutPage,
  bigNumber,
  BrowsePage,
  ChannelPage,
  channelDescription,
  type HomeShelf,
  HomePage,
  INDEX_TITLE,
  INTRO_FALLBACK,
  LivePage,
  LocalPage,
  NameIndexPage,
  type NameIndexView,
  NotFoundPage,
  posterOn,
  PrivacyPage,
  ShelfPage,
  ShortItem,
  ShortsPage,
  type ShortsFeed,
  type ShortsItem,
  TermsPage,
  TierPage,
  WaitPage,
  WatchPage,
} from './views/pages'
import { breadcrumbLd, canonicalUrl, channelCanonical, channelLd, channelShareImage, entityLd, homeLd, nameIndexLd, shortLd, videoCanonical, videoLd, videoPosterImages, videoShareImage } from './lib/seo'
import { CONTACT_EMAIL, REPO_URL } from './lib/contact'
import { trailingSlash } from './lib/paths'
import { apiCacheRules, CHANNEL_MAX_PAGE, shortsPage, entityTypeParam, formatParam, foryouChannels, foryouEntities, keptParams, keptSearch, pageCacheControl, pageLife, pageParam, searchChannel, searchQuery, searchTier } from './lib/edge-key'
import { overRate, RATE_PERIOD_S, rateClasses, strictGate, type Gate, type RateClass } from './lib/rate'
import { checkHealth } from './lib/health'
import { FILE_NAME, INDEX_OBJECT as SITEMAP_INDEX, R2_PREFIX as SITEMAP_PREFIX, serveSitemapObject } from './lib/sitemap'
import { SearchPage } from './views/search'

const app = new Hono<AppEnv>()

// https only (http -> https 308, HSTS on every https answer; not in local development) and the canonical host
// (www.fashiontube.org -> fashiontube.org; custom domains are set in wrangler.jsonc routes): lib/https.ts
app.use('*', httpsOnly)
// /about/ -> /about (301): one address per page (lib/paths.ts)
app.use('*', trailingSlash)
// X-Frame-Options on every answer, also on copies the edge kept from before the CSP said frame-ancestors (D4); a route
// that sets its own (DENY on /account) keeps it
// The same for the headers every answer carries (sweep 2026-11-25; pages set theirs in render(), which these never
// replace): nosniff, the referrer policy, browser features no page of ours uses switched off (the players and Turnstile
// use none of them), and a CSP that lets nothing load or run on an answer that is not a page (JSON, card markup fetched by
// a page, the busy, limit and error pages)
const BASE_HEADERS: [string, string][] = [
  ['X-Frame-Options', 'SAMEORIGIN'],
  ['X-Content-Type-Options', 'nosniff'],
  ['Referrer-Policy', 'strict-origin-when-cross-origin'],
  ['Permissions-Policy', 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), bluetooth=(), midi=(), magnetometer=(), display-capture=()'],
  ['Content-Security-Policy', "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"],
]
app.use('*', async (c, next) => {
  await next()
  const missing = BASE_HEADERS.filter(([k]) => !c.res.headers.has(k))
  if (!missing.length) return
  try {
    for (const [k, val] of missing) c.res.headers.set(k, val)
  } catch {
    // a response whose headers cannot change: a copy that can
    c.res = new Response(c.res.body, c.res)
    for (const [k, val] of missing) c.res.headers.set(k, val)
  }
})
type C = Context<AppEnv>

const PAGE_SIZE = 24
const SEARCH_SHORTS = 12 // the Shorts row on search page 1
/** With a season in the query the Shorts row ranks only this many of the best keyword matches (see the row's read). */
const SEASON_SHORTS_CAP = 300
const CHANNEL_PAGE_SIZE = 60
/** Shorts per player page (server-rendered first page and each /api/shorts page). */
const SHORTS_PAGE = 8
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/

const CSP = [
  "default-src 'self'",
  "img-src 'self' data: https://i.ytimg.com https://yt3.ggpht.com https://yt3.googleusercontent.com",
  "frame-src https://www.youtube.com https://www.youtube-nocookie.com https://challenges.cloudflare.com",
  // static.cloudflareinsights.com: Cloudflare Web Analytics, which Cloudflare puts in every page (page views and load
  // speed measured in real browsers; disclosed on /privacy, privacy.host.rum). It reports to /cdn-cgi/rum on this host
  // ('self'); cloudflareinsights.com is where its manual setup reports.
  "script-src 'self' https://www.youtube.com https://s.ytimg.com https://challenges.cloudflare.com https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self' https://cloudflareinsights.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  // no page of ours is shown inside another site's frame (launch review 2026-11-21, D4: /ask?q= sends its question on
  // load, so a hidden frame elsewhere could spend a visitor's free answers); /account says 'none'
  "frame-ancestors 'self'",
].join('; ')
/** /ask shows web source cards: their lead images (the page's og:image) and site icons come from any https host.
 *  Images only (scripts, frames and connections stay as above); every one is loaded with referrerpolicy=no-referrer. */
const CSP_ASK = CSP.replace(/img-src [^;]+/, "img-src 'self' data: https:")
/** Pages that mount the AI answer (its web source cards): /ask and /search. */
const AI_PAGES = new Set(['ask', 'search'])

app.use('*', langMiddleware)

// ------------------------------------------------------------------ edge HTML cache
// Every page is the same for everyone with the same language (later/history/ForYou are client-side), so SSR HTML
// is cached at the edge with the Workers Cache API, keyed by URL + resolved language + rail cookie.
// Never cached: /api/* and the AI routes (/ask), local-state pages, non-GET, ?lang= (sets a cookie), non-200.
// How long a copy is fresh, served while updating and kept: lib/edge-key.ts pageLife (pages 5 minutes, an hour, a day;
// one video's page, /v/<id> and /shorts/<id>, 3 days, 7 days, 7 days since 11-26). The browser's own copy lives a minute.
// A copy past its fresh time but younger than its "serve while updating" time is
// served at once and the page is rendered again behind the response (X-Cache: UPDATING): the visitor never waits for
// D1, and the next one gets the new copy. One render per page per colo per 30 s at most (a marker in the same
// cache), so a busy stale page costs D1 less than before, when every request that found it stale rendered it again.
// Older than that, the page is rendered while the visitor waits; if that fails (D1 refuses work when it is
// overloaded: every query errors for some seconds), the kept copy is served instead of an error page (STALE).
// A video page's copy older than 6 hours is served only once the video is found still on the site (videoStillThere).
const REFRESH_SPACING_S = 30
/** Requests this Worker made to itself to render a page again behind a response: they skip the kept copy. Marked
 *  here, not by a header, so nobody outside can ask for it. */
const refreshing = new WeakSet<Request>()
const STORED_AT = 'X-Stored-At'
/** A video page's copy older than its check time (lib/edge-key.ts VIDEO_PAGE_LIFE.checkS): is the video still on the
 *  site? Before 11-26 a removed video's page was served until its copy ended (fresh 6 hours, then served while the
 *  re-render, a 404, stored nothing: up to a day); with copies kept 7 days that check is needed. One primary-key read
 *  (`SELECT 1 FROM videos WHERE video_id = ?`, 1 row) per video and data centre every checkS: a marker in the same
 *  cache says it was found (all languages share it). D1 refusing the read serves the copy, as a failed render does. */
async function videoStillThere(c: C, edge: Cache, origin: string, id: string, checkS: number): Promise<boolean> {
  const mark = new Request(`${origin}/__alive/v1/${id}`, { method: 'GET' })
  if (await edge.match(mark).catch(() => undefined)) return true
  let row: unknown
  try {
    row = await c.env.DB.prepare('SELECT 1 AS x FROM videos WHERE video_id = ?1').bind(id).first()
  } catch {
    return true
  }
  if (!row) return false
  c.executionCtx.waitUntil(edge.put(mark, new Response('1', { headers: { 'Cache-Control': `public, s-maxage=${checkS}` } })).catch(() => undefined))
  return true
}
// /account is the same for everyone too: the session is read only by /api/* (account/router.tsx), whose answers are
// private, no-store and never pass through here, so the key needs no cookie and never carries one.
const CACHEABLE_PATHS = [
  '$',
  't\\/[A-Za-z]$',
  's\\/[a-z_]+$',
  'browse$',
  'live$',
  'c\\/[^/]+$',
  'e\\/[^/]+$',
  'names\\/[a-z]+$',
  'search$',
  'guides$',
  'v\\/[A-Za-z0-9_-]{11}$',
  'shorts$',
  'shorts\\/[A-Za-z0-9_-]{11}$',
  'account$',
]
const CACHEABLE = new RegExp(`^\\/(?:${CACHEABLE_PATHS.join('|')})`)
app.use('*', async (c, next) => {
  const url = new URL(c.req.url)
  // HEAD is answered like GET (Hono runs the GET route and drops the body), from the same copy
  const cacheable = (c.req.method === 'GET' || c.req.method === 'HEAD') && CACHEABLE.test(url.pathname) && !url.searchParams.has('lang') && typeof caches !== 'undefined'
  if (!cacheable) return next()
  // only the parameters the page's route reads, normalized (lib/edge-key.ts): ?fbclid=, ?utm_*, ?ref= or ?x=1 find the
  // same copy as the plain address. A page without parameters keeps the key it had.
  const keyUrl = new URL(url.origin + url.pathname + keptSearch(url.pathname, url.searchParams))
  keyUrl.searchParams.set('__lang', c.get('lang'))
  keyUrl.searchParams.set('__rail', getCookie(c, 'rail') === 'mini' ? 'mini' : 'full')
  keyUrl.searchParams.set('__v', ASSET_VERSION)
  // the switches that change what a page shows (the account button): a copy made under other switches is never served.
  // Nothing is added while all are off, so the keys of the pages stay as they were.
  let sw = accountsOpen(c.env) ? 'a' : ''
  if (sw) keyUrl.searchParams.set('__sw', sw)
  // PLAYER_POSTER off: the watch pages' old markup (YouTube's player at once) under keys of their own (on = keys as before)
  if (!posterOn(c.env) && url.pathname.startsWith('/v/')) keyUrl.searchParams.set('__pp', '0')
  // AI_COMPANION / AI_FLOAT / AI_FLOAT_RING not all on (ai/entry.ts): every page under keys of their own, so a page made
  // under "preview" is never served once the switch is "1" (all on = keys as before)
  const ai = gateTag(c.env)
  if (ai) keyUrl.searchParams.set('__ai', ai)
  // AGENT_ACCESS off (access/switch.ts): every page under keys of their own (the AI-limit card's row, among others,
  // offers the access only while it is on), so turning it back on never serves a copy made while it was off (on = keys
  // as before)
  if (!accessOn(c.env)) keyUrl.searchParams.set('__ag', '0')
  const key = new Request(keyUrl.toString(), { method: 'GET' })
  const edge = caches.default
  const life = pageLife(url.pathname)
  const force = refreshing.has(c.req.raw)
  let hit = await edge.match(key).catch(() => undefined)
  /** The kept copy as a response: what the browser may do with it is ours to say, not the stored copy's long life. */
  const serve = (copy: Response, state: 'HIT' | 'UPDATING' | 'STALE') => {
    const res = new Response(copy.body, copy)
    res.headers.set('Cache-Control', state === 'HIT' ? pageCacheControl(life) : 'public, max-age=30')
    res.headers.delete(STORED_AT)
    res.headers.set('X-Cache', state) // langMiddleware adds Vary: Cookie, Accept-Language for browsers
    return res
  }
  if (hit && !force) {
    // a copy without the time (stored before 2026-11-17) expires by itself at its fresh time: it is fresh
    const at = Number(hit.headers.get(STORED_AT))
    const age = at ? Date.now() - at : 0
    // a video's copy past its check time, of a video no longer on the site: dropped here (this data centre), and the
    // request renders the page (404) like any miss
    if (at && life.checkS && age >= life.checkS * 1000 && !(await videoStillThere(c, edge, url.origin, url.pathname.slice(url.pathname.lastIndexOf('/') + 1), life.checkS))) {
      c.executionCtx.waitUntil(edge.delete(key).catch(() => false))
      hit = undefined
    }
  }
  if (hit && !force) {
    const at = Number(hit.headers.get(STORED_AT))
    const age = at ? Date.now() - at : 0
    if (!at || age < life.freshS * 1000) return serve(hit, 'HIT')
    if (age < life.updatingS * 1000) {
      const lockUrl = new URL(keyUrl)
      lockUrl.searchParams.set('__refresh', '1')
      const lock = new Request(lockUrl.toString(), { method: 'GET' })
      const raw = c.req.raw
      const { env, executionCtx } = c
      executionCtx.waitUntil(
        (async () => {
          if (await edge.match(lock)) return
          await edge.put(lock, new Response('1', { headers: { 'Cache-Control': `public, s-maxage=${REFRESH_SPACING_S}` } }))
          const again = new Request(raw.url, { method: 'GET', headers: raw.headers })
          refreshing.add(again)
          await app.fetch(again, env, executionCtx)
        })().catch((err) => console.error('cache refresh', String(err).slice(0, 200))),
      )
      return serve(hit, 'UPDATING')
    }
  }
  // start the meta read now: render() awaits the same read (same request) instead of a second round trip after the
  // page queries. Only on a miss: a hit ends the request at once.
  void q.meta(c.env.DB, c.req.raw)
  await next()
  // the page is gone (a removed video, channel or name): the re-render behind a response drops the kept copy, which
  // was served while updating and would otherwise be served until its keep time ends
  if (force && c.res.status === 404) c.executionCtx.waitUntil(edge.delete(key).catch(() => false))
  // the page could not be rendered (5xx) or this visitor is over a per-visitor limit (429): the kept copy, if any, costs
  // nothing and beats an error page
  if ((c.res.status >= 500 || c.res.status === 429) && hit) {
    c.res = undefined as never // replace, not merge (Hono copies the old response's headers into a new one)
    c.res = serve(hit, 'STALE')
    return
  }
  // a handler that says no-store (e.g. /search after its vector branch timed out) is not edge-cached
  if (c.res.status !== 200 || c.res.headers.has('Set-Cookie') || /no-store/i.test(c.res.headers.get('Cache-Control') ?? '')) return
  c.res.headers.set('Cache-Control', pageCacheControl(life))
  c.res.headers.set('X-Cache', 'MISS')
  const stored = c.res.clone()
  const copy = new Response(stored.body, stored)
  copy.headers.delete('Vary') // the key already carries the language; Vary: Cookie would only fragment the cache
  copy.headers.set('Cache-Control', `public, s-maxage=${life.keepS}`)
  copy.headers.set(STORED_AT, String(Date.now()))
  c.executionCtx.waitUntil(edge.put(key, copy).catch((err) => console.error('cache put', String(err))))
})

// ------------------------------------------------------------------ edge cache for JSON answers
// Answers that are the same for everyone with the same arguments (lib/edge-key.ts apiCacheRules: /api/foryou,
// /api/shorts, /api/video/:id), kept at the edge for a short time, keyed by the route's normalized arguments (+ language and ASSET_VERSION when the body is
// card markup, ?format=html). Only 200s without a cookie or no-store are kept; the browser's own Cache-Control is the
// route's. X-Cache: HIT | MISS.
const API_CACHE = apiCacheRules(Math.ceil(q.SHORTS.window / SHORTS_PAGE))
/** On a kept copy: the Cache-Control the browser gets (the copy's own Cache-Control is the edge's). */
const BROWSER_CC = 'X-Browser-Cache-Control'
app.use('/api/*', async (c, next) => {
  if ((c.req.method !== 'GET' && c.req.method !== 'HEAD') || typeof caches === 'undefined') return next()
  const url = new URL(c.req.url)
  const rule = API_CACHE.find((r) => r.re.test(url.pathname))
  const kept = rule?.params(url.searchParams)
  if (!rule || !kept) return next()
  const keyUrl = new URL(url.origin + url.pathname)
  for (const [k, val] of kept) keyUrl.searchParams.set(k, val)
  if (url.searchParams.get('format') === 'html') keyUrl.searchParams.set('__lang', c.get('lang'))
  keyUrl.searchParams.set('__v', ASSET_VERSION)
  const key = new Request(keyUrl.toString(), { method: 'GET' })
  const edge = caches.default
  const hit = await edge.match(key).catch(() => undefined)
  if (hit) {
    const res = new Response(hit.body, hit)
    res.headers.set('Cache-Control', hit.headers.get(BROWSER_CC) ?? 'public, max-age=60')
    res.headers.delete(BROWSER_CC)
    res.headers.set('X-Cache', 'HIT')
    return res
  }
  await next()
  if (c.res.status !== 200 || c.res.headers.has('Set-Cookie') || /no-store|private/i.test(c.res.headers.get('Cache-Control') ?? '')) return
  c.res.headers.set('X-Cache', 'MISS')
  const stored = c.res.clone()
  const copy = new Response(stored.body, stored)
  copy.headers.delete('Vary') // the key carries the language where the body has any
  copy.headers.set(BROWSER_CC, c.res.headers.get('Cache-Control') ?? 'public, max-age=60')
  copy.headers.set('Cache-Control', `public, s-maxage=${rule.sMaxAge}`)
  c.executionCtx.waitUntil(edge.put(key, copy).catch((err) => console.error('cache put', String(err))))
})

// ------------------------------------------------------------------ per-visitor limits (lib/rate.ts)
// Only what both edge caches above could not answer reaches this: a cached page or answer never counts. The edge cache's
// own re-render behind a response (refreshing) is not a visitor's request and is not counted.
app.use('*', async (c, next) => {
  if (refreshing.has(c.req.raw)) return next()
  const url = new URL(c.req.url)
  const classes = rateClasses(c.req.method, url.pathname, url.searchParams, keptParams(url.pathname, url.searchParams))
  const ip = c.req.header('cf-connecting-ip') ?? ''
  const over = await overRate(c.env.RATE, c.env, ip, classes)
  if (over) return rateLimited(c, over)
  // a heavy request the binding let through is counted again, exactly (lib/rate.ts strictGate: the binding counts per
  // instance, so a client opening a new connection per request passes it). Searches are counted where their data is not
  // in KV either (the /search route and /api/search/semantic).
  if (classes.includes('heavy')) {
    const g = await strictGate(usersOf(c), c.env, { ip, cls: 'heavy', visitor: true, site: false })
    if (g.ms) c.header('Server-Timing', `gate;dur=${g.ms}`)
    if (!g.ok) return gateRefused(c, g)
  }
  return next()
})

const usersOf = (c: C) => (c.env as { USERS?: D1Database }).USERS

/** The exact layer refused: over the visitor's own limit (429), or the site's new searches of the minute used up (503). */
function gateRefused(c: C, g: Exclude<Gate, { ok: true }>) {
  return g.scope === 'site' ? busyAnswer(c, g.retryAfterS) : rateLimited(c, g.cls)
}

/** A browser opening a page: a navigation (Sec-Fetch-Dest: document), or, without that header (older browsers,
 *  crawlers), a GET that accepts HTML. Not the API, not a script's fetch, not a form post. */
function opensPage(c: C): boolean {
  if ((c.req.method !== 'GET' && c.req.method !== 'HEAD') || c.req.path.startsWith('/api/') || !c.get('t')) return false
  const dest = c.req.header('sec-fetch-dest')
  return dest ? dest === 'document' : /text\/html/i.test(c.req.header('accept') ?? '')
}

/** The busy page (503) and the limit page (429) in the site's layout and the visitor's language (views/pages.tsx
 *  WaitPage). They are answered because D1 or a counter just said no, so they read neither D1 nor KV: no meta read
 *  (no fixture line), the logo check is the isolate's own (static assets). The caller sets Retry-After and no-store. */
async function waitPage(c: C, kind: 'busy' | 'limit', status: 429 | 503) {
  const t = c.get('t')
  const url = new URL(c.req.url)
  const props = {
    page: kind,
    title: t(`wait.${kind}.title`),
    description: t(`wait.${kind}.body`),
    head: <meta name="robots" content="noindex" />,
    children: <WaitPage t={t} kind={kind} again={url.pathname + url.search} />,
  }
  return layoutPage(c, props, status, await brand(c), false)
}

/** "Busy, try again": D1 refused the work, or the site's new searches of the minute are used up. Never stored. A page
 *  opened in a browser gets the busy page; the API its JSON; anything else (a script's fetch) the short line as before. */
function busyAnswer(c: C, retryAfterS = 10): Response | Promise<Response> {
  c.header('Retry-After', String(retryAfterS))
  c.header('Cache-Control', 'no-store')
  if (c.req.path.startsWith('/api/')) return c.json({ error: 'busy' }, 503)
  if (opensPage(c)) return waitPage(c, 'busy', 503)
  return c.html('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FashionTube</title><p>FashionTube is busy right now. Please try again in a few seconds.</p>', 503)
}

/** 429 for a visitor over a per-visitor limit: Retry-After, never stored. A page opened in a browser gets the limit
 *  page; the API and other methods JSON; anything else (a script's fetch) a short page in the visitor's language (the
 *  sign-in form's "Too many tries. Try again in 1 minute."). */
function rateLimited(c: C, cls: RateClass): Response | Promise<Response> {
  const path = new URL(c.req.url).pathname
  console.log(JSON.stringify({ evt: 'rate', cls, path: path.slice(0, 40) }))
  c.header('Retry-After', String(RATE_PERIOD_S))
  c.header('Cache-Control', 'no-store')
  const lang = c.get('lang')
  let rel = 'in 1 minute'
  try {
    rel = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' }).format(1, 'minute')
  } catch {
    /* an engine without this language: English */
  }
  const message = c.get('t')('account.err.too_many', { rel })
  if (path.startsWith('/api/') || (c.req.method !== 'GET' && c.req.method !== 'HEAD')) return c.json({ error: 'rate_limited', scope: cls, retry_after_s: RATE_PERIOD_S, message }, 429)
  if (opensPage(c)) return waitPage(c, 'limit', 429)
  const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`)
  return c.html(
    `<!doctype html><html lang="${esc(lang)}" dir="${c.get('dir')}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>FashionTube</title><p>${esc(message)}</p></html>`,
    429,
  )
}

/** public/brand/logo.svg (+ logo-dark.svg) present? Checked once per isolate: static assets are fixed per deploy. */
const brandCheck = isolateCache<Brand>(Infinity)
function brand(c: C): Promise<Brand> {
  const has = (path: string) =>
    c.env.ASSETS.fetch(new URL(path, c.req.url))
      .then((r) => r.ok && (r.headers.get('content-type') ?? '').includes('svg'))
      .catch(() => false)
  return brandCheck.get(c.req.raw, () => Promise.all([has('/brand/logo.svg'), has('/brand/logo-dark.svg')]).then(([logo, logoDark]) => ({ logo, logoDark })))
}

/** The whole <title> of a list past its first page or in another view ("Runway · Channels · Page 2 · FashionTube"),
 *  so each address has its own; undefined on the first page of the default view (Layout's "<title> · FashionTube").
 *  The app bar and og:title keep the plain title. */
function listDocTitle(c: C, title: string, page: number, view?: string): string | undefined {
  if (page <= 1 && !view) return undefined
  const n = page > 1 ? c.get('t')('pager.page_n', { n: page.toLocaleString(c.get('lang')) }) : ''
  return [title, view, n, 'FashionTube'].filter(Boolean).join(' · ')
}

/** A page's own meta description where its route does not give one (pages rendered by other routers, and pages whose
 *  description is one fixed line: the legal pages, the Shorts feed, the search page without a query). */
const DEFAULT_DESCRIPTION: Record<string, string> = {
  privacy: 'desc.privacy',
  terms: 'desc.terms',
  shorts: 'desc.shorts',
  search: 'search.prompt',
}

/** The page's own questions in its flow (ai/entry.ts, AI_PAGE_ASK / AI_HOME_ASK; views/components.tsx PageAskRow): the
 *  switch's gate and the questions the round Ask button's sheet has, or nothing while the switch is off. Built from what
 *  the page already has: no model call, no read. */
const askRow = (g: 'on' | 'preview' | 'off', qs: PageAsk[]) => (g === 'off' || !qs.length ? undefined : { gate: g, qs })

async function render(c: C, props: Omit<LayoutProps, 'lang' | 'dir' | 't'>, status: 200 | 404 | 500 = 200) {
  const [m, b] = await Promise.all([q.meta(c.env.DB, c.req.raw), brand(c)])
  return layoutPage(c, props, status, b, m.fixture === '1')
}

/** A page in the site's layout from what the request already has: `render` without its meta read. */
async function layoutPage(c: C, props: Omit<LayoutProps, 'lang' | 'dir' | 't'>, status: 200 | 404 | 429 | 500 | 503, b: Brand, fixture: boolean) {
  const railCollapsed = getCookie(c, 'rail') === 'mini'
  const url = new URL(c.req.url)
  const own = DEFAULT_DESCRIPTION[props.page]
  const description = props.description ?? (own ? previewText(c.get('t')(own), 170) : undefined)
  const el = (
    <Layout
      lang={c.get('lang')}
      dir={c.get('dir')}
      t={c.get('t')}
      accounts={accountsOpen(c.env)}
      askFloat={floatGate(c.env)}
      askRing={ringGate(c.env)}
      agents={accessOn(c.env)}
      fixture={fixture}
      brand={b}
      railCollapsed={railCollapsed}
      // a cached page's own address as its copy is kept: only the parameters its route reads (lib/edge-key.ts), so a copy
      // first made for ?fbclid=… carries none of it in its language links
      here={url.pathname + (CACHEABLE.test(url.pathname) ? keptSearch(url.pathname, url.searchParams) : url.search)}
      origin={url.origin}
      {...props}
      description={description}
      // an error page has no canonical address
      canonical={status === 200 ? props.canonical : false}
    />
  )
  let csp = AI_PAGES.has(props.page) ? CSP_ASK : CSP
  c.header('Content-Security-Policy', csp)
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  // a page another site opened (window.open, a link with an opener) gets a window of its own: the opener cannot reach it.
  // Pages of ours open no window they need to talk to (every link to another site is a plain navigation or a new tab).
  c.header('Cross-Origin-Opener-Policy', 'same-origin-allow-popups')
  return c.html('<!doctype html>' + (await el.toString()), status)
}

const v = (c: C) => ({ lang: c.get('lang'), t: c.get('t') })
const notFound = (c: C) => render(c, { page: 'notfound', title: c.get('t')('notfound.title'), children: <NotFoundPage {...v(c)} /> }, 404)

// ------------------------------------------------------------------ pages

/** Cards per home shelf: 6 on desktop (2 rows of 3); CSS shows the first 4 on phones. */
const SHELF_SIZE = 6
/** Cards in the home Shorts row (one horizontal row; it scrolls). */
const SHORTS_ROW = 12
/** Cards in the home page's last shelf, the newest uploads of featured channels. */
const LATEST_SIZE = 12
/** Channel page: Shorts in the row on the Videos tab, and per page on the Shorts tab. */
const CHANNEL_SHORTS_ROW = 12
const CHANNEL_SHORTS_PAGE = 36
/** The home page's "Start here" guides: fixed questions (i18n keys) whose results are cached at /guides/play. */
const START_GUIDES = ['lab.ex.path', 'lab.ex.board', 'lab.ex.syllabus', 'lab.ex.path2', 'lab.ex.board2', 'lab.ex.syllabus2']
/** Pick up to n cards not already used by an earlier shelf (a K video can qualify for Runway and Houses). */
function takeUnseen(list: q.VideoCard[], seen: Set<string>, n: number) {
  const out: q.VideoCard[] = []
  for (const x of list) {
    if (out.length >= n) break
    if (seen.has(x.video_id)) continue
    seen.add(x.video_id)
    out.push(x)
  }
  return out
}

// The home page's data is the same for every visitor and language, and its shelf queries read about 80,000 rows. The
// cron computes it every 5 minutes into KV (refreshHome, called from ai/worker.ts); requests read it from there
// (lib/kv-swr.ts) and compute it themselves only when nothing is stored or the cron has been silent for 10 minutes.
// Each list holds more candidates than its shelf shows: the route chooses each reader's cards by language from the one
// stored value (lib/home-pick.ts), so there is still one computation for all 11 languages.
const HOME_KEY = 'home:v1'
const HOME_FRESH_S = 600
const HOME_KEEP_S = 86400
type HomeData = {
  /** live, upcoming, the six curated sections, Shorts, latest: the first candidates of each list, exactly as many as
   *  before the lists grew (the second value in homeLists). Code from before reads only these, so it renders a value
   *  stored now as it did, and a deploy or a rollback needs no new key. */
  rows: q.VideoCard[][]
  /** The rest of each list's candidates, cards with channel_language. Missing in values stored before 2026-11-21:
   *  every card then counts as readable and the page is the one it was. */
  tail?: q.VideoCard[][]
  covers: Record<string, string>
  tierCounts: Record<string, number>
  /** The name pills as before 2026-11-29: what code from before draws, and this code when `names` is missing. */
  houses: q.Entity[]
  designers: q.Entity[]
  topics: q.Entity[]
  /** The name shelves (lib/home-names.ts): picture tiles. Missing in values stored before 2026-11-29. */
  names?: HomeNames
}
/** The home page's lists in stored order: the statement (candidates fetched) and how many of them go in `rows`. */
function homeLists(db: D1Database, now: number): [D1PreparedStatement, number][] {
  return [
    // home: only streams that started within 24 h (24/7 loops stay on /live), of fashion institutions only (LIVE_TIERS:
    // streams are not labeled before they air, so the channel decides; filtered here so others cannot crowd them out)
    [q.liveNowStmt(db, 24, now, 24 * 3_600_000, q.HOME_EXTRA, LIVE_TIERS), SHELF_SIZE],
    [q.upcomingStmt(db, 24, now, q.HOME_EXTRA, LIVE_TIERS), SHELF_SIZE],
    ...q.HOME_SECTIONS.map((s): [D1PreparedStatement, number] => [q.homeSectionStmt(db, s, 48, now, q.HOME_EXTRA), SHELF_SIZE * 2]),
    [q.shortsRankedStmt(db, 48, 0, now, q.HOME_EXTRA), SHORTS_ROW],
    [q.latestFeaturedDiverseStmt(db, 72, 1, q.HOME_EXTRA), 36],
  ]
}
/** The home page's name shelves (lib/home-names.ts): two D1 round trips. The candidates (one indexed read per type, in
 *  count order: 176 rows), then one sample per name in one batch (db.nameSampleStmt: houses 80 × ≤ 400 rows, the
 *  others 96 × ≤ 120): at most about 44,000 rows, every NAMES_EVERY_MS (refreshHome keeps the names in between). */
async function loadNames(db: D1Database): Promise<HomeNames> {
  const types = Object.keys(NAME_CANDIDATES) as (keyof typeof NAME_CANDIDATES)[]
  const lists = (await db.batch<NameRow>(types.map((t) => q.topEntitiesStmt(db, t, NAME_CANDIDATES[t])))).map((r) => r.results ?? [])
  const by = Object.fromEntries(types.map((t, i) => [t, lists[i]])) as Record<keyof typeof NAME_CANDIDATES, NameRow[]>
  const all = lists.flat()
  const res = await db.batch<NameSample>(all.map((e) => q.nameSampleStmt(db, e.slug, e.type === 'house' ? NAME_SAMPLE.house : NAME_SAMPLE.other)))
  const samples = new Map(all.map((e, i) => [e.slug, res[i]?.results ?? []]))
  // no video is the cover of two tiles: houses choose first, then designers, then the rest
  const used = new Set<string>()
  const now = Date.now()
  return {
    at: now,
    houses: nameCards(houseOrder(by.house, samples), samples, used, now),
    designers: nameCards(by.designer, samples, used, now),
    topics: nameCards(topicOrder(by.season, by.style, by.era), samples, used, now),
  }
}
/** `prevNames`: the names of the value stored before; kept while younger than NAMES_EVERY_MS, and when computing them
 *  fails (the rest of the page is still stored). */
async function loadHome(db: D1Database, scope: object, prevNames?: HomeNames): Promise<HomeData> {
  const now = Date.now()
  // one D1 round trip for every shelf: live, upcoming, the six curated sections, Shorts, latest
  const lists = homeLists(db, now)
  const keep = prevNames && typeof prevNames.at === 'number' && now - prevNames.at < NAMES_EVERY_MS
  const [cards, covers, tierCounts, houses, designers, topics, names] = await Promise.all([
    q.batchCards(db, lists.map(([stmt]) => stmt)),
    q.tierCovers(db, TIERS),
    q.tierCounts(db, scope),
    q.topEntities(db, 'house', 30),
    q.topEntities(db, 'designer', 30),
    q.topEntitiesOfTypes(db, ['season', 'style', 'era', 'item', 'material', 'technique'], 30),
    keep ? prevNames : loadNames(db).catch((err) => (console.error('home names', String(err).slice(0, 160)), prevNames)),
  ])
  const rows = cards.map((list, i) => list.slice(0, lists[i][1]))
  const tail = cards.map((list, i) => list.slice(lists[i][1]))
  return { rows, tail, covers, tierCounts, houses, designers, topics, ...(names ? { names } : {}) }
}
/** The names of the value stored now (one KV read before a refresh): they are recomputed every NAMES_EVERY_MS, not on
 *  every refresh of the page's data. */
const storedNames = async (kv: KVNamespace) => ((await kv.get(HOME_KEY, 'json').catch(() => null)) as { v?: Partial<HomeData> } | null)?.v?.names
/** The cron's part: compute the home page's data and the ranked Shorts feed, and store them. */
export async function refreshHome(env: { DB: D1Database; RL: KVNamespace }): Promise<void> {
  await Promise.all([
    (async () => swrPut(env.RL, HOME_KEY, await loadHome(env.DB, {}, await storedNames(env.RL)), HOME_KEEP_S))(),
    (async () => swrPut(env.RL, SHORTS_KEY, await loadShortsIds(env.DB), SHORTS_KEEP_S))(),
  ])
}
const swrCtx = (c: C): SwrCtx => ({ kv: c.env.RL, waitUntil: (p) => c.executionCtx.waitUntil(p) })

// The ranked Shorts feed (/shorts, /shorts/:id, /api/shorts pages) is the same for everyone: its order (≤ SHORTS.window
// ids, db.shortsRankedIdsStmt) is kept in KV and refreshed by the cron every 5 minutes, like the home page's data; a page
// is a slice of it, its cards read by primary key. Before 11-25 every render ranked the whole window again (~22,700 rows
// each): 55% of all D1 rows read on 11-25, from crawlers walking /shorts/:id. Watches and reselling come after every
// other Short (lib/home-pick.ts fashionFirst), as on the home page: they do not open the feed.
const SHORTS_KEY = 'shorts:ranked:v1'
const SHORTS_FRESH_S = 600
const SHORTS_KEEP_S = 86400
async function loadShortsIds(db: D1Database): Promise<string[]> {
  const rows = (await q.shortsRankedIdsStmt(db).all<{ video_id: string; channel_category: string | null; cats: string | null }>()).results ?? []
  return fashionFirst(rows).map((r) => r.video_id)
}
/** `limit` cards of the ranked feed from `offset`, and how many ids the feed has there (`n`: a page whose Short was
 *  removed since the order was stored still counts as full, so the player does not take it for the end). */
async function rankedShorts(c: C, limit: number, offset: number): Promise<{ cards: q.ShortCard[]; n: number }> {
  const ids = await swr(swrCtx(c), SHORTS_KEY, { freshS: SHORTS_FRESH_S, keepS: SHORTS_KEEP_S, spacing: { name: 'shorts', everyS: 60 } }, () => loadShortsIds(c.env.DB))
  const page = (Array.isArray(ids) ? ids : []).slice(offset, offset + limit)
  return { cards: await q.shortCardsByIds(c.env.DB, page), n: page.length }
}

app.get('/', async (c) => {
  const t = c.get('t')
  const lang = c.get('lang')
  const [{ rows, tail, covers, tierCounts, houses, designers, topics, names }, guides] = await Promise.all([
    // a stale value (the cron failed, e.g. D1 overloaded) is refreshed by a request at most once a minute site-wide: before,
    // every edge miss ran loadHome (~80k rows) again and kept D1 down
    swr(swrCtx(c), HOME_KEY, { freshS: HOME_FRESH_S, keepS: HOME_KEEP_S, spacing: { name: 'home', everyS: 60 } }, async () => loadHome(c.env.DB, c.req.raw, await storedNames(c.env.RL))),
    // "Start here": ready guides whose results are cached (KV reads only; a guide that is not cached is left out)
    readyGuides(c, START_GUIDES.map((k) => t(k))).catch(() => []),
  ])
  const [live, upcoming, ...rest] = rows.map((list, i) => (tail?.[i]?.length ? list.concat(tail[i]) : list))
  const latestRows = rest.pop() ?? []
  const shorts = rest.pop() ?? []
  const seen = new Set<string>()
  /** Up to n cards for this reader from candidates no earlier shelf showed: readable ones first, the others only to
   *  fill (never with `fill` false), and in each group watches and reselling after the rest; lib/home-pick.ts. */
  const pick = (list: q.VideoCard[], n: number, fill = true) => takeUnseen(pickForReader(fashionFirst(list.filter((x) => !seen.has(x.video_id))), lang, n, fill), seen, n)
  const shelves: HomeShelf[] = []
  // Live: streams of fashion institutions (lib/home-pick.ts LIVE_TIERS; also for a value stored before the statements
  // filtered them), readable ones only; when none is, the shelf is left out for this reader (as when nothing is live)
  const streams = pick([...live, ...upcoming].filter(liveEligible), SHELF_SIZE, false)
  if (streams.length) shelves.push({ key: 'live', href: '/live', videos: streams, lede: true })
  q.HOME_SECTIONS.forEach((s, i) => shelves.push({ key: s.key, href: `/s/${s.key}`, videos: pick(rest[i] ?? [], SHELF_SIZE), lede: s.key === 'runway' }))
  const shortsRow = pickForReader(fashionFirst(shorts), lang, SHORTS_ROW, true)
  const latest = pick(latestRows, LATEST_SIZE)
  const nChannels = Object.values(tierCounts).reduce((a, b) => a + b, 0)
  // title and description of its own (search results show them); the counts from the same meta row as /about
  const m = await q.meta(c.env.DB, c.req.raw)
  const description = t('site.home_description', {
    videos: bigNumber(Number(m.videos_total ?? m.videos ?? 0) || INTRO_FALLBACK.videos, lang),
    channels: (nChannels || Number(m.channels ?? 0) || INTRO_FALLBACK.channels).toLocaleString(lang),
  })
  const origin = new URL(c.req.url).origin
  const homeQs = homeAsks(t, (names?.houses ?? []).map((h) => h.name))
  return render(c, {
    page: 'home',
    docTitle: t('site.home_title'),
    description,
    jsonLd: homeLd(origin, description, CONTACT_EMAIL || undefined),
    // the Ask button's questions (ai/entry.ts): the season of the moment, the week, a house the home page shows; the same
    // three under the line about the site (AI_HOME_ASK)
    ask: { kind: 'home', qs: homeQs },
    children: <HomePage {...v(c)} shelves={shelves} shorts={shortsRow} latest={latest} covers={covers} tierCounts={tierCounts} houses={houses} designers={designers} topics={topics} names={names} nChannels={nChannels} guides={guides} pageAsk={askRow(homeAskGate(c.env), homeQs)} />,
  })
})

// The home shelves' "More": every video on one shelf, newest first.
app.get('/s/:shelf', async (c) => {
  const shelf = c.req.param('shelf')
  if (!q.SHELF_KEYS.includes(shelf)) return notFound(c)
  const page = pageParam(c.req.query('page'))
  const videos = await q.shelfVideos(c.env.DB, shelf, PAGE_SIZE, (page - 1) * PAGE_SIZE)
  const t = c.get('t')
  const lede = t(`home.sec.${shelf}_lede`)
  return render(c, { page: 'shelf', nav: shelf === 'runway' ? 'runway' : 'home', title: t(`home.sec.${shelf}`), docTitle: listDocTitle(c, t(`home.sec.${shelf}`), page), description: lede.startsWith('home.') ? undefined : lede, children: <ShelfPage {...v(c)} shelf={shelf} videos={videos} page={page} limit={PAGE_SIZE} /> })
})

// The home name shelves' "More" (lib/name-index.ts): every house, designer, season … worth a page, as the shelves'
// picture tiles, a chip per kind. Rendered from one KV value the cron computes (names:idx:v1:<index>): no D1 read but the
// layout's meta row, and edge-cached like every list. Before a pass has stored the page's value (the first hours after
// the deploy that brings it, or after the cron stopped for INDEX.keepS), the first chip's page shows what the home page
// has: its shelf's tiles, else its name pills; the other chips say the list is being made.
app.get('/names/:index', async (c) => {
  const index = c.req.param('index')
  if (!isIndexKey(index)) return notFound(c)
  const t = c.get('t')
  const lang = c.get('lang')
  const kind = kindParam(index, c.req.query('kind'))
  const shown = kind ?? INDEX_KINDS[index][0]
  const stored = await readIndex(c.env.RL, index)
  let view: NameIndexView
  let total: number | null = null
  if (stored) {
    const list = stored.kinds[shown] ?? []
    const { cards, page, pages } = indexPage(list, pageParam(c.req.query('page'), INDEX.maxPage))
    const counts = Object.fromEntries(Object.entries(stored.kinds).map(([k, l]) => [k, Array.isArray(l) ? l.length : 0]))
    view = { index, kind: shown, counts, cards, page, pages, labelsFrom: shown === 'fashion' ? list.findIndex((x) => x.group === 'label') : -1 }
    total = list.length
  } else {
    const home = kind ? null : ((await c.env.RL.get(HOME_KEY, 'json').catch(() => null)) as { v?: Partial<HomeData> } | null)?.v
    const shelf = index === 'seasons' ? 'topics' : index
    const tiles = Array.isArray(home?.names?.[shelf]) ? home.names[shelf] : []
    view = { index, kind: shown, counts: null, cards: tiles, page: 1, pages: 1, labelsFrom: -1, pills: tiles.length ? undefined : (home?.[shelf] ?? []) }
  }
  const title = t(INDEX_TITLE[index])
  const kindLabel = t(`names.kind.${shown}`)
  const u = new URL(c.req.url)
  // the page as the route reads it (a chip of this page, a page no deeper than its last): its canonical and its data
  const canonical = canonicalUrl(u.origin, indexHref(index, kind, view.page))
  const description = total != null ? t('desc.names', { list: kindLabel, n: total.toLocaleString(lang) }) : t(`names.lede.${index}`)
  const lead = view.cards.find((x) => x.cover)
  return render(c, {
    page: 'names',
    nav: 'home',
    title,
    docTitle: listDocTitle(c, title, view.page, kind ? kindLabel : undefined),
    description,
    canonical,
    image: lead ? videoShareImage(lead.cover, null, title) : undefined,
    preload: lead ? { href: thumbHi(lead.cover), srcset: thumbSet(lead.cover), sizes: THUMB_SIZES.tiles } : undefined,
    jsonLd: nameIndexLd(u.origin, canonical, {
      name: kind ? `${title} · ${kindLabel}` : title,
      description,
      total: total ?? view.cards.length,
      first: (view.page - 1) * INDEX.page + 1,
      items: view.cards.map((x) => ({ name: tileName(x), url: `${u.origin}/e/${encodeURIComponent(x.slug)}` })),
      trail: [{ name: title, url: u.origin + indexHref(index) }, ...(kind ? [{ name: kindLabel, url: u.origin + indexHref(index, kind) }] : [])],
    }),
    children: <NameIndexPage {...v(c)} {...view} />,
  })
})

app.get('/browse', async (c) => {
  const stats = await q.tierStats(c.env.DB, c.req.raw)
  return render(c, {
    page: 'browse',
    title: c.get('t')('browse.title'),
    description: c.get('t')('browse.lede'),
    children: (
      <BrowsePage
        {...v(c)}
        stats={stats}
        accounts={accountsOpen(c.env)}
      />
    ),
  })
})

// /live: a stream "live" for more than LIVE_PAGE_MAX_AGE_MS is a loop (a 24/7 channel) or a status not refreshed yet, and
// is left out (it was 7 days; the home page's Live shelf takes 24 hours). Each list is put in the reader's order at
// render (lib/home-pick.ts liveForReader: streams the reader can follow first, fashion institutions first among live and
// upcoming ones); the page is edge-cached per language already.
const LIVE_PAGE_MAX_AGE_MS = 2 * 86_400_000
// iOS (and some crawlers) ask the site's root for /apple-touch-icon.png and its -precomposed twin by convention, whatever
// the page's own <link rel="apple-touch-icon"> says: the brand's icon (public/brand/apple-touch-icon.png), not a 404
for (const path of ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']) {
  app.get(path, async (c) => {
    const r = await c.env.ASSETS.fetch(new URL('/brand/apple-touch-icon.png', c.req.url))
    if (!r.ok) return notFound(c)
    return new Response(r.body, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' } })
  })
}

app.get('/live', async (c) => {
  const now = Date.now()
  const db = c.env.DB
  const lang = c.get('lang')
  const [live, upcoming, archive] = await q.batchCards(db, [
    q.liveNowStmt(db, 24, now, LIVE_PAGE_MAX_AGE_MS, q.WITH_LANG),
    q.upcomingStmt(db, 24, now, q.WITH_LANG),
    q.streamArchiveStmt(db, 30, 48, now, q.WITH_LANG),
  ])
  return render(c, {
    page: 'live',
    title: c.get('t')('live.title'),
    description: c.get('t')('live.lede'),
    children: <LivePage {...v(c)} live={liveForReader(live, lang, true)} upcoming={liveForReader(upcoming, lang, true)} archive={liveForReader(archive, lang, false)} />,
  })
})

app.get('/t/:tier', async (c) => {
  const raw = c.req.param('tier')
  const tier = raw.toUpperCase()
  if (!TIERS.includes(tier)) return notFound(c)
  if (raw !== tier) return c.redirect(`/t/${tier}`, 301)
  const view = c.req.query('view') === 'channels' ? 'channels' : 'videos'
  const page = pageParam(c.req.query('page'))
  const limit = view === 'channels' ? CHANNEL_PAGE_SIZE : PAGE_SIZE
  const [videos, channels, counts] = await Promise.all([
    view === 'videos' ? q.latestByTier(c.env.DB, tier, limit, (page - 1) * limit) : Promise.resolve([]),
    view === 'channels' ? q.tierChannels(c.env.DB, tier, limit, (page - 1) * limit) : Promise.resolve([]),
    q.tierCounts(c.env.DB, c.req.raw),
  ])
  const t = c.get('t')
  const tierQs = tierAsks(t, t(`tier.short.${tier}`))
  return render(c, {
    page: 'tier',
    nav: tier === 'P' ? 'runway' : `tier:${tier}`,
    title: t(`tier.short.${tier}`),
    docTitle: listDocTitle(c, t(`tier.short.${tier}`), page, view === 'channels' ? t('tier.channels') : undefined),
    // the page's own lines: "Runway: Runway archives, fashion weeks, fairs & awards · 412 channels"
    description: `${t(`tier.short.${tier}`)}: ${t(`tier.${tier}`)} · ${t('tier.n_channels', { n: (counts[tier] ?? 0).toLocaleString(c.get('lang')) })}`,
    ask: { kind: 'tier', subject: t(`tier.short.${tier}`), qs: tierQs },
    children: <TierPage {...v(c)} tier={tier} view={view} videos={videos} channels={channels} nChannels={counts[tier] ?? 0} page={page} limit={limit} pageAsk={askRow(pageAskGate(c.env), tierQs)} />,
  })
})

app.get('/c/:handle', async (c) => {
  const h = c.req.param('handle')
  const ch = CHANNEL_ID_RE.test(h) ? await q.channelById(c.env.DB, h) : await q.channelByHandle(c.env.DB, h)
  if (!ch) return notFound(c)
  const page = pageParam(c.req.query('page'), CHANNEL_MAX_PAGE)
  const tab = c.req.query('tab') === 'shorts' ? 'shorts' : 'videos'
  const db = c.env.DB
  const [videos, shorts] =
    tab === 'shorts'
      ? [[] as q.VideoCard[], await q.channelShorts(db, ch.channel_id, CHANNEL_SHORTS_PAGE, (page - 1) * CHANNEL_SHORTS_PAGE)]
      : await q.batchCards(db, [q.channelVideosStmt(db, ch.channel_id, PAGE_SIZE, (page - 1) * PAGE_SIZE), q.channelShortsStmt(db, ch.channel_id, CHANNEL_SHORTS_ROW)])
  const limit = tab === 'shorts' ? CHANNEL_SHORTS_PAGE : PAGE_SIZE
  // /c/<channel id> is the same page as /c/@handle, the address every link uses: one canonical for both
  const u = new URL(c.req.url)
  // with the page's parameters as the page reads them: a page past the last one names the last (as tier and name pages)
  const canonical = channelCanonical(u.origin, u.pathname + keptSearch(u.pathname, u.searchParams), ch.handle)
  const name = ch.name ?? ch.handle ?? ''
  const description = channelDescription(ch, c.get('t'), c.get('lang'))
  // the link preview and the structured data from the channel row the page has: its picture, its YouTube address
  const image = channelShareImage(ch.api_thumbnail, name)
  const youtube = ch.handle ? `https://www.youtube.com/${ch.handle}` : `https://www.youtube.com/channel/${ch.channel_id}`
  const chQs = name ? channelAsks(c.get('t'), name) : []
  return render(c, {
    page: 'channel',
    title: name,
    docTitle: listDocTitle(c, name, page, tab === 'shorts' ? c.get('t')('nav.shorts') : undefined),
    description,
    canonical,
    image,
    jsonLd: channelLd(u.origin, canonical, { name, description, image: image?.url, youtube }),
    ...(name ? { ask: { kind: 'channel' as const, subject: name, qs: chQs } } : {}),
    children: <ChannelPage {...v(c)} ch={ch} tab={tab} videos={videos} shorts={shorts} page={page} limit={limit} pageAsk={askRow(pageAskGate(c.env), chQs)} />,
  })
})

// A small name's list for "related" (db.related: its newest listed long videos) is the same on every watch page that
// carries the name, and reading it costs every link of the name: kept in the edge cache for a day (a watch page itself
// is fresh 3 days, so the related list a visitor sees can be up to 4 days old). Keys are never requested as pages;
// nothing without caches.
const RELATED_LIST_S = 86400
function relatedCache(c: C): q.RelatedListCache | undefined {
  if (typeof caches === 'undefined') return undefined
  const edge = caches.default
  const origin = new URL(c.req.url).origin
  const key = (slug: string) => new Request(`${origin}/__related/v1/${encodeURIComponent(slug)}`, { method: 'GET' })
  return {
    async get(slugs) {
      const out = new Map<string, q.RelatedRow[]>()
      await Promise.all(
        slugs.map(async (s) => {
          const hit = await edge.match(key(s)).catch(() => undefined)
          const rows = hit ? await hit.json().catch(() => null) : null
          if (Array.isArray(rows)) out.set(s, rows as q.RelatedRow[])
        }),
      )
      return out
    },
    put(slug, rows) {
      const res = new Response(JSON.stringify(rows), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, s-maxage=${RELATED_LIST_S}` } })
      c.executionCtx.waitUntil(edge.put(key(slug), res).catch((err) => console.error('related cache put', String(err).slice(0, 160))))
    },
  }
}

app.get('/v/:id', async (c) => {
  const id = c.req.param('id')
  if (!VIDEO_ID_RE.test(id)) return notFound(c)
  const video = await q.videoFull(c.env.DB, id)
  if (!video) return notFound(c)
  // related is an extra: if its queries fail (D1 overloaded) the page still renders, without the list and uncached
  let relatedFailed = false
  const [entities, related] = await Promise.all([
    q.videoEntities(c.env.DB, id),
    q.related(c.env.DB, id, video.channel_id, 12, relatedCache(c)).catch((err) => {
      console.error('related error', id, String(err).slice(0, 200))
      relatedFailed = true
      return [] as q.VideoCard[]
    }),
  ])
  if (relatedFailed) c.header('Cache-Control', 'no-store')
  const lang = c.get('lang')
  const summary = (isChinese(lang) ? video.summary_zh : video.summary_en) ?? undefined
  // a Short without a stored description: what its own page (/shorts/<id>, the canonical) says, not the site's line
  const description = summary ?? previewText(video.description) ?? (video.is_short ? shortDescription(c, video) : undefined)
  const url = new URL(c.req.url)
  // a Short's one address is /shorts/<id> (this page plays it too): the canonical, og:url and the JSON-LD say so
  const page = videoCanonical(url.origin, id, video.is_short)
  const share = videoShareImage(id, video.thumbnail, video.title ?? undefined)
  const channelUrl = url.origin + channelHref(video.channel_handle, video.channel_id)
  const poster = posterOn(c.env)
  // the companion's ready questions (ai/entry.ts): from the labels the page has read already, no read of its own
  const cg = companionGate(c.env)
  const ready = cg === 'off' ? [] : videoQuestions({ video_id: id, content_type: video.content_type, sub_langs: video.sub_langs, entities }, c.get('t'), lang)
  return render(c, {
    page: 'watch',
    title: video.title ?? id,
    description,
    canonical: page,
    image: share,
    ogType: 'video.other',
    jsonLd: [
      videoLd({
        url: page,
        id,
        title: video.title,
        description: previewText(video.description, 300) ?? summary,
        published: video.published_at,
        durationSec: video.duration_sec,
        thumbnails: [share.url, thumb(id)],
        channel: { name: video.channel_name, url: channelUrl },
      }),
      breadcrumbLd([
        { name: 'FashionTube', url: `${url.origin}/` },
        ...(video.channel_name ? [{ name: video.channel_name, url: channelUrl }] : []),
        { name: video.title ?? id, url: page },
      ]),
    ],
    // the poster (pages.tsx WatchPage): the picture the page shows first; with PLAYER_POSTER its biggest file
    preload: poster ? videoPosterImages(id, video.thumbnail)[0].url : thumb(id),
    scripts: ['/watch.js', '/ai.js'],
    // the Ask button opens the companion here; where the companion is not shown, its questions about the video's subject
    ask: { kind: 'watch', qs: ready.filter((x) => x.route === 'expert').slice(0, 3) },
    children: <WatchPage {...v(c)} v={video} entities={entities} related={related} origin={new URL(c.req.url).origin} poster={poster} companion={cg === 'off' ? undefined : { gate: cg, qs: ready }} />,
  })
})

/** Guides offered on an entity page (and the search page's entity card): where to start (most kinds of name) and, for
 *  houses and designers, a season board. Questions in the UI language; logic.ts rules make each land on its shape. */
const START_TYPES = new Set(['house', 'designer', 'person', 'style', 'technique', 'era', 'material', 'item', 'collab', 'event', 'garment'])
function entityGuides(t: (k: string, v?: Record<string, string | number>) => string, e: q.Entity): EntityGuides {
  return {
    start: START_TYPES.has(e.type) ? guideHref(t('guide.q_start', { name: e.name })) : undefined,
    // no year range, in every language (as in English): a show word and "season by season" make it a board (lab/logic.ts)
    board: e.type === 'house' || e.type === 'designer' ? guideHref(t('guide.q_board', { name: e.name })) : undefined,
  }
}
/** "Ask" questions for a name (or the raw query), in the UI language. */
const askQuestions = (t: (k: string, v?: Record<string, string | number>) => string, name: string, type: string | null) =>
  ASK_KEYS[askKind(type)].map((k) => t(k, { name }))

app.get('/e/:slug', async (c) => {
  const slug = c.req.param('slug')
  // every slug is lower case (checked on the local copy: none of 200,067 differs from its lower-case form): /e/Chanel is
  // /e/chanel, with no D1 read (as /t/a is /t/A)
  const lower = slug.toLowerCase()
  if (lower !== slug) return c.redirect(`/e/${encodeURIComponent(lower)}${new URL(c.req.url).search}`, 301)
  const e = slug.length <= 80 ? await q.entityBySlug(c.env.DB, slug) : null
  if (!e) return notFound(c)
  const page = pageParam(c.req.query('page'))
  // only a type this name really has (B3: any [a-z_]{2,20} used to make its own KV entry and a cold heavy read) and a
  // known format; anything else reads as the plain page (lib/edge-key.ts)
  const type = entityTypeParam(c.req.query('type'), pageTypes(e).map(([x]) => x))
  const fmt = formatParam(c.req.query('fmt'))
  const sort = c.req.query('sort') === 'new' ? 'new' : 'top'
  const data = await entityPage(c.env.DB, e, { type, fmt, sort, page, size: PAGE_SIZE }, swrCtx(c))
  const t = c.get('t')
  const description = entityDescription(e, data, t, c.get('lang'))
  const u = new URL(c.req.url)
  // the parameters the page reads (a page past the last one names the last): the canonical and the structured data's url
  const canonical = canonicalUrl(u.origin, u.pathname + keptSearch(u.pathname, u.searchParams))
  // the link preview: the picture of the page's first video (hqdefault, which every video has), else the share card
  const lead = data.videos[0]
  const nameQs = nameAsks(t, e.name, e.type)
  return render(c, {
    page: 'entity',
    title: e.name,
    docTitle: listDocTitle(c, e.name, page),
    description,
    canonical,
    image: lead ? videoShareImage(lead.video_id, null, e.name) : undefined,
    jsonLd: entityLd(u.origin, canonical, { name: e.name, type: e.type, description }),
    ask: { kind: 'entity', subject: e.name, qs: nameQs },
    children: (
      <EntityPage {...v(c)} e={e} type={type} fmt={fmt} sort={sort} data={data} page={page} limit={PAGE_SIZE} asks={askQuestions(t, e.name, e.type)} guides={entityGuides(t, e)} pageAsk={askRow(pageAskGate(c.env), nameQs)} />
    ),
  })
})

app.get('/search', async (c) => {
  // read as the edge cache keys it (lib/edge-key.ts)
  const query = searchQuery(c.req.query('q'))
  const tier = searchTier(c.req.query('tier'))
  const handle = searchChannel(c.req.query('channel'))
  const page = pageParam(c.req.query('page'))
  // ?sort=new ?date=week|month|year ?len=under4|4-20|over20 (search/logic.ts; unknown values = the default)
  const mode = parseSearchMode({ sort: c.req.query('sort'), date: c.req.query('date'), len: c.req.query('len') })
  const plain = isDefaultMode(mode)
  const db = c.env.DB
  const t = c.get('t')
  const u = new URL(c.req.url)
  const view = {
    q: query, tier, handle, page, limit: PAGE_SIZE, base: u.pathname + keptSearch(u.pathname, u.searchParams), mode,
    videos: [] as q.VideoCard[], shorts: [] as q.VideoCard[], channels: [] as q.Channel[],
    entity: null as q.Entity | null, about: null as Awaited<ReturnType<typeof entityAbout>> | null, topics: [] as Awaited<ReturnType<typeof searchTopics>>,
    question: false, asks: [] as string[], thin: false, late: false, hasNext: undefined as boolean | undefined, partial: false,
    covers: {} as Record<string, string>, tierCounts: {} as Record<string, number>,
  }
  if (!query) [view.covers, view.tierCounts] = await Promise.all([q.tierCovers(db, TIERS), q.tierCounts(db, c.req.raw)])
  if (query) {
    const load = async () => {
      // Long videos: keyword hits fused with vector hits when the index is available (src/ai/search.ts), then put in the
      // page's order (src/search/logic.arrangeResults; the same order on every page, so the entity is resolved on every
      // page: one primary-key query). Shorts row and channels stay keyword-only. Every read is bounded and index-driven
      // (src/lib/db.ts); they run side by side.
      const ctx = {
        env: aiEnv(c),
        hostname: u.hostname,
        waitUntil: (p: Promise<unknown>) => c.executionCtx.waitUntil(p),
      }
      // the entity the query names and the window's order (search/data.ts searchOrder: its tag, its name in the title, a
      // season in the query in any spelling; the agent's library searches order their results the same way)
      const order = searchOrder(db, query)
      const entityP = order.entity
      const arrange = (cards: q.VideoCard[]) => order.arrange(cards)
      // a small tier's videos (search/data.ts tierWalk): one read per request, shared by the list and the Shorts row
      const walkTier = () => (tier ? tierWalk(db, swrCtx(c), tier, c.req.raw) : Promise.resolve(null))
      // Shorts: the most relevant by keyword rank; kept when the title carries every word of the query or the Short the
      // entity's tag (search/logic.shortMatches); a row only with 4 or more, newest first
      const shortsFts = async () => {
        try {
          // inside one channel: its Shorts only (ai/search.ts channelMatches), not a walk over every match of the query
          const inChannel = handle ? await channelMatches(db, query, handle, { tier, short: true }) : null
          if (inChannel) return await q.videosByIds(db, inChannel.slice(0, SEARCH_SHORTS * 3), { extra: q.SEARCH_EXTRA })
          // inside one small tier: its Shorts only (ai/search.ts tierMatches); a large tier takes the capped statement
          const inTier = !handle && tier ? await tierMatches(db, query, await walkTier(), true) : null
          if (inTier) return await q.videosByIds(db, inTier.slice(0, SEARCH_SHORTS * 3), { extra: q.SEARCH_EXTRA })
          // a season matches in all its spellings, so its matches are many and mostly long videos: the row looks for Shorts
          // among the best SEASON_SHORTS_CAP matches only (FW24 read 2,359 rows for this row before the spellings, 4,575
          // with them and no cap, about 340 with it; local copy, 2026-11-27)
          const cap = querySeason(query) ? SEASON_SHORTS_CAP : undefined
          return await q.searchVideos(db, query, { tier, handle, limit: SEARCH_SHORTS * 3, offset: 0, short: true, extra: q.SEARCH_EXTRA, cap })
        } catch (err) {
          console.error('fts error', String(err))
          return [] as q.VideoCard[]
        }
      }
      // a season page found through another spelling or a house: from the name page's copy in KV only, no new D1 reads
      const aboutP = entityP.then((e) => (e && page === 1 ? (e.seasonVia ? entityAboutKept(swrCtx(c), e) : entityAbout(db, e, swrCtx(c))).catch(() => null) : null))
      const since = sinceIso(mode.date)
      const [long, shorts, channels] = await Promise.all([
        // bare: a bare house or designer name also takes its recent substantial matches (ai/search.ts recentMatches)
        searchLongVideos(ctx, query, { tier, handle, page, size: PAGE_SIZE, arrange, mode, walk: () => recentWalk(db, swrCtx(c), c.req.raw), tierWalk: walkTier, bare: () => entityP.then((e) => bareName(query, e)) }),
        // a length filter is about long videos: no Shorts row; an upload-date filter keeps the row's Shorts inside it
        page === 1 && mode.len === 'any' ? shortsFts().then((xs) => xs.filter((x) => fitsFilters(x, since, 'any'))) : Promise.resolve([] as q.VideoCard[]),
        page === 1 && !handle ? q.searchChannels(db, query, tier, 8).catch(() => [] as q.Channel[]) : Promise.resolve([] as q.Channel[]),
      ])
      const [entity, about, topicRows, shortTags] = await Promise.all([
        entityP,
        aboutP,
        page === 1 && long.videos.length >= 3 ? searchTopics(db, long.videos.slice(0, 24).map((x) => x.video_id), new Set(), 30).catch(() => []) : Promise.resolve([]),
        entityP.then((e) => taggedAmong(db, e, shorts.map((x) => x.video_id))),
      ])
      // with a season in the query the resolved entity is the season page: its tag alone does not let a Short in (the
      // query's other words must be in its title too, search/logic.ts shortMatches)
      const seasonQ = !!querySeason(query)
      const fitting = shorts.filter((x) => shortMatches(query, x.title, !seasonQ && shortTags.has(x.video_id), x.facts)).map(withoutFacts)
      // related topics: not the entity itself, nor a name its card already shows
      const shown = new Set([entity?.slug ?? '', ...(about?.related ?? []).map((r) => r.slug)])
      const shortsNewest = fitting.length >= 4 ? fitting.sort((a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? '')) : []
      return {
        videos: long.videos,
        // `videos` / `shorts` are the order without a reader (what a value stored before 2026-11-26 holds, and what code
        // from before reads); `win` / `shortsPool` let each reader's order be made at render (the language prior)
        ...(long.win ? { win: long.win } : {}),
        shorts: shortsNewest.slice(0, SEARCH_SHORTS),
        ...(shortsNewest.length > SEARCH_SHORTS ? { shortsPool: shortsNewest } : {}),
        channels,
        entity,
        about,
        topics: topicRows.filter((r) => !shown.has(r.slug)).slice(0, 10),
        vector: long.vector as string,
        // sort / filter modes only (a plain search's stored value keeps its old shape); partial also with a tier
        ...(long.hasNext != null ? { hasNext: long.hasNext } : {}),
        ...(long.partial ? { partial: true } : {}),
      }
    }
    // One search's data is the same in every language and data centre: kept in KV for 10 minutes (served up to 6 hours
    // while a refresh runs behind the response; lib/kv-swr.ts). A result whose vector branch failed is not kept. A sort
    // or filter adds its own part at the end (search/logic.ts modeKey; none for a plain search). v2 (11-27): a stored
    // search now carries its whole window and Shorts pool, from which each reader's order is made; v1 values had neither.
    const mk = modeKey(mode)
    const key = `sr:v2:${readProfile(aiEnv(c)).id}:${page}:${tier ?? ''}:${await keyHash(`${query.normalize('NFKC').toLowerCase()}\n${handle ?? ''}`)}${mk ? `:${mk}` : ''}`
    // a new search (its data in neither the edge cache nor KV) is counted exactly, per visitor and for the whole site
    // (lib/rate.ts strictGate); over either, the search is not run
    let refused = null as Response | null
    const miss = async () => {
      const g = await strictGate(usersOf(c), c.env, { ip: c.req.header('cf-connecting-ip') ?? '', cls: 'search', visitor: true, site: true })
      if (g.ms) c.header('Server-Timing', `gate;dur=${g.ms}`)
      if (!g.ok) {
        refused = await gateRefused(c, g)
        throw refused
      }
    }
    // a stale search is refreshed at most once a minute (per query, site-wide), not by every edge miss that finds it stale
    let found: Awaited<ReturnType<typeof load>>
    try {
      found = await swr(swrCtx(c), key, { freshS: 600, keepS: 21600, keep: (d) => d.vector !== 'timeout' && d.vector !== 'error', spacing: { name: `search:${key}`, everyS: 60 }, miss }, load)
    } catch (err) {
      if (refused && err === refused) return refused
      throw err
    }
    // the reader's order (search/logic.ts, "the reader's language"): the interface language and the query's script, as a
    // soft prior on the kept window; the Shorts row takes readable Shorts first (the home page's rule). The data is the
    // same for every language (one KV value); the edge copy is per language already.
    // a bare house or designer name: no title keeps its place in another language, older uploads lose a little
    const reader = searchReader(c.get('lang'), query, found.entity)
    view.videos = 'win' in found && found.win ? readerPage(found.win, reader) : found.videos
    view.shorts = pickForReader('shortsPool' in found && found.shortsPool ? found.shortsPool : found.shorts, reader.lang, SEARCH_SHORTS, true, reader.also)
    view.channels = found.channels
    view.entity = found.entity
    view.about = found.about
    view.topics = found.topics
    view.hasNext = 'hasNext' in found ? found.hasNext : undefined
    view.partial = 'partial' in found ? !!found.partial : false
    const entity = found.entity
    const long = { vector: found.vector }
    // the answer, its "Ask" chips and the late "More matches" belong to the plain search: a sort or a filter is the
    // viewer working through the list (and an answer opened again would count against their daily AI limit)
    view.question = plain && page === 1 && isQuestion(query)
    if (plain && page === 1 && !view.question) {
      // no chips for a query of only emoji or symbols, or one that reads as markup ("What is <script>…?")
      view.asks = entity || askable(query) ? askQuestions(t, entity?.name ?? query, entity?.type ?? null) : []
      view.thin = view.videos.length < 3
    }
    view.late = plain && page === 1 && (long.vector === 'timeout' || long.vector === 'error')
    c.header('X-Search-Vector', long.vector)
    if (long.vector === 'timeout' || long.vector === 'error') c.header('Cache-Control', 'no-store') // transient: do not edge-cache
  }
  return render(c, {
    page: 'search',
    title: query || t('search.title'),
    docTitle: query ? listDocTitle(c, query, page) : undefined,
    description: query ? previewText(t('desc.search_q', { q: query }), 170) : undefined,
    q: query,
    // /ai.js before /search.js: module scripts run in order, so window.FTAnswer is there when search.js looks. The
    // answer's stylesheet is not in the head (nothing on the page uses it at load): FTAnswer.mount loads it and shows the
    // answer once it is there.
    scripts: query ? ['/ai.js', '/search.js'] : undefined,
    // the Ask button: three questions about the query (the name it is, or its words), as the page's own chips
    ...(query && askable(query) && !isQuestion(query) ? { ask: { kind: 'search' as const, subject: view.entity?.name ?? query, qs: nameAsks(t, view.entity?.name ?? query, view.entity?.type ?? null) } } : {}),
    // the first result's picture is the page's largest paint on phones and desktops: the same file its card takes (the
    // srcset and sizes of a list card, views/components.tsx)
    preload: view.videos[0] ? { href: thumbHi(view.videos[0].video_id), srcset: thumbSet(view.videos[0].video_id), sizes: THUMB_SIZES.list } : undefined,
    children: <SearchPage {...v(c)} {...view} />,
  })
})

/**
 * GET /api/search/semantic?q=&tier=&channel= — the late vector results of a /search page whose vector branch timed out
 * (public/search.js shows them as "More matches"). Waits up to SEMANTIC_WAIT_MS for the query vector (ai/qvec: the
 * same edge cache and daily cap SEARCH_VECTOR_DAILY_MAX as the page; a late embedding is still cached), queries the read
 * profile's Vectorize index (AI_EMBED_READ) with the page's filters, keeps hits over that profile's floor (vectorFloor)
 * that are not among the page's keyword window (ai/search keywordWindowIds), listed long videos only, ≤ 12, in vector
 * order.
 * -> {state: "ok"|"empty"|"off"|"cap"|"timeout"|"error", ids: [video_id], html: card markup in the UI language}.
 * ok / empty are edge-cached for an hour (key = URL + language + ASSET_VERSION + read profile); the rest is no-store.
 */
const SEMANTIC_WAIT_MS = 10_000
const SEMANTIC_MAX = 12
app.get('/api/search/semantic', async (c) => {
  const url = new URL(c.req.url)
  const query = (c.req.query('q') ?? '').trim().slice(0, 200)
  if (!query) return c.json({ error: 'bad_request', field: 'q' }, 400)
  const tierRaw = (c.req.query('tier') ?? '').toUpperCase()
  const tier = TIERS.includes(tierRaw) ? tierRaw : undefined
  const handle = (c.req.query('channel') ?? '').trim().slice(0, 100) || undefined
  const edge = typeof caches !== 'undefined' ? caches.default : null
  const env = aiEnv(c)
  const emb = readProfile(env)
  const keyUrl = new URL(url)
  keyUrl.searchParams.delete('lang')
  keyUrl.searchParams.set('__lang', c.get('lang'))
  keyUrl.searchParams.set('__v', ASSET_VERSION)
  keyUrl.searchParams.set('__emb', emb.id) // flipping AI_EMBED_READ never serves the other index's hits
  const key = new Request(keyUrl.toString(), { method: 'GET' })
  const hit = edge ? await edge.match(key).catch(() => undefined) : undefined
  if (hit) {
    const res = new Response(hit.body, hit)
    res.headers.set('X-Cache', 'HIT')
    return res
  }
  const index = getIndex(env, url.hostname, undefined, emb)
  const max = numVar(env.SEARCH_VECTOR_DAILY_MAX, DEFAULT_SEARCH_VECTOR_DAILY_MAX)
  const off = () => {
    c.header('Cache-Control', 'no-store')
    return c.json({ state: 'off', ids: [], html: '' })
  }
  if (!(index instanceof VectorizeIndex) || max <= 0) return off()
  // a late search reads like a new one (FTS window, Vectorize): counted exactly, per visitor and for the whole site
  const g = await strictGate(usersOf(c), c.env, { ip: c.req.header('cf-connecting-ip') ?? '', cls: 'search', visitor: true, site: true })
  if (!g.ok) return gateRefused(c, g)
  const f: Filters = tier ? { tiers: [tier] } : {}
  if (handle) {
    const ch = await q.channelByHandle(c.env.DB, handle).catch(() => null)
    if (!ch) return off()
    f.channelId = ch.channel_id
  }
  const waitUntil = (p: Promise<unknown>) => c.executionCtx.waitUntil(p)
  const r = await semanticHits({
    vector: () => queryVectorWithin({ env, hostname: url.hostname, profile: emb }, query, { max, timeoutMs: SEMANTIC_WAIT_MS, waitUntil }),
    query: (vec, n) => index.queryScored(vec, f, n),
    shown: () => keywordWindowIds(c.env.DB, query, { tier, handle, tierWalk: () => (tier ? tierWalk(c.env.DB, swrCtx(c), tier, c.req.raw) : Promise.resolve(null)) }),
    floor: vectorFloor(env, emb),
    limit: SEMANTIC_MAX,
  })
  const { lang, t } = v(c)
  // readable ones first (the home page's rule; the interface language and the query's script): the copy is per language
  const cards = r.ids.length ? pickForReader(await q.videosByIds(c.env.DB, r.ids, { listedOnly: true, extra: q.WITH_LANG }).catch(() => [] as q.VideoCard[]), lang, SEMANTIC_MAX, true, queryLangs(query)) : []
  // search.js puts them in a list grid (video-grid--list)
  const html = (await Promise.all(cards.map((x) => (<VideoCardView v={x} lang={lang} t={t} sizes="list" />).toString()))).join('')
  const state = r.state === 'ok' && !cards.length ? 'empty' : r.state
  const res = c.json({ state, ids: cards.map((x) => x.video_id), html })
  if (state === 'ok' || state === 'empty') {
    res.headers.set('Cache-Control', 'public, max-age=300')
    const copy = res.clone()
    const stored = new Response(copy.body, copy)
    stored.headers.set('Cache-Control', 'public, max-age=300, s-maxage=3600')
    if (edge) c.executionCtx.waitUntil(edge.put(key, stored).catch((err) => console.error('cache put', String(err))))
  } else res.headers.set('Cache-Control', 'no-store')
  return res
})

// ------------------------------------------------------------------ Shorts player
// /shorts = the ranked feed (db.shortsRankedStmt); /shorts/:id starts at that Short and continues with the ranked feed,
// or, with ?c=<its channel id> (channel page), with that channel's older Shorts. public/shorts.js pages through
// /api/shorts and swaps the one live YouTube player as the viewer swipes.

async function shortsItems(db: D1Database, cards: q.ShortCard[]): Promise<ShortsItem[]> {
  const chips = await q.shortsChips(db, cards.map((x) => x.video_id))
  return cards.map((x) => ({ v: x, chips: chips.get(x.video_id) ?? [] }))
}

app.get('/shorts', async (c) => {
  const { cards } = await rankedShorts(c, SHORTS_PAGE, 0)
  const items = await shortsItems(c.env.DB, cards)
  const t = c.get('t')
  return render(c, { page: 'shorts', title: t('shorts.title'), scripts: items.length ? ['/shorts.js'] : undefined, children: <ShortsPage {...v(c)} items={items} feed={{ mode: 'ranked', next: 2 }} /> })
})

/** A Short's meta description: its channel and title (/shorts/<id>; also /v/<id> of a Short with no description). */
const shortDescription = (c: C, s: { channel_name: string | null; title: string | null }) =>
  s.channel_name ? previewText(c.get('t')('desc.short', { channel: s.channel_name, title: s.title ?? '' }), 170) : (s.title ?? undefined)

app.get('/shorts/:id', async (c) => {
  const id = c.req.param('id')
  if (!VIDEO_ID_RE.test(id)) return notFound(c)
  const db = c.env.DB
  const first = await q.shortById(db, id)
  if (!first) return notFound(c)
  // permanent: a long video never becomes a Short (the upserts keep is_short; ingest.ts), and /v/ serves every video
  if (!first.is_short) return c.redirect(`/v/${id}`, 301)
  const channelMode = c.req.query('c') === first.channel_id
  const rest = channelMode
    ? await q.channelShorts(db, first.channel_id, SHORTS_PAGE, 0, first.published_at ?? undefined)
    : (await rankedShorts(c, SHORTS_PAGE + 1, 0)).cards
  const cards = [first, ...rest.filter((x) => x.video_id !== id)].slice(0, SHORTS_PAGE + 1)
  const feed: ShortsFeed = channelMode ? { mode: 'channel', channel: first.channel_id, before: cards.at(-1)?.published_at ?? null } : { mode: 'ranked', next: 2 }
  const items = await shortsItems(db, cards)
  return render(c, {
    page: 'shorts',
    nav: 'shorts',
    title: first.title ?? id,
    // like a watch page's, from the Short itself: its channel and title (a Short has no summary or description here)
    description: shortDescription(c, first),
    image: videoShareImage(id, first.thumbnail, first.title ?? undefined),
    ogType: 'video.other',
    // the same structured data as a watch page (VideoObject + breadcrumbs), about the Short this address names
    jsonLd: shortLd(new URL(c.req.url).origin, first),
    scripts: ['/shorts.js'],
    // one Short's page: its title is the page's h1
    children: <ShortsPage {...v(c)} items={items} feed={feed} single />,
  })
})

/** GET /api/shorts?page=N (ranked feed) | ?c=UC…&before=ISO (one channel, older first), &format=html — the next page
 *  of the Shorts player as ready-made items (public/shorts.js). The JSON form is gone (2026-12-05: nothing used it):
 *  without format=html the answer is 404, before any read. */
app.get('/api/shorts', async (c) => {
  if (c.req.query('format') !== 'html') return c.json({ error: 'not_found' }, 404)
  const db = c.env.DB
  const channel = c.req.query('c') ?? ''
  const before = c.req.query('before') ?? ''
  let cards: q.ShortCard[]
  // how many Shorts the feed has on this page (the player's "end of feed" test): the cards, or the ranked feed's ids there
  let n: number
  if (channel) {
    if (!CHANNEL_ID_RE.test(channel) || (before && Number.isNaN(Date.parse(before)))) return c.json({ error: 'bad_request' }, 400)
    cards = await q.channelShorts(db, channel, SHORTS_PAGE, 0, before || undefined)
    n = cards.length
  } else {
    const page = shortsPage(c.req.query('page'), Math.ceil(q.SHORTS.window / SHORTS_PAGE))
    ;({ cards, n } = await rankedShorts(c, SHORTS_PAGE, (page - 1) * SHORTS_PAGE))
  }
  cache(c, 120)
  const items = await shortsItems(db, cards)
  const { lang, t } = v(c)
  const parts = await Promise.all(items.map((it) => (<ShortItem {...it} lang={lang} t={t} />).toString()))
  c.header('X-Shorts-Count', String(n))
  c.header('X-Shorts-Before', cards.at(-1)?.published_at ?? '')
  return c.html(parts.join(''))
})

// personal pages drawn in the browser (empty for a crawler): not indexed
for (const kind of ['foryou', 'later', 'history'] as const) {
  app.get(`/${kind}`, (c) => render(c, { page: kind, title: c.get('t')(`local.${kind}.title`), head: <meta name="robots" content="noindex" />, scripts: ['/local.js'], children: <LocalPage {...v(c)} kind={kind} /> }))
}


// For an outside uptime monitor (lib/health.ts; README, "When something breaks"): the Worker, D1 and the cron in one
// request. One primary-key read; never cached; behind the per-visitor limits like any page.
app.get('/healthz', async (c) => {
  const h = await checkHealth(c.env.DB, c.env as { INGEST_ENABLED?: string; HEALTH_STALE_MIN?: string })
  c.header('Cache-Control', 'no-store')
  c.header('X-Robots-Tag', 'noindex')
  return c.text(h.body, h.status)
})

app.get('/about', async (c) => {
  const m = await q.meta(c.env.DB, c.req.raw)
  const t = c.get('t')
  const lang = c.get('lang')
  // the intro's first lines, with the live counts (the page's own words); without the agent access while it is off
  const intro = t(accessOn(c.env) ? 'about.intro' : 'about.intro.noagents', {
    videos: bigNumber(Number(m.videos_total ?? m.videos ?? 0) || INTRO_FALLBACK.videos, lang),
    channels: (Number(m.channels ?? 0) || INTRO_FALLBACK.channels).toLocaleString(lang),
  })
  return render(c, {
    page: 'about',
    title: t('about.title'),
    docTitle: t('about.title'),
    description: previewText(intro, 170),
    children: (
      <AboutPage
        {...v(c)}
        meta={m}
        agents={accessOn(c.env)}
      />
    ),
  })
})

// Legal pages (required by the YouTube API Services terms). Static text; nav 'about' keeps the rail / More tab on About.
app.get('/privacy', (c) =>
  render(c, {
    page: 'privacy',
    nav: 'about',
    title: c.get('t')('privacy.title'),
    children: (
      <PrivacyPage
        {...v(c)}
      />
    ),
  }),
)
app.get('/terms', (c) =>
  render(c, {
    page: 'terms',
    nav: 'about',
    title: c.get('t')('terms.title'),
    // desc.terms names the access for AI agents: while it is off, the line without it (on: the default, as before)
    description: accessOn(c.env) ? undefined : previewText(c.get('t')('desc.terms.noagents'), 170),
    children: (
      <TermsPage
        {...v(c)}
        agents={accessOn(c.env)}
      />
    ),
  }),
)

// ------------------------------------------------------------------ JSON APIs

const cache = (c: C, seconds: number) => c.header('Cache-Control', `public, max-age=${seconds}`)

async function cardsResponse(c: C, videos: q.VideoCard[]) {
  if (c.req.query('format') === 'html') {
    const { lang, t } = v(c)
    const parts = await Promise.all(videos.map((x) => (<VideoCardView v={x} lang={lang} t={t} />).toString()))
    return c.html(parts.join(''))
  }
  return c.json({ videos })
}

/** GET /api/videos?ids=a,b,c[&format=html] — cards for local lists (max 100 ids, order kept). */
app.get('/api/videos', async (c) => {
  const ids = (c.req.query('ids') ?? '').split(',').filter((id) => VIDEO_ID_RE.test(id)).slice(0, 100)
  const videos = await q.videosByIds(c.env.DB, ids)
  cache(c, 300)
  return cardsResponse(c, videos)
})

/** GET /api/foryou?channels=UC…:2.5,UC…:1&entities=slug:1.2[&format=html] — ranked candidates (bounded reads:
 *  db.forYou; the answer is kept at the edge by its normalized arguments, API_CACHE). */
app.get('/api/foryou', async (c) => {
  const sp = new URL(c.req.url).searchParams
  const videos = await q.forYou(c.env.DB, foryouChannels(sp), foryouEntities(sp), 60)
  cache(c, 300)
  return cardsResponse(c, videos)
})

app.get('/api/video/:id', async (c) => {
  const id = c.req.param('id')
  if (!VIDEO_ID_RE.test(id)) return c.json({ error: 'bad_id' }, 400)
  const video = await q.videoFull(c.env.DB, id)
  if (!video) return c.json({ error: 'not_found' }, 404)
  const entities = await q.videoEntities(c.env.DB, id)
  cache(c, 300)
  return c.json({ video: { ...video, sub_langs: (video.sub_langs ?? '').split(',').filter(Boolean) }, entities })
})

/** R2 JSON reader: subs/<id>/<lang>.json (404 if missing) or tr/<id>/<lang>.json (204 if not translated yet).
 *  Accepts gzip bytes (pipeline .json.gz uploaded as-is). */
async function r2Json(c: C, prefix: 'subs' | 'tr') {
  const id = c.req.param('id') ?? ''
  const lang = c.req.param('lang') ?? ''
  if (!VIDEO_ID_RE.test(id) || !LANG_RE.test(lang)) return c.json({ error: 'bad_request' }, 400)
  const obj = (await c.env.SUBS.get(`${prefix}/${id}/${lang}.json`)) ?? (await c.env.SUBS.get(`${prefix}/${id}/${lang}.json.gz`))
  if (!obj) return prefix === 'tr' ? c.body(null, 204) : c.json({ error: 'not_found' }, 404)
  let buf = new Uint8Array(await obj.arrayBuffer())
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
  }
  return new Response(buf, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } })
}
app.get('/api/subs/:id/:lang', (c) => r2Json(c, 'subs'))
app.get('/api/tr/:id/:lang', (c) => r2Json(c, 'tr'))

// ------------------------------------------------------------------ sitemap (lib/sitemap.ts; built by the cron)
// GET|HEAD /sitemap.xml (the index) and /sitemaps/<name>.xml.gz, straight from R2: 404 until the file is built, a day
// in caches, 304 for a conditional request. These two read only sitemaps/sitemap.xml and the names FILE_NAME allows
// (pages, channels, names-<k>, videos-<k>, shorts-<k>); the subtitle routes above read only subs/ and tr/.
app.get('/sitemap.xml', (c) => serveSitemapObject(c.env.SUBS, SITEMAP_INDEX, c.req.raw))
app.get('/sitemaps/:name', (c) => {
  const name = c.req.param('name')
  return serveSitemapObject(c.env.SUBS, FILE_NAME.test(name) ? SITEMAP_PREFIX + name : '', c.req.raw)
})


// ------------------------------------------------------------------ security.txt (RFC 9116)
// Where to report a security problem: the contact address (lib/contact.ts, the same as SECURITY.md). Expires is always
// about half a year ahead (the RFC asks for less than a year): the address lives in code, so the file is as current as
// the deploy. No contact address: no file.
app.get('/.well-known/security.txt', (c) => {
  if (!CONTACT_EMAIL) return c.text('Not found', 404)
  const expires = new Date(Date.now() + 180 * 86_400_000)
  expires.setUTCHours(0, 0, 0, 0)
  const lines = [
    `Contact: mailto:${CONTACT_EMAIL}`,
    `Expires: ${expires.toISOString().replace('.000Z', 'Z')}`,
    'Preferred-Languages: en, zh',
    `Canonical: ${new URL(c.req.url).origin}/.well-known/security.txt`,
    ...(REPO_URL ? [`Policy: ${REPO_URL}/security/policy`] : []), // GitHub shows the repository's SECURITY.md there
  ]
  c.header('Cache-Control', 'public, max-age=86400')
  return c.text(lines.join('\n') + '\n')
})

// ------------------------------------------------------------------ anonymous behavior (src/lib/behavior.ts)
// POST /api/b {"e": [...]} from public/beacon.js (navigator.sendBeacon, text/plain). Always 204: the client never
// waits or retries. Bots, cross-site posts and floods (RATE_BEACON_PER_MIN, lib/rate.ts) are dropped silently; nothing
// about the sender is stored.
app.post('/api/b', async (c) => {
  c.header('Cache-Control', 'no-store')
  if ((c.env.BEHAVIOR_LOG ?? 'on').trim().toLowerCase() === 'off') return c.body(null, 204)
  const h = (k: string) => c.req.header(k)
  if (looksAutomated(h, new URL(c.req.url).host)) return c.body(null, 204)
  const ip = h('cf-connecting-ip') ?? h('x-forwarded-for')?.split(',')[0]?.trim() ?? '0.0.0.0'
  if (overLimit(ip)) return c.body(null, 204)
  // the per-visitor limit of the rate-limit binding (lib/rate.ts, class beacon, key beacon:<visitor>): this isolate's own
  // count above does not see the other isolates of the location
  if (await overRate(c.env.RATE, c.env, ip, ['beacon'])) return c.body(null, 204)
  const len = Number(h('content-length') ?? 0)
  if (len > 16_384) return c.body(null, 204)
  // read with a cap (a chunked body has no length to check first): over 16 KB, nothing is read further
  const text = await readCapped(c.req.raw, 16_384).catch(() => null)
  if (text == null) return c.body(null, 204)
  const events = parseBeacon(text)
  if (events.length) {
    // the interface language langMiddleware resolved for this request (cookie, then Accept-Language, then en; the
    // beacon URL has no ?lang=): the plays are also counted under it (bh_video_lang_day)
    const job = writeBeacon(c.env.DB, events, c.get('lang')).catch((err) => console.error('beacon', String(err).slice(0, 200)))
    try {
      c.executionCtx.waitUntil(job)
    } catch {
      await job
    }
  }
  return c.body(null, 204)
})

// ------------------------------------------------------------------ AI (src/ai/router.ts)
// POST /api/translate · POST /api/ask-video · POST /api/agent · GET /ask (page)

app.route('/', aiRouter(render))

// ------------------------------------------------------------------ Guides (src/lab/router.tsx): playable answers
// GET /guides (edge-cached) · GET /guides/play?q= | ?ids=&t= (noindex, not cached) · POST /api/lab · /lab, /lab/play -> 301

app.route('/', labRouter(render))

// ------------------------------------------------------------------ Agent access (src/access/router.tsx), off unless AGENT_ACCESS=1
// POST /mcp (MCP, Streamable HTTP, stateless) · GET /api/v1/* (the same tools as JSON) · GET /agents · POST /admin/agent-usage

app.route('/', accessRouter(render))

// ------------------------------------------------------------------ Accounts (src/account/router.tsx): sign-in, /account, sync
// GET /account (the same for everyone) · GET /api/me · POST /api/auth/{start,verify,signout} · GET|POST /api/me/state ·
// GET /api/me/export · POST /api/me/delete

// accounts closed (account/session.ts accountsOpen): its page does not exist, its API routes answer 404 and /api/me says
// signed_in: false (account/router.tsx whileClosed).
app.use('/account', (c, next) => (accountsOpen(c.env) ? next() : notFound(c)))
app.route('/', accountRouter(render))

// ------------------------------------------------------------------ fallbacks

app.notFound((c) => (c.req.path.startsWith('/api/') ? c.json({ error: 'not_found' }, 404) : notFound(c)))
/** D1 refuses queries for some seconds when it is overloaded: the page is fine a moment later. */
const D1_BUSY = /D1 DB is overloaded|D1_ERROR: Network connection lost|D1 DB reset/i
app.onError((err, c) => {
  const busy = D1_BUSY.test(String((err as Error)?.message ?? err))
  console.error(busy ? 'busy' : 'error', c.req.path, busy ? String((err as Error)?.message ?? err).slice(0, 160) : (err?.stack ?? String(err)))
  if (busy) return busyAnswer(c)
  if (c.req.path.startsWith('/api/')) return c.json({ error: 'internal' }, 500)
  return c.html('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FashionTube</title><p>Something went wrong on our side. Please try again in a few seconds.</p>', 500)
})

export default app
