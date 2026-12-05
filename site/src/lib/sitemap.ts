// The sitemap (sitemaps.org protocol 0.9): /sitemap.xml, an index of gzip files in R2 (SUBS, prefix sitemaps/), built
// by the cron a bounded slice at a time, after the daily update's own work (ai/worker.ts). README, "Sitemap".
//
// Files, each <= 50,000 URLs and <= 50 MB uncompressed:
//   pages.xml.gz        home, browse, live, the Shorts feed, guides, about, agents (with AGENT_ACCESS), the 6 shelves,
//                       the 26 tiers and their channel views, the name index pages and their chips (/names/…). Not:
//                       account, search, ask, the guides' play pages (noindex,
//                       robots.txt), For You / later / history (noindex), the legal pages.
//   channels.xml.gz     every channel, at its canonical /c/@handle (/c/<id> without a handle); lastmod = its newest upload
//   names-<k>.xml.gz    /e/<slug> of names with at least SITEMAP.minNameVideos listed long videos (entities.count)
//   videos-<k>.xml.gz   /v/<id> of listed long videos (not channel-only, not Shorts); lastmod = videos.fetched_at
//   shorts-<k>.xml.gz   /shorts/<id> of listed Shorts; lastmod = videos.fetched_at
// <k> is a fixed range of rowids (videos: VIDEO_RANGE per file, entities: NAME_RANGE), so a URL stays in the same file
// from one pass to the next and a file changes only when its rows did (a file whose content is unchanged is not written
// again and keeps its lastmod in the index). lastmod only where it is true and cheap: fetched_at is when the page's
// YouTube data (title, description, view count) was last fetched; a row the daily update has not refreshed yet has none.
//
// D1 (one query at a time, little headroom): keyset walks only, each statement bounded (EXPLAIN QUERY PLAN on the local
// copy in the comments). A run reads at most RUN_ROWS rows; a range is started only when its whole size still fits.
// The cursor and the file list live in KV (RL, STATE_KEY). A new pass starts at most once every PASS_EVERY_MS, after
// the previous one ended; a full pass takes some hours and that is fine. Removed videos leave with the next pass.
// Kill switch: SITEMAP_ENABLED "0" (anything else = on). The files already written are still served.
import { SHELF_KEYS } from './db'
import { TIERS, VIDEO_ID_RE } from './format'
import { indexPaths } from './name-index'
import { channelCanonical, videoCanonical } from './seo'

export const SITEMAP = {
  /** rowids of videos per file pair (videos-<k>, shorts-<k>): at most this many rows read for one range */
  videoRange: 10_000,
  /** video rows per statement. Read cold from the local copy under wrangler dev (whose D1 is slower per row than
   *  sqlite3, which reads 2,500 such rows in 1–26 ms): 2,500 rows median 81 ms, at most 275; 1,000 rows median 32 ms,
   *  at most 119; 500 rows no better (median 33, at most 128: the rest is the local D1's own overhead). README, "Sitemap" */
  videoStmt: 1_000,
  /** rowids of entities per names file */
  nameRange: 20_000,
  nameStmt: 2_000,
  /** channels per statement (each also reads its newest upload: one index seek) */
  channelStmt: 200,
  /** rows a run may read (all statements together): two whole video ranges and their 1-row probes */
  runRows: 20_002,
  /** a name's page is listed from this many listed long videos (entities.count); see README, "Sitemap" */
  minNameVideos: 5,
  /** a new pass starts at most this long after the previous one started */
  passEveryMs: 24 * 3_600_000,
  /** the cron run started more than this long ago (the daily update took its time): no sitemap work in this run */
  lateMs: 180_000,
  /** no new range is started this long after the cron run started */
  deadlineMs: 240_000,
  /** after D1 refused one of our statements, no sitemap work for this long */
  refusalPauseMs: 15 * 60_000,
  /** the protocol's limits per file */
  maxUrls: 50_000,
  maxBytes: 50 * 1024 * 1024,
} as const

export const STATE_KEY = 'sitemap:v1'
export const R2_PREFIX = 'sitemaps/'
/** The index, served at /sitemap.xml. */
export const INDEX_OBJECT = 'sitemaps/sitemap.xml'
/** The files /sitemaps/<name> may serve (nothing else under the prefix, nothing outside it). */
export const FILE_NAME = /^(?:pages|channels|(?:names|videos|shorts)-\d{1,5})\.xml\.gz$/

export type SitemapEnv = {
  DB: D1Database
  RL: KVNamespace
  SUBS: R2Bucket
  SITEMAP_ENABLED?: string
  CANONICAL_HOST?: string
  AGENT_ACCESS?: string
}

export const sitemapOn = (env: { SITEMAP_ENABLED?: string }) => (env.SITEMAP_ENABLED ?? '1').trim() !== '0'
/** The site's address in the files: https:// + CANONICAL_HOST (the cron has no request to take it from). */
export const siteOrigin = (env: { CANONICAL_HOST?: string }) => {
  const host = (env.CANONICAL_HOST ?? '').trim().toLowerCase()
  return /^[a-z0-9.-]+$/.test(host) ? `https://${host}` : null
}

// ---------------------------------------------------------------- XML

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n'
const NS = 'http://www.sitemaps.org/schemas/sitemap/0.9'
const ENT: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }
/** Text for an XML element (the protocol asks for &, <, >, ' and " escaped). Characters XML 1.0 forbids are dropped. */
export const xmlEscape = (s: string) =>
  s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '').replace(/[&<>"']/g, (ch) => ENT[ch])

/** A W3C datetime for <lastmod>, to the second in UTC, or undefined (missing, unreadable, in the future, or before
 *  YouTube existed). */
export function lastmodOf(v: string | null | undefined, now = Date.now()): string | undefined {
  if (!v || !/^\d{4}-\d{2}-\d{2}/.test(v)) return undefined
  const t = Date.parse(v)
  if (!Number.isFinite(t) || t > now || t < Date.UTC(2005, 0, 1)) return undefined
  return new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** One <url> line; null when the address is too long for the protocol (2,048 characters). */
export function urlLine(loc: string, lastmod?: string): string | null {
  if (loc.length >= 2048) return null
  return `<url><loc>${xmlEscape(loc)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>\n`
}
export const urlsetXml = (lines: string[]) => `${XML_HEAD}<urlset xmlns="${NS}">\n${lines.join('')}</urlset>\n`

export type FileInfo = { urls: number; bytes: number; gz: number; sha: string; at: string }

/** Files in the index's order: pages, channels, then names, videos and Shorts by range. */
const KIND_ORDER = ['pages', 'channels', 'names', 'videos', 'shorts']
const kindOf = (name: string) => name.replace(/(?:-\d+)?\.xml\.gz$/, '')
const rangeOf = (name: string) => Number(/-(\d+)\.xml\.gz$/.exec(name)?.[1] ?? -1)
export const fileOrder = (a: string, b: string) => KIND_ORDER.indexOf(kindOf(a)) - KIND_ORDER.indexOf(kindOf(b)) || rangeOf(a) - rangeOf(b)

/** The index: every file that exists, with the time its content last changed. */
export function indexXml(origin: string, files: Record<string, FileInfo>): string {
  const lines = Object.keys(files)
    .sort(fileOrder)
    .map((n) => `<sitemap><loc>${xmlEscape(`${origin}/sitemaps/${n}`)}</loc><lastmod>${files[n].at}</lastmod></sitemap>\n`)
  return `${XML_HEAD}<sitemapindex xmlns="${NS}">\n${lines.join('')}</sitemapindex>\n`
}

// ---------------------------------------------------------------- what is listed, at the address each page names itself

/** The pages worth indexing that are not a channel, a name or a video, by path. Their canonical is origin + path
 *  (lib/seo.ts canonicalUrl keeps ?view=channels on a tier page). */
export function staticPaths(env: { AGENT_ACCESS?: string }): string[] {
  return [
    '/',
    '/browse',
    '/live',
    '/shorts',
    '/guides',
    '/about',
    ...((env.AGENT_ACCESS ?? '0').trim() === '1' ? ['/agents'] : []),
    ...SHELF_KEYS.map((s) => `/s/${s}`),
    ...TIERS.map((t) => `/t/${t}`),
    ...TIERS.map((t) => `/t/${t}?view=channels`),
    // the name index pages and each of their chips (lib/name-index.ts), first pages only, like the views above
    ...indexPaths(),
  ]
}
/** A channel page's canonical: /c/@handle, or /c/<channel id> without a handle (lib/seo.ts channelCanonical). */
export const channelLoc = (origin: string, id: string, handle: string | null | undefined) => channelCanonical(origin, `/c/${encodeURIComponent(id)}`, handle)
/** A name page's address as every link writes it (views: `/e/${encodeURIComponent(slug)}`), which is its canonical. */
export const nameLoc = (origin: string, slug: string) => `${origin}/e/${encodeURIComponent(slug)}`

// ---------------------------------------------------------------- D1 statements (EXPLAIN QUERY PLAN on the local copy)

/** The next video rowid after a cursor: SEARCH videos USING INTEGER PRIMARY KEY (rowid>?), 1 row. */
const NEXT_VIDEO = `SELECT rowid AS r FROM videos WHERE rowid > ?1 ORDER BY rowid LIMIT 1`
/** One slice of a range: SEARCH videos USING INTEGER PRIMARY KEY (rowid>? AND rowid<?), at most ?3 rows. The filter
 *  (listed, long or Short) is applied in code, so rows read = rows returned. */
const VIDEO_ROWS = `SELECT rowid AS r, video_id, is_short, channel_only, fetched_at FROM videos WHERE rowid > ?1 AND rowid <= ?2 ORDER BY rowid LIMIT ?3`
const NEXT_NAME = `SELECT rowid AS r FROM entities WHERE rowid > ?1 ORDER BY rowid LIMIT 1`
/** SEARCH entities USING INTEGER PRIMARY KEY (rowid>? AND rowid<?). */
const NAME_ROWS = `SELECT rowid AS r, slug, count FROM entities WHERE rowid > ?1 AND rowid <= ?2 ORDER BY rowid LIMIT ?3`
/** SEARCH c USING INDEX sqlite_autoindex_channels_1 (channel_id>?) + CORRELATED SCALAR SUBQUERY: SEARCH v USING
 *  COVERING INDEX idx_videos_channel_recent (channel_id=?) (the max is the first entry: one seek per channel). */
const CHANNEL_ROWS = `SELECT c.channel_id, c.handle, (SELECT max(v.published_at) FROM videos v WHERE v.channel_id = c.channel_id) AS newest
  FROM channels c WHERE c.channel_id > ?1 ORDER BY c.channel_id LIMIT ?2`

/** D1 refused the work (overloaded, connection lost, reset): try again later, not at once. */
export const D1_BUSY = /D1 DB is overloaded|D1_ERROR: Network connection lost|D1 DB reset/i

// ---------------------------------------------------------------- state (KV)

export type Step = { kind: 'channels' } | { kind: 'names'; after: number } | { kind: 'videos'; after: number }
type Pass = { id: number; started_at: string; step: Step; runs: number; rows: number; statements: number; ms: number; seen: string[]; video_rowid_max: number }
type LastPass = Omit<Pass, 'step' | 'seen'> & { finished_at: string; urls: Record<string, number>; files: number }
export type SitemapState = {
  v: 1
  pass: Pass | null
  files: Record<string, FileInfo>
  last_pass?: LastPass
  last_run?: { at: string; ms: number; rows: number; statements: number; slowest_ms: number; steps: string[]; wrote: string[]; deleted: string[]; unchanged: number; error?: string }
  /** when D1 last refused one of our statements (the pause runs from here) */
  last_refusal?: string
  last_error?: string
}
const emptyState = (): SitemapState => ({ v: 1, pass: null, files: {} })
export async function loadState(kv: KVNamespace): Promise<SitemapState> {
  const st = await kv.get<SitemapState>(STATE_KEY, 'json').catch(() => null)
  return st && st.v === 1 && st.files ? st : emptyState()
}

// ---------------------------------------------------------------- one run

export type SitemapRun = {
  ok: boolean
  skipped?: 'disabled' | 'no_host' | 'late' | 'busy' | 'refused' | 'paused' | 'waiting'
  pass?: number
  started?: boolean
  finished?: boolean
  steps: string[]
  rows: number
  statements: number
  slowest_ms: number
  wrote: string[]
  deleted: string[]
  unchanged: number
  error?: string
  ms: number
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const enc = new TextEncoder()
async function gzip(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}
async function digest(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return [...d.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
const describe = (s: Step) => (s.kind === 'channels' ? 'pages+channels' : `${s.kind}>${s.after}`)

type Ctx = { env: SitemapEnv; st: SitemapState; out: SitemapRun; origin: string; now: number }

/** One bounded statement; its rows, counted (D1's own rows_read when it reports one) and timed. */
async function rowsOf<T>(x: Ctx, sql: string, ...args: (string | number)[]): Promise<T[]> {
  const t0 = Date.now()
  const res = await x.env.DB.prepare(sql).bind(...args).all<T>()
  const ms = Date.now() - t0
  const rows = res.results ?? []
  x.out.statements++
  x.out.rows += Number((res.meta as { rows_read?: number } | undefined)?.rows_read ?? rows.length) || rows.length
  x.out.slowest_ms = Math.max(x.out.slowest_ms, ms)
  return rows
}

/** Write one file if its content changed (a file with the same content keeps its object and its lastmod); a file with
 *  no URLs is deleted. Either way the pass has seen it. */
async function putFile(x: Ctx, name: string, lines: string[]): Promise<void> {
  const { st, out, env } = x
  if (!lines.length) {
    if (st.files[name]) {
      await env.SUBS.delete(R2_PREFIX + name)
      delete st.files[name]
      out.deleted.push(name)
    }
    return
  }
  x.st.pass?.seen.push(name)
  const xml = urlsetXml(lines)
  const bytes = enc.encode(xml)
  if (lines.length > SITEMAP.maxUrls || bytes.byteLength > SITEMAP.maxBytes) throw new Error(`sitemap file ${name} over the protocol's limits: ${lines.length} URLs, ${bytes.byteLength} bytes`)
  const sha = await digest(bytes)
  if (st.files[name]?.sha === sha) {
    out.unchanged++
    return
  }
  const gz = await gzip(xml)
  await env.SUBS.put(R2_PREFIX + name, gz, { httpMetadata: { contentType: 'application/gzip' } })
  st.files[name] = { urls: lines.length, bytes: bytes.byteLength, gz: gz.byteLength, sha, at: iso(x.now) }
  out.wrote.push(name)
}

/** A range of rowids [k * size + 1, (k + 1) * size] from the first rowid after `after`, read in slices; null when
 *  there is no rowid after it. */
async function readRange<T extends { r: number }>(x: Ctx, next: string, rowsSql: string, after: number, size: number, slice: number) {
  const first = (await rowsOf<{ r: number }>(x, next, after))[0]
  if (!first) return null
  const k = Math.floor((first.r - 1) / size)
  const end = (k + 1) * size
  const rows: T[] = []
  let cur = first.r - 1
  for (;;) {
    const got = await rowsOf<T>(x, rowsSql, cur, end, slice)
    rows.push(...got)
    if (got.length < slice) break
    cur = got[got.length - 1].r
    if (cur >= end) break
  }
  return { k, end, rows }
}

/** Pages and channels: the first step of a pass. */
async function stepChannels(x: Ctx): Promise<Step> {
  const pages = staticPaths(x.env).map((p) => urlLine(x.origin + p)).filter((l): l is string => !!l)
  const channels: string[] = []
  let after = ''
  for (;;) {
    const got = await rowsOf<{ channel_id: string; handle: string | null; newest: string | null }>(x, CHANNEL_ROWS, after, SITEMAP.channelStmt)
    for (const c of got) {
      const line = urlLine(channelLoc(x.origin, c.channel_id, c.handle), lastmodOf(c.newest, x.now))
      if (line) channels.push(line)
    }
    if (got.length < SITEMAP.channelStmt) break
    after = got[got.length - 1].channel_id
  }
  await putFile(x, 'pages.xml.gz', pages)
  await putFile(x, 'channels.xml.gz', channels)
  return { kind: 'names', after: 0 }
}

async function stepNames(x: Ctx, after: number): Promise<Step> {
  const got = await readRange<{ r: number; slug: string; count: number }>(x, NEXT_NAME, NAME_ROWS, after, SITEMAP.nameRange, SITEMAP.nameStmt)
  if (!got) return { kind: 'videos', after: 0 }
  const lines: string[] = []
  for (const e of got.rows) {
    if (!(Number(e.count) >= SITEMAP.minNameVideos) || !e.slug) continue
    const line = urlLine(nameLoc(x.origin, e.slug))
    if (line) lines.push(line)
  }
  await putFile(x, `names-${got.k}.xml.gz`, lines)
  return { kind: 'names', after: got.end }
}

/** null: the pass is done. */
async function stepVideos(x: Ctx, after: number): Promise<Step | null> {
  const got = await readRange<{ r: number; video_id: string; is_short: number; channel_only: number; fetched_at: string | null }>(
    x, NEXT_VIDEO, VIDEO_ROWS, after, SITEMAP.videoRange, SITEMAP.videoStmt)
  if (!got) return null
  const long: string[] = []
  const shorts: string[] = []
  for (const v of got.rows) {
    if (v.channel_only || !VIDEO_ID_RE.test(v.video_id ?? '')) continue
    const line = urlLine(videoCanonical(x.origin, v.video_id, v.is_short), lastmodOf(v.fetched_at, x.now))
    if (line) (v.is_short ? shorts : long).push(line)
  }
  if (x.st.pass && got.rows.length) x.st.pass.video_rowid_max = Math.max(x.st.pass.video_rowid_max, got.rows[got.rows.length - 1].r)
  await putFile(x, `videos-${got.k}.xml.gz`, long)
  await putFile(x, `shorts-${got.k}.xml.gz`, shorts)
  return { kind: 'videos', after: got.end }
}

/** The most rows a step can read. */
const stepRows = (s: Step) => (s.kind === 'videos' ? SITEMAP.videoRange + 1 : s.kind === 'names' ? SITEMAP.nameRange + 1 : 0)

export const urlCounts = (files: Record<string, FileInfo>) => {
  const n: Record<string, number> = { pages: 0, channels: 0, names: 0, videos: 0, shorts: 0, total: 0 }
  for (const [name, f] of Object.entries(files)) {
    n[kindOf(name)] = (n[kindOf(name)] ?? 0) + f.urls
    n.total += f.urls
  }
  return n
}

/** One run: start a pass when one is due, then work through whole ranges while the row budget and the time allow.
 *  `startedMs` = when the cron run started (its deadline counts from there). */
export async function runSitemap(env: SitemapEnv, o: { startedMs?: number; now?: number } = {}): Promise<SitemapRun> {
  const t0 = Date.now()
  const now = o.now ?? t0
  const startedMs = o.startedMs ?? t0
  const out: SitemapRun = { ok: true, steps: [], rows: 0, statements: 0, slowest_ms: 0, wrote: [], deleted: [], unchanged: 0, ms: 0 }
  const done = () => ((out.ms = Date.now() - t0), out)
  if (!sitemapOn(env)) return ((out.skipped = 'disabled'), done())
  const origin = siteOrigin(env)
  if (!origin) return ((out.skipped = 'no_host'), done())
  const st = await loadState(env.RL)
  if (st.last_refusal && now - Date.parse(st.last_refusal) < SITEMAP.refusalPauseMs) return ((out.skipped = 'paused'), done())
  if (!st.pass) {
    if (st.last_pass && now - Date.parse(st.last_pass.started_at) < SITEMAP.passEveryMs) return ((out.skipped = 'waiting'), done())
    st.pass = { id: (st.last_pass?.id ?? 0) + 1, started_at: iso(now), step: { kind: 'channels' }, runs: 0, rows: 0, statements: 0, ms: 0, seen: [], video_rowid_max: 0 }
    out.started = true
  }
  const pass = st.pass
  out.pass = pass.id
  const x: Ctx = { env, st, out, origin, now }
  const filesBefore = JSON.stringify(st.files)
  try {
    while (st.pass) {
      const step = st.pass.step
      if (out.steps.length && (out.rows + stepRows(step) > SITEMAP.runRows || Date.now() - startedMs > SITEMAP.deadlineMs)) break
      out.steps.push(describe(step))
      const next = step.kind === 'channels' ? await stepChannels(x) : step.kind === 'names' ? await stepNames(x, step.after) : await stepVideos(x, step.after)
      if (next) {
        st.pass.step = next
        continue
      }
      // the pass is done: files no range of it wrote (a range that has no rows any more) go
      const seen = new Set(st.pass.seen)
      for (const name of Object.keys(st.files)) {
        if (seen.has(name)) continue
        await env.SUBS.delete(R2_PREFIX + name)
        delete st.files[name]
        out.deleted.push(name)
      }
      out.finished = true
      const { step: _s, seen: _n, ...rest } = st.pass
      st.last_pass = { ...rest, runs: rest.runs + 1, rows: rest.rows + out.rows, statements: rest.statements + out.statements, ms: rest.ms + (Date.now() - t0),
        finished_at: iso(now + (Date.now() - t0)), urls: urlCounts(st.files), files: Object.keys(st.files).length }
      st.pass = null
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    out.ok = false
    out.error = msg.slice(0, 300)
    if (D1_BUSY.test(msg)) st.last_refusal = iso(now + (Date.now() - t0))
    else st.last_error = `${iso(now + (Date.now() - t0))} ${out.error}`
  }
  if (st.pass) {
    st.pass.runs++
    st.pass.rows += out.rows
    st.pass.statements += out.statements
    st.pass.ms += Date.now() - t0
  }
  // the index lists exactly the files that exist; none yet = no index (/sitemap.xml answers 404)
  if (JSON.stringify(st.files) !== filesBefore) {
    if (Object.keys(st.files).length) await env.SUBS.put(INDEX_OBJECT, indexXml(origin, st.files), { httpMetadata: { contentType: 'application/xml; charset=utf-8' } })
    else await env.SUBS.delete(INDEX_OBJECT)
  }
  done()
  st.last_run = { at: iso(now), ms: out.ms, rows: out.rows, statements: out.statements, slowest_ms: out.slowest_ms, steps: out.steps, wrote: out.wrote, deleted: out.deleted, unchanged: out.unchanged, ...(out.error ? { error: out.error } : {}) }
  await env.RL.put(STATE_KEY, JSON.stringify(st))
  return out
}

/** Cron entry (ai/worker.ts), after the daily update, the home data and the embedding job of the same run. Skips the run
 *  when it is late (they took their time), when one of them met D1 refusing work, or when the daily update found an
 *  earlier run still going. One log line per run that did something. */
export async function scheduledSitemap(env: SitemapEnv, o: { startedMs: number; refused?: boolean; busy?: boolean }): Promise<SitemapRun | undefined> {
  if (!sitemapOn(env)) return undefined // kill switch: no read, no write, no log
  let rep: SitemapRun
  if (Date.now() - o.startedMs > SITEMAP.lateMs) rep = skippedRun('late')
  else if (o.refused) rep = skippedRun('refused')
  else if (o.busy) rep = skippedRun('busy')
  else rep = await runSitemap(env, { startedMs: o.startedMs })
  if (rep.skipped !== 'waiting') console.log(JSON.stringify({ evt: 'sitemap', ...rep }))
  return rep
}
const skippedRun = (why: SitemapRun['skipped']): SitemapRun => ({ ok: true, skipped: why, steps: [], rows: 0, statements: 0, slowest_ms: 0, wrote: [], deleted: [], unchanged: 0, ms: 0 })

/** For POST /admin/ingest?status=1: KV only, no D1. */
export async function sitemapStatus(env: SitemapEnv) {
  const st = await loadState(env.RL)
  const files = Object.values(st.files)
  const lp = st.last_pass
  return {
    enabled: sitemapOn(env),
    origin: siteOrigin(env),
    pass: st.pass
      ? { id: st.pass.id, started_at: st.pass.started_at, at: describe(st.pass.step), runs: st.pass.runs, rows: st.pass.rows,
          ...(st.pass.step.kind === 'videos' && lp?.video_rowid_max ? { videos_done: `${Math.min(100, Math.round((st.pass.step.after / lp.video_rowid_max) * 100))}%` } : {}) }
      : null,
    last_full_pass: lp ?? null,
    next_pass_after: !st.pass && lp ? iso(Date.parse(lp.started_at) + SITEMAP.passEveryMs) : null,
    urls: urlCounts(st.files),
    files: files.length,
    bytes: files.reduce((n, f) => n + f.bytes, 0),
    gz_bytes: files.reduce((n, f) => n + f.gz, 0),
    last_run: st.last_run ?? null,
    last_refusal: st.last_refusal ?? null,
    last_error: st.last_error ?? null,
  }
}

// ---------------------------------------------------------------- serving (src/index.tsx: GET|HEAD /sitemap.xml, /sitemaps/<name>)

/** One stored file, straight from R2: 404 until it exists; a day in caches; conditional requests answer 304; HEAD reads
 *  no body. `key` must be INDEX_OBJECT or R2_PREFIX + a FILE_NAME (the route checks; nothing else can be read). */
export async function serveSitemapObject(bucket: R2Bucket, key: string, req: Request): Promise<Response> {
  const index = key === INDEX_OBJECT
  if (!index && !(key.startsWith(R2_PREFIX) && FILE_NAME.test(key.slice(R2_PREFIX.length)))) return notFoundText()
  const head = req.method === 'HEAD'
  const obj = head ? await bucket.head(key) : await bucket.get(key, { onlyIf: req.headers })
  if (!obj) return notFoundText()
  const headers = new Headers({
    'Content-Type': index ? 'application/xml; charset=utf-8' : 'application/gzip',
    'Cache-Control': 'public, max-age=86400',
    ETag: obj.httpEtag,
    'Last-Modified': obj.uploaded.toUTCString(),
    'X-Robots-Tag': 'noindex',
  })
  // bucket.head() has no body; bucket.get() without one = the request's If-None-Match / If-Modified-Since held
  const body = 'body' in obj ? (obj as R2ObjectBody).body : null
  if (!head && !body) return new Response(null, { status: 304, headers })
  headers.set('Content-Length', String(obj.size))
  return new Response(head ? null : body, { status: 200, headers })
}
const notFoundText = () => new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'X-Robots-Tag': 'noindex' } })
