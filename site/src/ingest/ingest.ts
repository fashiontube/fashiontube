// Daily update, entirely in the Worker: no local pipeline run, no Claude API key. New uploads: long videos, and with INGEST_SHORTS=1 new
// Shorts too (default off: then Shorts in feeds are counted and skipped, exactly as before). Shorts rows already in D1
// (is_short = 1, migration 0006; from the pipeline export: export_d1.py --shorts-only, v2s labels) are refreshed and removed like
// any row by phase 6, without counting toward entity pages or channels.site_videos (both are long-video numbers),
// and never rewritten as long videos.
// New Shorts (INGEST_SHORTS=1) take the long-video path with the rules of export_d1.py --shorts-only: feed entries
// that link to /shorts/ (and UUSH playlist lists when a feed fails), a long candidate the Shorts check calls a Short
// -> staged 'fetch_short' -> videos.list after the refresh phase, only with units beyond what the refresh and long
// videos still need today (refreshReserve) -> not public / not embeddable / channel not on the site / a live or
// upcoming vertical stream -> skipped -> 'label_short' -> labeled with the Shorts prompt (label-shorts.ts,
// prompt_version v2sw, 30 per request, descriptions 300 chars), after the long videos of the same run, under its own
// cap INGEST_SHORTS_LABEL_DAY (both Shorts queues newest staged first) -> com selling / rel 0 -> dropped; rel 1, nsfw -> channel_only -> the row with
// is_short 1, shelf NULL, live_status 'none', label_v v2sw, FTS row, links to EXISTING entity pages only (no pending
// names, no counts), channels.site_videos unchanged. A Short no reply covered after 3 attempts is never listed
// (the export lists only labeled Shorts).
// Off until INGEST_ENABLED=1 (wrangler.jsonc var) and the YOUTUBE_API_KEY secret exist. Each cron run (*/5):
//   1. live      re-check rows that are live, or upcoming and due within 30 min / past schedule (videos.list,
//                ≤ INGEST_LIVE_PER_RUN, each at most every 15 min). Ended -> archive, queued for labeling;
//                still upcoming > 1 day past schedule -> removed.
//   2. discover  YouTube RSS (free, no quota) of due channels, ≤ INGEST_RSS_PER_RUN feeds: the top
//                INGEST_PRIORITY_CHANNELS (featured band first, then score) every INGEST_PRIORITY_MINUTES, every other
//                channel every INGEST_ALL_HOURS. Entries linking to /shorts/ and entries published before INGEST_SINCE
//                (default: meta.exported_at − 7 days) are ignored; ids already in videos or ingest_videos are known.
//                A feed that fails (YouTube RSS has daily 404 spells) falls back to playlistItems.list UULF
//                (1 unit, ≤ 20 per run and INGEST_FALLBACK_UNITS_DAY per PT day, each channel at most every INGEST_ALL_HOURS).
//   3. fetch     videos.list, 50 ids per unit. Rules of pull_videos.py + export_d1.py: not public / not embeddable /
//                channel not on the site (excluded channels are not in D1) -> skipped; a video ≤ 180 s that is not
//                a stream is checked at youtube.com/shorts/<id> (200 = Short -> skipped, 303 = long); live/upcoming
//                -> written now, unlabeled (title says live shopping -> channel-only), labeled after it ends.
//   4. label     Workers AI (INGEST_LABEL_MODEL, deepseek-v4.1-flash), 20 videos per request, the label_v2 system
//                prompt and label_batch.video_line input, temperature 0, reasoning_effort "none". Reply parsing and
//                clean_label are ports (label.ts). Labels -> D1 labels (v2, workers-ai:deepseek-v4.1-flash).
//                A video missing from a reply is retried on a later run, 3 attempts, then written unlabeled.
//   5. write     the D1 row export_d1.py would write (listing rules, shelf, fmt, live_status, facts, FTS row with the
//                same rowid hash, entities + video_entities), embedded_at NULL so the embedding cron picks it up.
//   6. refresh   30-day policy: the oldest-fetched ~1/INGEST_REFRESH_DAYS of videos per PT day (paced over the day,
//                ≤ INGEST_REFRESH_MAX_PER_RUN per run) and channels via videos.list / channels.list. Gone / private /
//                not embeddable -> removed (row, FTS, entity links, vector). Title/description/stats/status updated,
//                no re-label; embedded_at cleared when the embedding text changes. Every run measures how old the
//                oldest stored data is (refreshLag); past REFRESH_ALERT_DAYS the operator is alerted (report.ts).
// Caps: INGEST_YT_UNITS_DAY (YouTube units per PT day; shared GCP project quota), INGEST_LABEL_DAY (videos sent to
// the model per ET day), INGEST_RSS_PER_RUN. Usage lives in D1 ingest_usage; a run stops cleanly at a cap and logs
// one JSON line {evt:"ingest", …}. Admin: POST /admin/ingest (router.ts) with dry=1 = discover + report, no spend.
// Entities: a name with a page gets the link and +1 (listed videos); a new name waits in entity_pending until 2
// listed videos carry it (export --min-entity-count 2), then the page is created. Removals give −1; pages stay.
import { longIndexes } from '../ai/embed-model.ts'
import { buildEmbedText } from '../ai/embed-text.ts'
import { numVar, type AiBindings } from '../ai/types.ts'
import { etDay, VIDEO_ID_RE } from '../lib/format.ts'
import * as L from './label.ts'

export type IngestEnv = AiBindings & {
  YOUTUBE_API_KEY?: string // secret (wrangler secret put YOUTUBE_API_KEY); sent as X-Goog-Api-Key, never logged
  INGEST_ENABLED?: string // "1" = on; anything else = the cron returns at once (kill switch)
  INGEST_YT_UNITS_DAY?: string
  INGEST_LABEL_DAY?: string
  INGEST_RSS_PER_RUN?: string
  INGEST_PRIORITY_CHANNELS?: string
  INGEST_PRIORITY_MINUTES?: string
  INGEST_ALL_HOURS?: string
  INGEST_LABEL_PER_RUN?: string
  INGEST_LIVE_PER_RUN?: string
  INGEST_REFRESH_DAYS?: string
  INGEST_REFRESH_MAX_PER_RUN?: string
  INGEST_FALLBACK_UNITS_DAY?: string
  INGEST_SINCE?: string // ISO date; default meta.exported_at − 7 days
  INGEST_LABEL_MODEL?: string
  INGEST_SHORTS?: string // "1" = new Shorts are fetched, labeled and listed too; anything else = skipped (default)
  INGEST_SHORTS_LABEL_DAY?: string // Shorts sent to the model per ET day (separate from INGEST_LABEL_DAY)
  INGEST_SHORTS_LABEL_PER_RUN?: string
}

export const DEFAULTS = {
  ytUnitsDay: 1500,
  labelDay: 2000,
  rssPerRun: 160, // 300 priority / 3 runs + ~3,600 others / 72 runs ≈ 150 feeds per run
  priorityChannels: 300,
  priorityMinutes: 15,
  allHours: 6,
  labelPerRun: 100, // 5 requests
  livePerRun: 50, // 1 unit
  refreshDays: 25,
  refreshMaxPerRun: 500, // 10 units
  fallbackUnitsDay: 200,
  sinceDays: 7,
  model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
  shortsLabelDay: 1000, // ~700 new Shorts a day from the 3,874 channels
  shortsLabelPerRun: 90, // 3 requests of 30
}
export const MODEL_TAG = 'workers-ai:deepseek-v4.1-flash'
export const PRICE_IN = 0.3 // USD per M tokens (deepseek-v4.1-flash on Workers AI)
export const PRICE_OUT = 1.2
const RSS_CONCURRENCY = 16
const RSS_TIMEOUT_MS = 10_000
const RSS_BREAKER = 12 // this many feed failures and no success in a run = RSS outage: stop polling this run
const LABEL_CONCURRENCY = 3
const LABEL_MAX_TOKENS = 6000 // ~112 output tokens per video × 20 with reasoning off
const LABEL_TIMEOUT_MS = 150_000
const MAX_ATTEMPTS = 3
/** A video's next label attempt waits this long after its last one (index = attempts made). Five minutes apart, three
 *  attempts were used up by a 10-minute Workers AI outage, which wrote the run's long videos unlabeled for good and
 *  dropped its Shorts (label_failed, never listed); now an outage has to last 7 hours to do that. */
export const LABEL_RETRY_AFTER_MS = [0, 3_600_000, 6 * 3_600_000]
const SHORTS_PROBE_MAX_SEC = 180 // Shorts are ≤ 3 min
const SHORTS_PROBES_PER_RUN = 60
const LATER_MAX = 36 // a just-ended stream with duration 0 is fetched again for up to ~3 h (one run = 5 min)
const LIVE_RECHECK_MS = 15 * 60_000 // a row live for hours costs ≤ 96 checks a day (shared 50 per unit)
const FALLBACK_PER_RUN = 20 // playlistItems calls per run when feeds fail (the daily budget is INGEST_FALLBACK_UNITS_DAY)
const LIVE_SOON_MS = 30 * 60_000
const STALE_UPCOMING_MS = 86_400_000
const SHORTS_UNIT_MARGIN = 20 // units kept on top of the refresh's for the rest of the PT day (new long videos, live checks)
// The run's lock: one row of `meta` (no migration), taken by a compare-and-set and held for LOCK_MS. Until 2026-11-26 it
// was a KV key read and then written: two runs that read it at the same time both went on and both added their counters.
const LOCK_KEY = 'ingest:lock'
export const LOCK_MS = 15 * 60_000 // a run that died holds it this long (the KV key's expirationTtl was 900 s)
export const LOCK_SQL = {
  // ?1 key, ?2 {"until": ms, "by": owner}, ?3 now: inserted, or taken over once the holder's time is up; a row comes back
  // only when this run holds the lock (one statement: no other run can take it between a read and a write)
  take: `INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value
    WHERE (CASE WHEN json_valid(meta.value) THEN COALESCE(json_extract(meta.value, '$.until'), 0) ELSE 0 END) < ?3 RETURNING value`,
  // only this run's own lock (one that ran past LOCK_MS may have been taken over)
  free: `DELETE FROM meta WHERE key = ?1 AND value = ?2`,
} as const
/** Take the run's lock: the value to free it with, or null while another run holds it. Throws when D1 cannot be asked. */
export async function takeLock(db: D1Database, by: string, now = Date.now()): Promise<string | null> {
  const value = JSON.stringify({ until: now + LOCK_MS, by })
  const row = await db.prepare(LOCK_SQL.take).bind(LOCK_KEY, value, now).first<{ value: string }>()
  return row?.value === value ? value : null
}
export const freeLock = (db: D1Database, value: string) => db.prepare(LOCK_SQL.free).bind(LOCK_KEY, value).run()
const API = 'https://www.googleapis.com/youtube/v3/'
const BATCH = 50
const DAY_MS = 86_400_000

function config(env: IngestEnv) {
  const n = (v: string | undefined, d: number) => Math.floor(numVar(v, d))
  return {
    enabled: (env.INGEST_ENABLED ?? '').trim() === '1',
    ytUnitsDay: n(env.INGEST_YT_UNITS_DAY, DEFAULTS.ytUnitsDay),
    labelDay: n(env.INGEST_LABEL_DAY, DEFAULTS.labelDay),
    rssPerRun: n(env.INGEST_RSS_PER_RUN, DEFAULTS.rssPerRun),
    priorityChannels: n(env.INGEST_PRIORITY_CHANNELS, DEFAULTS.priorityChannels),
    priorityMinutes: n(env.INGEST_PRIORITY_MINUTES, DEFAULTS.priorityMinutes),
    allHours: n(env.INGEST_ALL_HOURS, DEFAULTS.allHours),
    labelPerRun: n(env.INGEST_LABEL_PER_RUN, DEFAULTS.labelPerRun),
    livePerRun: n(env.INGEST_LIVE_PER_RUN, DEFAULTS.livePerRun),
    refreshDays: Math.max(1, n(env.INGEST_REFRESH_DAYS, DEFAULTS.refreshDays)),
    refreshMaxPerRun: n(env.INGEST_REFRESH_MAX_PER_RUN, DEFAULTS.refreshMaxPerRun),
    fallbackUnitsDay: n(env.INGEST_FALLBACK_UNITS_DAY, DEFAULTS.fallbackUnitsDay),
    since: (env.INGEST_SINCE ?? '').trim(),
    model: (env.INGEST_LABEL_MODEL ?? '').trim() || DEFAULTS.model,
    shorts: (env.INGEST_SHORTS ?? '').trim() === '1',
    shortsLabelDay: n(env.INGEST_SHORTS_LABEL_DAY, DEFAULTS.shortsLabelDay),
    shortsLabelPerRun: n(env.INGEST_SHORTS_LABEL_PER_RUN, DEFAULTS.shortsLabelPerRun),
  }
}
type Cfg = ReturnType<typeof config>

// ---------------------------------------------------------------- small helpers

const iso = (ms = Date.now()) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
export const ptDay = (d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
/** Minutes since midnight America/Los_Angeles (YouTube quota day). */
function ptMinutes(d = new Date()): number {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(d)
  const get = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0)
  return get('hour') * 60 + get('minute')
}
const chunks = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200)
/** Run fn over items, n at a time, in order of start; `stop()` checked before each start. */
async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>, stop?: () => boolean): Promise<(R | undefined)[]> {
  const out: (R | undefined)[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length && !stop?.()) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}
type Row = Record<string, unknown>
const all = async <T = Row>(db: D1Database, sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).all<T>()).results ?? []
const jsonIds = (ids: string[]) => JSON.stringify(ids)
const IN_IDS = '(SELECT value FROM json_each(?1))'

// ---------------------------------------------------------------- usage counters (D1 ingest_usage)

const PT_KINDS = new Set(['yt_units', 'yt_exhausted', 'refreshed', 'refresh_target', 'fallback_units', 'shorts_units'])
/** Per-day Shorts counters (INGEST_SHORTS), ET day except shorts_units (YouTube's PT day, part of yt_units). */
export const SHORTS_KINDS = ['shorts_found', 'shorts_units', 'shorts_skipped', 'shorts_label', 'shorts_ai_in', 'shorts_ai_out',
  'shorts_listed', 'shorts_chonly', 'shorts_dropped', 'shorts_failed'] as const

class Usage {
  private base = new Map<string, number>()
  private delta = new Map<string, number>()
  private fixed = new Map<string, number>()
  readonly pt = ptDay()
  readonly et = etDay()
  private db: D1Database
  constructor(db: D1Database) {
    this.db = db
  }
  day = (kind: string) => (PT_KINDS.has(kind) ? this.pt : this.et)
  async load() {
    for (const r of await all<{ day: string; kind: string; n: number }>(this.db, `SELECT day, kind, n FROM ingest_usage WHERE day IN (?1, ?2)`, this.pt, this.et)) {
      if (r.day === this.day(r.kind)) this.base.set(r.kind, r.n)
    }
  }
  get = (kind: string) => (this.fixed.get(kind) ?? this.base.get(kind) ?? 0) + (this.delta.get(kind) ?? 0)
  has = (kind: string) => this.fixed.has(kind) || this.base.has(kind)
  add(kind: string, n: number) {
    if (n) this.delta.set(kind, (this.delta.get(kind) ?? 0) + n)
  }
  set(kind: string, n: number) {
    this.fixed.set(kind, n)
  }
  async flush() {
    const stmts = [
      ...[...this.delta].map(([k, n]) =>
        this.db.prepare(`INSERT INTO ingest_usage (day, kind, n) VALUES (?1, ?2, ?3) ON CONFLICT(day, kind) DO UPDATE SET n = n + excluded.n`).bind(this.day(k), k, n)),
      ...[...this.fixed].map(([k, n]) =>
        this.db.prepare(`INSERT INTO ingest_usage (day, kind, n) VALUES (?1, ?2, ?3) ON CONFLICT(day, kind) DO UPDATE SET n = excluded.n`).bind(this.day(k), k, n)),
    ]
    if (!stmts.length) return
    await this.db.batch(stmts)
    for (const [k, n] of this.delta) this.base.set(k, (this.base.get(k) ?? 0) + n)
    for (const [k, n] of this.fixed) this.base.set(k, n)
    this.delta.clear()
    this.fixed.clear()
  }
}

// ---------------------------------------------------------------- YouTube Data API (1 unit per call)

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const EXHAUSTED = new Set(['quotaExceeded', 'dailyLimitExceeded'])
/** 403s about one resource, not about the key or the quota: a channel whose upload list cannot be read (the RSS
 *  fallback, playlistItems.list). That call fails; the run's other calls go on. Any other 400 or 403 stops the run's
 *  YouTube calls (a key that no longer works). */
const RESOURCE_403 = new Set(['playlistItemsNotAccessible'])

class YouTube {
  stopped: string | null = null // quota | fatal reason: no more API calls this run
  units = 0
  private key: string | undefined
  private usage: Usage
  private cap: number
  constructor(key: string | undefined, usage: Usage, cap: number) {
    this.key = key
    this.usage = usage
    this.cap = cap
    if (!key) this.stopped = 'no_key'
    else if (usage.get('yt_exhausted')) this.stopped = 'quota_exhausted'
  }
  left = () => (this.stopped ? 0 : Math.max(0, this.cap - this.usage.get('yt_units')))
  private charge() {
    this.units++
    this.usage.add('yt_units', 1)
  }
  /** One GET; null when the call was not made or failed (this.stopped says why when it should not be retried). */
  async get(endpoint: string, params: Record<string, string>): Promise<Json | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.left() < 1) {
        this.stopped ??= 'cap'
        return null
      }
      let resp: Response
      try {
        resp = await fetch(API + endpoint + '?' + new URLSearchParams(params), {
          headers: { 'X-Goog-Api-Key': this.key!, Accept: 'application/json' },
          signal: AbortSignal.timeout(30_000),
        })
      } catch (err) {
        console.error('youtube network', endpoint, errMsg(err)) // no response: not charged
        continue
      }
      this.charge()
      if (resp.ok) return (await resp.json()) as Json
      const body = (await resp.json().catch(() => ({}))) as Json
      const reason: string = body?.error?.errors?.[0]?.reason ?? body?.error?.status ?? ''
      if (resp.status === 403 && EXHAUSTED.has(reason)) {
        this.stopped = 'quota_exhausted'
        this.usage.set('yt_exhausted', 1)
        return null
      }
      if (resp.status === 404) return { items: [], notFound: true }
      const retry = resp.status === 429 || resp.status >= 500 || /rateLimit/i.test(reason)
      console.error('youtube error', endpoint, resp.status, reason)
      if (resp.status === 403 && RESOURCE_403.has(reason)) return null
      if (!retry) {
        if (resp.status === 400 || resp.status === 403) this.stopped = `api_${resp.status}_${reason || 'error'}`
        return null
      }
      await new Promise((r) => setTimeout(r, 1500))
    }
    return null
  }
}

const DUR_RE = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/
/** pull_videos.parse_duration: ISO 8601 duration -> seconds (P0D = 0 for streams). */
export function parseDuration(s: string | null | undefined): number | null {
  const m = s ? DUR_RE.exec(s) : null
  if (!m) return null
  const [, w, d, h, mi, se] = m
  return Number(w ?? 0) * 604800 + Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(mi ?? 0) * 60 + Math.trunc(Number(se ?? 0))
}
const bestThumb = (th: Json | undefined) => {
  for (const k of ['maxres', 'standard', 'high', 'medium', 'default']) if (th?.[k]?.url) return th[k].url as string
  return null
}
const toInt = (v: unknown) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.trunc(Number(v)))
const flag = (v: unknown) => (v == null ? null : v ? 1 : 0)

/** The fields of one videos.list item that pull_videos.apply_details stores (and the label input needs). */
export type ApiVideo = L.VideoFields & {
  tags: string[]
  privacy: string | null
  embeddable: number | null
  live_broadcast: string
  is_live: number
}
export function apiVideo(it: Json): ApiVideo {
  const sn = it.snippet ?? {}
  const cd = it.contentDetails ?? {}
  const st = it.statistics ?? {}
  const ss = it.status ?? {}
  const lsd = it.liveStreamingDetails ?? {}
  const dur = parseDuration(cd.duration)
  const lbc: string = sn.liveBroadcastContent || 'none'
  return {
    video_id: it.id,
    channel_id: sn.channelId,
    title: sn.title ?? null,
    description: sn.description ?? null,
    published_at: sn.publishedAt ?? null,
    duration_sec: dur,
    view_count: toInt(st.viewCount),
    has_caption: cd.caption === 'true' ? 1 : 0,
    thumbnail: bestThumb(sn.thumbnails),
    scheduled_start: lsd.scheduledStartTime ?? null,
    actual_start: lsd.actualStartTime ?? null,
    mfk: flag(ss.madeForKids),
    tags: Array.isArray(sn.tags) ? sn.tags : [],
    privacy: ss.privacyStatus ?? null,
    embeddable: flag(ss.embeddable),
    live_broadcast: lbc,
    is_live: lbc !== 'none' || dur === 0 ? 1 : 0,
  }
}
const statusOf = (v: ApiVideo, now: number) => L.liveStatus({ ...v, list_source: null }, now)

/** videos.list in chunks of 50. `asked` are the ids the reply speaks for: callers treat an asked id without an item
 *  as gone (and delete its row), so an id missing from one reply is asked for once more first, and is left out of
 *  `asked` when that second call fails. One short or broken reply must not delete rows; a later run asks again. */
async function fetchVideos(yt: YouTube, ids: string[]): Promise<{ asked: string[]; items: Map<string, ApiVideo> }[]> {
  const out = []
  const params = (part: string[]) => ({ part: 'snippet,contentDetails,status,statistics,liveStreamingDetails', id: part.join(',') })
  for (const part of chunks(ids, BATCH)) {
    const data = await yt.get('videos', params(part))
    if (!data || data.notFound) break // a failed call or a 404 says nothing about these videos
    const items = new Map<string, ApiVideo>((data.items ?? []).map((it: Json) => [it.id as string, apiVideo(it)]))
    let asked = part
    const missing = part.filter((id) => !items.has(id))
    if (missing.length) {
      const again = await yt.get('videos', params(missing))
      if (!again || again.notFound) asked = part.filter((id) => items.has(id))
      else for (const it of again.items ?? []) items.set(it.id as string, apiVideo(it))
    }
    out.push({ asked, items })
  }
  return out
}

/** youtube.com/shorts/<id>: 200 = a Short, 3xx = a regular video; null = could not tell. Free (not the API). */
async function shortsProbe(id: string): Promise<boolean | null> {
  try {
    const r = await fetch(`https://www.youtube.com/shorts/${id}`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(8000) })
    if (r.status === 200) return true
    if (r.status >= 300 && r.status < 400) return false
  } catch {
    /* unknown */
  }
  return null
}
/** pull_videos.apply_details for the UU playlist: the duration rule when YouTube's own answer is not available. */
const shortByDuration = (v: ApiVideo) =>
  !!v.duration_sec && (v.duration_sec <= 60 || (v.duration_sec <= 180 && `${v.title ?? ''} ${v.description ?? ''}`.toLowerCase().includes('#shorts')))

// ---------------------------------------------------------------- RSS

export type FeedEntry = { video_id: string; published: string | null; short: boolean }

/** YouTube Atom feed -> entries. A Short links to /shorts/<id> instead of /watch?v=<id>. */
export function parseFeed(xml: string): FeedEntry[] {
  const out: FeedEntry[] = []
  for (const m of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/g)) {
    const e = m[1]
    const id = /<yt:videoId>\s*([A-Za-z0-9_-]{11})\s*<\/yt:videoId>/.exec(e)?.[1]
    if (!id) continue
    const href = /<link\b[^>]*\brel=["']alternate["'][^>]*\bhref=["']([^"']+)["']/.exec(e)?.[1]
      ?? /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']alternate["']/.exec(e)?.[1] ?? ''
    const pub = /<published>\s*([^<\s]+)\s*<\/published>/.exec(e)?.[1]
    const t = pub ? Date.parse(pub) : NaN
    out.push({ video_id: id, published: Number.isNaN(t) ? null : iso(t), short: /\/shorts\//.test(href) })
  }
  return out
}

type FeedResult = { ok: true; entries: FeedEntry[] } | { ok: false; status: number }
async function fetchFeed(channelId: string): Promise<FeedResult> {
  try {
    const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`, {
      headers: { Accept: 'application/atom+xml, application/xml;q=0.9, */*;q=0.1', 'User-Agent': 'Mozilla/5.0 (compatible; FashionTube/1.0; +https://fashiontube.org)' },
      signal: AbortSignal.timeout(RSS_TIMEOUT_MS),
    })
    if (!r.ok) return { ok: false, status: r.status }
    return { ok: true, entries: parseFeed(await r.text()) }
  } catch {
    return { ok: false, status: 0 }
  }
}

/** Feed down: the newest long-form uploads from the UULF playlist (no Shorts, no streams), 1 unit. With 'UUSH': the
 *  channel's Shorts (YouTube's own Shorts playlist, what pull_videos.py --shorts lists), 1 unit. */
async function fallbackList(yt: YouTube, channelId: string, max = 15, prefix: 'UULF' | 'UUSH' = 'UULF'): Promise<FeedEntry[] | null> {
  const data = await yt.get('playlistItems', { part: 'contentDetails', playlistId: prefix + channelId.slice(2), maxResults: String(max) })
  if (!data) return null
  return (data.items ?? []).map((it: Json) => ({ video_id: it.contentDetails?.videoId, published: it.contentDetails?.videoPublishedAt ?? null, short: prefix === 'UUSH' }))
    .filter((e: FeedEntry) => typeof e.video_id === 'string')
}

// ---------------------------------------------------------------- report

type LabelStats = { videos: number; requests: number; ok: number; missing: number; failed_requests: number; skipped: number; gave_up: number; in_tok: number; out_tok: number; usd: number }
const newLabelStats = (): LabelStats => ({ videos: 0, requests: 0, ok: 0, missing: 0, failed_requests: 0, skipped: 0, gave_up: 0, in_tok: 0, out_tok: 0, usd: 0 })

/** New Shorts in one run (only on the report when INGEST_SHORTS=1). */
export type ShortsReport = {
  found: number // new Short ids staged: feed /shorts/ entries, UUSH lists, long candidates the Shorts check turned into Shorts
  lists: number // UUSH playlistItems lists that came back (feed failed, or deep)
  fetched: number
  fetch: Record<string, number> // outcome counts: label, skip:<reason>
  reserve: number // YouTube units kept back for the refresh and long videos when this run fetched Shorts
  units: number // YouTube units spent on Shorts this run (videos.list + UUSH lists)
  label: LabelStats // label.skipped = dropped by the label (com selling / rel 0); gave_up = never listed
  written: number // rows written (channel_only included)
  channel_only: number
  linked: number // links to existing entity pages
  labeled_today: number
}
const newShortsReport = (): ShortsReport => ({ found: 0, lists: 0, fetched: 0, fetch: {}, reserve: 0, units: 0, label: newLabelStats(),
  written: 0, channel_only: 0, linked: 0, labeled_today: 0 })

export type IngestReport = {
  ok: boolean
  source: 'cron' | 'admin'
  dry: boolean
  skipped?: 'disabled' | 'busy'
  error?: string
  stopped?: string // why YouTube calls stopped early (cap, quota_exhausted, no_key, api_…)
  caps_hit?: string[] // daily caps reached this run: yt_units, label_videos, fallback_units, shorts_label
  since: string
  rss: { due: number; tried: number; ok: number; failed: number; aborted: boolean; fallback: number; shorts: number; old: number }
  discovered: number // new ids from feeds this run
  fetched: number
  fetch: Record<string, number> // outcome counts: label, live, skip:<reason>, later
  live: { checked: number; ended: number; removed: number; topic?: number; hidden?: number }
  label: { videos: number; requests: number; ok: number; missing: number; failed_requests: number; skipped: number; gave_up: number; in_tok: number; out_tok: number; usd: number }
  written: number // rows written to videos (labeled or final unlabeled)
  removed: number
  entities: { linked: number; pending: number; created: number }
  /** oldest / age_days: how far behind the refresh is (refreshLag; null when unknown), for the refresh_behind alert */
  refresh: { videos: number; changed: number; removed: number; channels: number; target: number; today: number; oldest: string | null; age_days: number | null }
  units: { run: number; today: number; cap: number }
  labeled_today: number
  ms: number
  channels?: { channel_id: string; priority: boolean; ok: boolean; status?: number; entries: number; new: string[] }[]
  shorts?: ShortsReport // INGEST_SHORTS=1 only
}

export function newReport(source: 'cron' | 'admin', dry: boolean): IngestReport {
  return {
    ok: true, source, dry, since: '',
    rss: { due: 0, tried: 0, ok: 0, failed: 0, aborted: false, fallback: 0, shorts: 0, old: 0 },
    discovered: 0, fetched: 0, fetch: {}, live: { checked: 0, ended: 0, removed: 0 },
    label: { videos: 0, requests: 0, ok: 0, missing: 0, failed_requests: 0, skipped: 0, gave_up: 0, in_tok: 0, out_tok: 0, usd: 0 },
    written: 0, removed: 0, entities: { linked: 0, pending: 0, created: 0 },
    refresh: { videos: 0, changed: 0, removed: 0, channels: 0, target: 0, today: 0, oldest: null, age_days: null },
    units: { run: 0, today: 0, cap: 0 }, labeled_today: 0, ms: 0,
  }
}
const tally = (o: Record<string, number>, k: string, n = 1) => (o[k] = (o[k] ?? 0) + n)

// ---------------------------------------------------------------- D1: channels, staging

type Chan = { channel_id: string; name: string | null; tier: string | null; band_rank: number; region: string | null; language: string | null }
async function loadChannels(db: D1Database, ids: string[]): Promise<Map<string, Chan>> {
  const uniq = [...new Set(ids)]
  if (!uniq.length) return new Map()
  const rows = await all<Chan>(db, `SELECT channel_id, name, tier, band_rank, region, language FROM channels WHERE channel_id IN ${IN_IDS}`, jsonIds(uniq))
  return new Map(rows.map((r) => [r.channel_id, r]))
}

type Staged = { video_id: string; channel_id: string; state: string; reason: string | null; attempts: number; data: string | null }
function stageStmt(db: D1Database, rows: Staged[]) {
  const now = iso()
  return db.prepare(`INSERT INTO ingest_videos (video_id, channel_id, state, reason, attempts, data, created_at, updated_at)
    SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'),
      json_extract(value, '$[4]'), json_extract(value, '$[5]'), ?2, ?2 FROM json_each(?1) WHERE true
    ON CONFLICT(video_id) DO UPDATE SET channel_id = excluded.channel_id, state = excluded.state, reason = excluded.reason,
      attempts = excluded.attempts, data = excluded.data, updated_at = excluded.updated_at
    WHERE ingest_videos.state <> '${TAKEDOWN}' OR excluded.state = '${TAKEDOWN}'`)
    .bind(JSON.stringify(rows.map((r) => [r.video_id, r.channel_id, r.state, r.reason, r.attempts, r.data])), now)
}
const unstageStmt = (db: D1Database, ids: string[]) => db.prepare(`DELETE FROM ingest_videos WHERE video_id IN ${IN_IDS} AND state <> '${TAKEDOWN}'`).bind(jsonIds(ids))
const skipRow = (v: { video_id: string; channel_id: string }, reason: string, state = 'skip'): Staged => ({ ...v, state, reason, attempts: 0, data: null })

// ---------------------------------------------------------------- takedowns (a rights holder's removal request)
// A taken-down video keeps a staging row in state 'takedown' for good (no migration: ingest_videos as it is). Every way
// back onto the site checks it:
//   discovery (RSS, playlistItems fallback, deep)  a staged id is never "fresh" (phaseDiscover NOT EXISTS ingest_videos)
//   fetch / label / Shorts phases                  read staging rows by their own states only ('fetch', 'label', ...)
//   live re-check, 30-day refresh, live topic      UPDATE rows already in videos: a removed row is not there
//   any write of a row                             writeVideos / writeShorts drop taken-down ids first (takenDown)
//   staging writes                                 stageStmt never overwrites a takedown row, unstageStmt never deletes one
//   the 04:00 prune                                deletes state 'skip' only
//   the pipeline export (pipeline/export_d1.py)    its INSERTs into videos, video_fts and video_entities skip these ids
// Lifting one: DELETE FROM ingest_videos WHERE video_id = '…' AND state = 'takedown' (the next feed poll finds it again
// only while it is still in the channel's 15-entry feed).
export const TAKEDOWN = 'takedown'

/** The ids among these that were taken down (primary-key reads). */
export async function takenDown(db: D1Database, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set()
  const rows = await all<{ video_id: string }>(db, `SELECT video_id FROM ingest_videos WHERE video_id IN ${IN_IDS} AND state = '${TAKEDOWN}'`, jsonIds(ids))
  return new Set(rows.map((r) => r.video_id))
}

export type TakedownItem = {
  video_id: string
  channel_id: string | null
  title: string | null
  is_short: boolean | null
  /** a row in videos now (it is what gets removed) */
  on_site: boolean
  /** its staging row before this call: "state:reason", or null */
  staged: string | null
  /** entity pages it is linked to (each loses 1 from its count when the video is listed and long) */
  names: string[]
}
export type TakedownReport = { dry: boolean; items: TakedownItem[]; removed: number; blocked: number }

/** Take videos down for good: removeVideos (row, FTS, entity links and counts, channel count, vectors) and a staging
 *  row in state 'takedown' that no ingest path or export overwrites. dry = the report only, nothing written. Ids that
 *  are not on the site are blocked all the same (channel_id from their staging row, else ''). */
export async function takedownVideos(env: IngestEnv, ids: string[], o: { dry: boolean }): Promise<TakedownReport> {
  const db = env.DB
  const uniq = [...new Set(ids)].filter((id) => VIDEO_ID_RE.test(id))
  if (!uniq.length) return { dry: o.dry, items: [], removed: 0, blocked: 0 }
  const [rows, staged, links] = await Promise.all([
    all<{ video_id: string; channel_id: string; title: string | null; is_short: number }>(db,
      `SELECT video_id, channel_id, title, is_short FROM videos WHERE video_id IN ${IN_IDS}`, jsonIds(uniq)),
    all<{ video_id: string; channel_id: string; state: string; reason: string | null }>(db,
      `SELECT video_id, channel_id, state, reason FROM ingest_videos WHERE video_id IN ${IN_IDS}`, jsonIds(uniq)),
    all<{ video_id: string; slug: string }>(db, `SELECT video_id, slug FROM video_entities WHERE video_id IN ${IN_IDS} ORDER BY slug`, jsonIds(uniq)),
  ])
  const byRow = new Map(rows.map((r) => [r.video_id, r]))
  const byStage = new Map(staged.map((r) => [r.video_id, r]))
  const items: TakedownItem[] = uniq.map((id) => {
    const r = byRow.get(id)
    const s = byStage.get(id)
    return {
      video_id: id,
      channel_id: r?.channel_id ?? s?.channel_id ?? null,
      title: r?.title ?? null,
      is_short: r ? !!r.is_short : null,
      on_site: !!r,
      staged: s ? `${s.state}${s.reason ? `:${s.reason}` : ''}` : null,
      names: links.filter((l) => l.video_id === id).map((l) => l.slug),
    }
  })
  if (o.dry) return { dry: true, items, removed: 0, blocked: 0 }
  const rep = newReport('admin', false)
  const removed = await removeVideos(env, items.map((i) => ({ video_id: i.video_id, channel_id: i.channel_id ?? '' })), TAKEDOWN, rep, TAKEDOWN)
  return { dry: false, items, removed, blocked: (await takenDown(db, uniq)).size }
}

// ---------------------------------------------------------------- D1: entities (incremental export_d1 rules)

type Link = { slug: string; video_id: string; type: string; name: string; role: string | null; listed: number }

/** Collects entity changes in memory, then emits one ordered list of statements. */
class EntityWork {
  private ents = new Map<string, L.EntityRow | null>() // slug -> page, null = no page
  private dirty = new Set<string>()
  private detached = new Set<string>()
  private veInsert: Link[] = []
  private pendingInsert: Link[] = []
  private promoted = new Set<string>()
  stats = { linked: 0, pending: 0, created: 0 }
  private db: D1Database
  constructor(db: D1Database) {
    this.db = db
  }

  private async load(slugs: string[]) {
    const need = [...new Set(slugs)].filter((s) => !this.ents.has(s))
    for (const part of chunks(need, 500)) {
      const rows = await all<L.EntityRow>(this.db, `SELECT slug, type, name, count, facets FROM entities WHERE slug IN ${IN_IDS}`, jsonIds(part))
      const got = new Map(rows.map((r) => [r.slug, r]))
      for (const s of part) this.ents.set(s, got.get(s) ?? null)
    }
  }
  private adjust(slug: string, x: { type: string; role: string | null }, by: 1 | -1) {
    const e = this.ents.get(slug)
    if (!e) return
    this.ents.set(slug, L.adjustEntity(e, x, by))
    this.dirty.add(slug)
  }

  /** Unlink videos (removal, or before re-writing them): −1 on pages for listed videos, links and pending rows go. */
  async detach(videoIds: string[]) {
    if (!videoIds.length) return
    for (const id of videoIds) this.detached.add(id)
    const rows = await all<{ slug: string; type: string | null; role: string | null; channel_only: number; is_short: number }>(this.db,
      `SELECT ve.slug, ve.type, ve.role, v.channel_only, v.is_short FROM video_entities ve JOIN videos v ON v.video_id = ve.video_id
       WHERE ve.video_id IN ${IN_IDS}`, jsonIds(videoIds))
    await this.load(rows.map((r) => r.slug))
    // channel-only videos and Shorts never counted toward a page (export_d1.py), so their removal does not count either
    for (const r of rows) if (!r.channel_only && !r.is_short) this.adjust(r.slug, { type: r.type ?? this.ents.get(r.slug)?.type ?? '', role: r.role }, -1)
  }

  /** Link the names of written videos (export_d1: per-video slug dedupe; channel-only videos link but do not count). */
  async attach(videos: { video_id: string; listed: boolean; rows: L.VideoEntityRow[] }[]) {
    const links: Link[] = videos.flatMap((v) => v.rows.map((r) => ({ ...r, video_id: v.video_id, listed: v.listed ? 1 : 0 })))
    if (!links.length) return
    await this.load(links.map((l) => l.slug))
    const fresh = new Map<string, Link[]>() // slugs without a page
    for (const l of links) {
      if (this.ents.get(l.slug)) {
        this.veInsert.push(l)
        this.stats.linked++
        if (l.listed) this.adjust(l.slug, l, 1)
      } else {
        const a = fresh.get(l.slug) ?? []
        a.push(l)
        fresh.set(l.slug, a)
      }
    }
    if (!fresh.size) return
    const earlier = new Map<string, Link[]>()
    for (const part of chunks([...fresh.keys()], 500)) {
      for (const r of await all<Link>(this.db, `SELECT slug, video_id, type, name, role, listed FROM entity_pending WHERE slug IN ${IN_IDS} ORDER BY at`, jsonIds(part))) {
        if (this.detached.has(r.video_id)) continue
        const a = earlier.get(r.slug) ?? []
        a.push(r)
        earlier.set(r.slug, a)
      }
    }
    for (const [slug, now] of fresh) {
      const ids = new Set(now.map((l) => l.video_id))
      const rows = [...(earlier.get(slug) ?? []).filter((r) => !ids.has(r.video_id)), ...now]
      const listed = rows.filter((r) => r.listed)
      if (listed.length >= L.MIN_ENTITY_COUNT) {
        const e = L.newEntity(slug, listed)
        this.ents.set(slug, e)
        this.dirty.add(slug)
        this.promoted.add(slug)
        this.veInsert.push(...rows)
        this.stats.created++
        this.stats.linked += now.length
      } else {
        this.pendingInsert.push(...now)
        this.stats.pending += now.length
      }
    }
  }

  /** Shorts (export_d1.short_links_sql): only names that already have a page are linked. No page = no link and no
   *  pending row, and never a count: Shorts make and grow no pages. */
  async linkExisting(videos: { video_id: string; rows: L.VideoEntityRow[] }[]) {
    const links: Link[] = videos.flatMap((v) => v.rows.map((r) => ({ ...r, video_id: v.video_id, listed: 0 })))
    if (!links.length) return
    await this.load(links.map((l) => l.slug))
    for (const l of links) {
      if (!this.ents.get(l.slug)) continue
      this.veInsert.push(l)
      this.stats.linked++
    }
  }

  statements(): D1PreparedStatement[] {
    const db = this.db
    const out: D1PreparedStatement[] = []
    const det = [...this.detached]
    if (det.length) {
      out.push(db.prepare(`DELETE FROM video_entities WHERE video_id IN ${IN_IDS}`).bind(jsonIds(det)))
      out.push(db.prepare(`DELETE FROM entity_pending WHERE video_id IN ${IN_IDS}`).bind(jsonIds(det)))
    }
    if (this.promoted.size) out.push(db.prepare(`DELETE FROM entity_pending WHERE slug IN ${IN_IDS}`).bind(jsonIds([...this.promoted])))
    const ents = [...this.dirty].map((s) => this.ents.get(s)).filter((e): e is L.EntityRow => !!e)
    if (ents.length) {
      out.push(db.prepare(`INSERT OR REPLACE INTO entities (slug, type, name, count, facets)
        SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'),
          json_extract(value, '$[4]') FROM json_each(?1)`).bind(JSON.stringify(ents.map((e) => [e.slug, e.type, e.name, e.count, e.facets]))))
    }
    if (this.veInsert.length) {
      out.push(db.prepare(`INSERT OR REPLACE INTO video_entities (slug, video_id, type, role)
        SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]')
        FROM json_each(?1)`).bind(JSON.stringify(this.veInsert.map((l) => [l.slug, l.video_id, l.type, l.role]))))
    }
    if (this.pendingInsert.length) {
      out.push(db.prepare(`INSERT OR REPLACE INTO entity_pending (slug, video_id, type, name, role, listed, at)
        SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'),
          json_extract(value, '$[4]'), json_extract(value, '$[5]'), ?2 FROM json_each(?1)`)
        .bind(JSON.stringify(this.pendingInsert.map((l) => [l.slug, l.video_id, l.type, l.name, l.role, l.listed])), iso()))
    }
    return out
  }
}

// ---------------------------------------------------------------- D1: write / remove videos

const VCOLS = ['video_id', 'channel_id', 'title', 'description', 'published_at', 'duration_sec', 'view_count', 'has_caption',
  'thumbnail', 'tier', 'band_rank', 'content_type', 'is_commercial', 'fashion_relevance', 'evergreen', 'quality', 'summary_en',
  'summary_zh', 'sub_langs', 'live_status', 'scheduled_start', 'actual_start', 'label_v', 'channel_only', 'reup', 'cats', 'shelf',
  'facts', 'mfk', 'fetched_at'] as const
// export_d1 upsert: keeps embedded_at unless the embedding text inputs changed; keeps sub_langs it does not know
const UPSERT_SET = `ON CONFLICT(video_id) DO UPDATE SET ${VCOLS.filter((c) => c !== 'video_id')
    .map((c) => (c === 'sub_langs' ? 'sub_langs = COALESCE(excluded.sub_langs, videos.sub_langs)' : `${c} = excluded.${c}`)).join(', ')},
    embedded_at = CASE WHEN videos.facts IS excluded.facts AND videos.title IS excluded.title
      AND videos.description IS excluded.description THEN videos.embedded_at ELSE NULL END`
const UPSERT_VIDEOS = `INSERT INTO videos (${VCOLS.join(', ')})
  SELECT ${VCOLS.map((c) => `json_extract(value, '$.${c}')`).join(', ')} FROM json_each(?1) WHERE true
  ${UPSERT_SET}`
// Shorts: the same row plus is_short = 1 (export_d1 SCOLS); a row already there keeps its is_short (always 1: a Short
// can only meet a row the pipeline export (export_d1.py) wrote for the same Short)
const SCOLS = [...VCOLS, 'is_short'] as const
const UPSERT_SHORTS = `INSERT INTO videos (${SCOLS.join(', ')})
  SELECT ${SCOLS.map((c) => `json_extract(value, '$.${c}')`).join(', ')} FROM json_each(?1) WHERE true
  ${UPSERT_SET}`
const FTS_UPSERT = `INSERT OR REPLACE INTO video_fts (rowid, video_id, title, description, summary_en, summary_zh)
  SELECT CAST(json_extract(value, '$[0]') AS INTEGER), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
    json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]') FROM json_each(?1)`
const SITE_VIDEOS = `UPDATE channels SET site_videos = MAX(0, site_videos + j.n)
  FROM (SELECT json_extract(value, '$[0]') AS cid, json_extract(value, '$[1]') AS n FROM json_each(?1)) AS j
  WHERE channels.channel_id = j.cid`

type Final = { row: L.VideoRow & { fetched_at: string }; entities: L.VideoEntityRow[] }

/** The last guard before a row is written: taken-down ids never reach videos (whatever path staged them). */
async function withoutTakedowns(db: D1Database, items: Final[]): Promise<Final[]> {
  if (!items.length) return items
  const gone = await takenDown(db, items.map((i) => i.row.video_id))
  return gone.size ? items.filter((i) => !gone.has(i.row.video_id)) : items
}

/** Write finished rows (labeled, or unlabeled live / label-failed) the way export_d1 would, entities included. */
export async function writeVideos(db: D1Database, items: Final[], rep: IngestReport, extra: D1PreparedStatement[] = []) {
  items = await withoutTakedowns(db, items)
  if (!items.length) {
    if (extra.length) await db.batch(extra)
    return
  }
  const ids = items.map((i) => i.row.video_id)
  const known = await all<{ video_id: string; is_short: number }>(db, `SELECT video_id, is_short FROM videos WHERE video_id IN ${IN_IDS}`, jsonIds(ids))
  const existing = new Set(known.map((r) => r.video_id))
  // a Short already in D1 (pipeline export) stays a Short: the upsert does not touch is_short, and it never counts on pages
  const shorts = new Set(known.filter((r) => r.is_short).map((r) => r.video_id))
  const ew = new EntityWork(db)
  await ew.detach([...existing])
  await ew.attach(items.map((i) => ({ video_id: i.row.video_id, listed: !i.row.channel_only && !shorts.has(i.row.video_id), rows: i.entities })))
  const perChannel = new Map<string, number>()
  for (const i of items) if (!existing.has(i.row.video_id)) perChannel.set(i.row.channel_id, (perChannel.get(i.row.channel_id) ?? 0) + 1)
  const stmts = [
    db.prepare(UPSERT_VIDEOS).bind(JSON.stringify(items.map((i) => i.row))),
    db.prepare(FTS_UPSERT).bind(JSON.stringify(items.map((i) => L.ftsRow(i.row.video_id, i.row.title, i.row.description, i.row.facts)))),
    ...ew.statements(),
    ...(perChannel.size ? [db.prepare(SITE_VIDEOS).bind(JSON.stringify([...perChannel]))] : []),
    ...extra,
  ]
  await db.batch(stmts)
  rep.written += items.length
  rep.entities.linked += ew.stats.linked
  rep.entities.pending += ew.stats.pending
  rep.entities.created += ew.stats.created
}

/** Write labeled Shorts the way export_d1.py --shorts-only does: is_short 1, links to existing entity pages only (a row
 *  already there loses its old links first), no pending names, no entity counts, no channels.site_videos. */
export async function writeShorts(db: D1Database, items: Final[], rep: IngestReport, extra: D1PreparedStatement[] = []) {
  items = await withoutTakedowns(db, items)
  if (!items.length) {
    if (extra.length) await db.batch(extra)
    return
  }
  const ids = items.map((i) => i.row.video_id)
  const known = await all<{ video_id: string }>(db, `SELECT video_id FROM videos WHERE video_id IN ${IN_IDS}`, jsonIds(ids))
  const ew = new EntityWork(db)
  await ew.detach(known.map((r) => r.video_id)) // Shorts never counted: this only drops links (and pending rows)
  await ew.linkExisting(items.map((i) => ({ video_id: i.row.video_id, rows: i.entities })))
  await db.batch([
    db.prepare(UPSERT_SHORTS).bind(JSON.stringify(items.map((i) => ({ ...i.row, is_short: 1 })))),
    db.prepare(FTS_UPSERT).bind(JSON.stringify(items.map((i) => L.ftsRow(i.row.video_id, i.row.title, i.row.description, i.row.facts)))),
    ...ew.statements(),
    ...extra,
  ])
  if (!rep.shorts) return
  rep.shorts.written += items.length
  rep.shorts.channel_only += items.filter((i) => i.row.channel_only).length
  rep.shorts.linked += ew.stats.linked
}

/** Take videos off the site: row, FTS row, entity links (−1 on pages), pending names, channel count, vectors. */
export async function removeVideos(env: IngestEnv, vids: { video_id: string; channel_id: string }[], reason: string, rep: IngestReport, state = 'skip') {
  if (!vids.length) return 0
  const db = env.DB
  const ids = vids.map((v) => v.video_id)
  const rows = await all<{ video_id: string; channel_id: string; is_short: number }>(db,
    `SELECT video_id, channel_id, is_short FROM videos WHERE video_id IN ${IN_IDS}`, jsonIds(ids))
  const ew = new EntityWork(db)
  await ew.detach(rows.map((r) => r.video_id))
  const perChannel = new Map<string, number>()
  for (const r of rows) if (!r.is_short) perChannel.set(r.channel_id, (perChannel.get(r.channel_id) ?? 0) - 1) // site_videos counts long videos
  const stmts = [
    ...ew.statements(),
    db.prepare(`DELETE FROM video_fts WHERE rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?1))`).bind(JSON.stringify(rows.map((r) => L.ftsRowid(r.video_id)))),
    db.prepare(`DELETE FROM videos WHERE video_id IN ${IN_IDS}`).bind(jsonIds(rows.map((r) => r.video_id))),
    ...(perChannel.size ? [db.prepare(SITE_VIDEOS).bind(JSON.stringify([...perChannel]))] : []),
    stageStmt(db, vids.map((v) => skipRow(v, reason, state))),
  ]
  await db.batch(stmts)
  // vectors: a long video leaves every bound long-video index (VEC_G256 = g256 today; src/ai/embed-model.ts),
  // whatever embedded_at says: while the embedding model is being switched a row reset to NULL still has its vector in
  // the old index, and a new one may be in the new index only. Deleting an id an index does not hold is a no-op. Shorts
  // leave VEC_SHORTS (AI_EMBED_SHORTS, src/ai/embed.ts) the same way.
  const longIds = rows.filter((r) => !r.is_short).map((r) => r.video_id)
  const shortIds = rows.filter((r) => r.is_short).map((r) => r.video_id)
  let dropVectors = true
  if (dropVectors) {
    if (longIds.length) for (const ix of longIndexes(env)) await ix.deleteByIds(longIds).catch((err) => console.error('ingest vec delete', errMsg(err)))
    if (shortIds.length && env.VEC_SHORTS) await env.VEC_SHORTS.deleteByIds(shortIds).catch((err) => console.error('ingest vec delete shorts', errMsg(err)))
  }
  rep.removed += rows.length
  return rows.length
}

/** The final row for a fetched video (status = export live_status) with an optional label view. */
export function finalRow(v: ApiVideo, ch: Chan, lv: L.LabelView, status: string, now: string): Final {
  const view = { ...lv }
  if ((status === 'live' || status === 'upcoming') && !lv.pv && L.LIVE_SHOP_RE.test(v.title ?? '')) view.channel_only = 1
  return {
    row: { ...L.videoRow(v, { tier: ch.tier, band_rank: ch.band_rank ?? 3 }, view, status), fetched_at: now },
    entities: L.videoEntityRows(view.entities),
  }
}

/** The final row for a labeled Short (lv = L.shortView, not skipped): export_d1 real_shorts + video_values with
 *  live_status 'none' (a finished vertical stream included) and shelf NULL; is_short is added by writeShorts. */
export function shortRow(v: ApiVideo, ch: Chan, lv: L.LabelView, now: string): Final {
  return {
    row: { ...L.videoRow(v, { tier: ch.tier, band_rank: ch.band_rank ?? 3 }, { ...lv, shelf: null }, 'none'), fetched_at: now },
    entities: L.videoEntityRows(lv.entities),
  }
}

/** What happens to a fetched Short candidate: 'label', or 'skip:<reason>' (export_d1.real_shorts: public, embeddable,
 *  channel on the site, not a live / upcoming / still-processing stream; label_batch: a duration). */
export function shortOutcome(v: ApiVideo | undefined, channelKnown: boolean, nowMs: number): string {
  if (!v) return 'skip:missing'
  if (v.privacy !== 'public') return 'skip:private'
  if (v.embeddable === 0) return 'skip:not_embeddable'
  if (!channelKnown) return 'skip:channel'
  const status = statusOf(v, nowMs)
  if (status !== 'none' && status !== 'archive') return 'skip:short_live'
  if (!((v.duration_sec ?? 0) > 0)) return 'skip:no_duration'
  return 'label'
}

// ---------------------------------------------------------------- phase 1: live re-check

type LiveRow = { video_id: string; channel_id: string; label_v: string | null; channel_only: number; scheduled_start: string | null;
  published_at: string | null; title: string | null; description: string | null; facts: string | null; tier: string | null;
  summary_en: string | null; summary_zh: string | null; channel_name: string | null; live_status: string }

const SET_FETCHED = `UPDATE videos SET title = j.title, description = j.description, published_at = COALESCE(j.published_at, videos.published_at),
    duration_sec = j.duration_sec, view_count = j.view_count, has_caption = j.has_caption, thumbnail = COALESCE(j.thumbnail, videos.thumbnail),
    mfk = COALESCE(j.mfk, videos.mfk), live_status = COALESCE(j.live_status, videos.live_status),
    scheduled_start = j.scheduled_start, actual_start = j.actual_start, channel_only = COALESCE(j.channel_only, videos.channel_only),
    fetched_at = j.fetched_at, embedded_at = CASE WHEN j.reembed = 1 THEN NULL ELSE videos.embedded_at END
  FROM (SELECT ${['video_id', 'title', 'description', 'published_at', 'duration_sec', 'view_count', 'has_caption', 'thumbnail', 'mfk',
    'live_status', 'scheduled_start', 'actual_start', 'channel_only', 'fetched_at', 'reembed'].map((c) => `json_extract(value, '$.${c}') AS ${c}`).join(', ')}
    FROM json_each(?1)) AS j
  WHERE videos.video_id = j.video_id`

/** Refresh/live update for one existing row: new API fields, FTS row when its text changed, re-embed flag. */
function updateFor(old: LiveRow, v: ApiVideo, now: string, liveStatus: string | null, channelOnly: number | null) {
  const desc = L.cpSlice(v.description ?? '', L.DESC_MAX)
  const src = { channel_name: old.channel_name, tier: old.tier, summary_en: old.summary_en, summary_zh: old.summary_zh, facts: old.facts }
  const reembed = buildEmbedText({ ...src, title: old.title, description: old.description }) !== buildEmbedText({ ...src, title: v.title, description: desc })
  const oldFts = L.ftsRow(old.video_id, old.title, old.description, old.facts, old.summary_en, old.summary_zh)
  const newFts = L.ftsRow(old.video_id, v.title, desc, old.facts, old.summary_en, old.summary_zh)
  return {
    upd: { video_id: old.video_id, title: v.title, description: desc, published_at: v.published_at, duration_sec: v.duration_sec,
      view_count: v.view_count, has_caption: v.has_caption, thumbnail: v.thumbnail, mfk: v.mfk, live_status: liveStatus,
      scheduled_start: v.scheduled_start, actual_start: v.actual_start, channel_only: channelOnly, fetched_at: now, reembed: reembed ? 1 : 0 },
    fts: oldFts[2] !== newFts[2] || oldFts[3] !== newFts[3] ? newFts : null,
    changed: reembed || old.title !== v.title || (old.description ?? '') !== desc,
  }
}

const OLD_COLS = `v.video_id, v.channel_id, v.label_v, v.channel_only, v.scheduled_start, v.published_at, v.title, v.description, v.facts, v.tier,
  v.summary_en, v.summary_zh, v.live_status, c.name AS channel_name`

async function phaseLive(env: IngestEnv, cfg: Cfg, yt: YouTube, rep: IngestReport) {
  if (cfg.livePerRun <= 0 || yt.left() < 1) return
  const db = env.DB
  const nowMs = Date.now()
  const rows = await all<LiveRow>(db, `SELECT ${OLD_COLS} FROM (SELECT * FROM videos WHERE live_status IN ('live', 'upcoming')
      AND COALESCE(scheduled_start, published_at) <= ?1 AND (fetched_at IS NULL OR fetched_at < ?2)
      ORDER BY fetched_at LIMIT ?3) v LEFT JOIN channels c ON c.channel_id = v.channel_id`,
  iso(nowMs + LIVE_SOON_MS), iso(nowMs - LIVE_RECHECK_MS), cfg.livePerRun)
  if (!rows.length) return
  const res = await fetchVideos(yt, rows.map((r) => r.video_id))
  const now = iso(nowMs)
  const upd: ReturnType<typeof updateFor>[] = []
  const gone: Record<string, LiveRow[]> = {}
  const toLabel: Staged[] = []
  const toLive: Staged[] = []
  const byId = new Map(rows.map((r) => [r.video_id, r]))
  for (const { asked, items } of res) {
    for (const id of asked) {
      const old = byId.get(id)!
      const v = items.get(id)
      rep.live.checked++
      const why = !v ? 'gone' : v.privacy !== 'public' ? 'private' : v.embeddable === 0 ? 'not_embeddable' : null
      if (why) {
        ;(gone[why] ??= []).push(old)
        continue
      }
      const status = statusOf(v!, nowMs)
      if (status === 'upcoming' && Date.parse(v!.scheduled_start ?? v!.published_at ?? '') < nowMs - STALE_UPCOMING_MS) {
        ;(gone.stale_upcoming ??= []).push(old)
        continue
      }
      if (status === null) {
        upd.push(updateFor(old, v!, now, null, null)) // ended, still processing: look again in 15 min
        continue
      }
      const live = status === 'live' || status === 'upcoming'
      // unlabeled: a shopping title hides a live/upcoming stream; otherwise what phaseLiveTopic decided stays (null = keep)
      // until the label of the ended stream writes its own value
      const channelOnly = !old.label_v && live && L.LIVE_SHOP_RE.test(v!.title ?? '') ? 1 : null
      upd.push(updateFor(old, v!, now, status, channelOnly))
      if (!live && !old.label_v) {
        rep.live.ended++
        const ok = (v!.duration_sec ?? 0) > 0
        toLabel.push({ video_id: id, channel_id: old.channel_id, state: ok ? 'label' : 'skip', reason: ok ? null : 'no_duration', attempts: 0, data: JSON.stringify({ ...v, status, fetched_at: now }) })
      } else if (live) toLive.push({ video_id: id, channel_id: old.channel_id, state: 'live', reason: null, attempts: 0, data: null })
    }
  }
  const stmts: D1PreparedStatement[] = []
  if (upd.length) stmts.push(db.prepare(SET_FETCHED).bind(JSON.stringify(upd.map((u) => u.upd))))
  const fts = upd.map((u) => u.fts).filter((f) => f)
  if (fts.length) stmts.push(db.prepare(FTS_UPSERT).bind(JSON.stringify(fts)))
  if (toLabel.length || toLive.length) stmts.push(stageStmt(db, [...toLabel, ...toLive]))
  if (stmts.length) await db.batch(stmts)
  for (const [why, list] of Object.entries(gone)) rep.live.removed += await removeVideos(env, list, why, rep)
}

// ---------------------------------------------------------------- phase 1b: live topic check

// A live or upcoming stream has no label until it ends (the label needs the finished video), so the Live shelf and
// /live used to show every stream of a listed channel, whatever it was about (seen 12-11: a fashion documentary
// channel's premieres about Coca-Cola advertising on the home page). Here each one is asked once, by title and
// description, whether it is about fashion at all: rel on the label's scale goes to fashion_relevance, and rel <= 1
// makes it channel-only (off the Live shelf, /live and the feeds; still on its channel page and in search). The label
// written when the stream ends replaces both. A row the model did not answer stays NULL and is asked again next run.
const LIVE_TOPIC_PER_RUN = 20
const LIVE_TOPIC_DAY = 300 // rows a day (ingest_usage live_topic); a normal day has a few dozen new streams
const LIVE_TOPIC_DESC = 500
export const LIVE_TOPIC_SYSTEM = `You check scheduled and live YouTube streams for a fashion video site. Each input line is one stream as JSON: id, channel, channel_kind, title, description (may be empty or cut).
Decide what THE STREAM ITSELF is about, from its title and description. The channel is a fashion channel, but that alone does not make a stream fashion.
rel:
3 = clearly fashion or beauty: a runway show, a collection or product launch, a designer, model, brand, garment, textile, styling, makeup, skincare, hair, fragrance, jewelry, watches, a fashion event or award.
2 = touches fashion or beauty, or cannot be told apart from it: a title that is only a brand, designer or collection name; a title with no stated subject (a bare "Live", "let's go live", a casual chat, a date, a test) on any channel; celebrity style, costume, retail.
1 = clearly about something else: a music performance or concert, advertising or business history of non-fashion goods (drinks, tobacco, cars, food), spirituality, philosophy, ancient history, nature, science, travel, politics, sports, gaming, general documentaries, podcasts on unrelated subjects. A title that plainly names such a subject is 1 even when the description is empty.
When a title could be a collection, show or brand name, answer 2.
Reply with one JSON object per line and nothing else: {"id":"<id>","rel":<1|2|3>}`

type TopicRow = { video_id: string; title: string | null; description: string | null; channel_name: string | null; category: string | null }

async function phaseLiveTopic(env: IngestEnv, cfg: Cfg, usage: Usage, rep: IngestReport) {
  const room = Math.min(LIVE_TOPIC_PER_RUN, LIVE_TOPIC_DAY - usage.get('live_topic'))
  if (room <= 0 || !env.AI) return
  const db = env.DB
  // SEARCH videos USING INDEX idx_videos_live (live_status=?): the few dozen live/upcoming rows
  const rows = await all<TopicRow>(db, `SELECT v.video_id, v.title, v.description, c.name AS channel_name, c.category
    FROM videos v LEFT JOIN channels c ON c.channel_id = v.channel_id
    WHERE v.live_status IN ('live', 'upcoming') AND v.label_v IS NULL AND v.fashion_relevance IS NULL AND v.channel_only = 0
    ORDER BY COALESCE(v.scheduled_start, v.published_at) LIMIT ?1`, room)
  if (!rows.length) return
  const lines = rows.map((r) => JSON.stringify({ id: r.video_id, channel: r.channel_name ?? '', channel_kind: r.category ?? '',
    title: r.title ?? '', description: L.cpSlice((r.description ?? '').replace(/\s+/g, ' '), LIVE_TOPIC_DESC) }))
  let got: Map<string, Record<string, unknown>>
  try {
    got = L.parseReply((await callModel(env, cfg.model, LIVE_TOPIC_SYSTEM, lines.join('\n'))).text)
  } catch (err) {
    console.error('ingest live topic', errMsg(err))
    return
  }
  const upd: { video_id: string; rel: number }[] = []
  for (const r of rows) {
    const rel = Number(got.get(r.video_id)?.rel)
    if (rel === 1 || rel === 2 || rel === 3) upd.push({ video_id: r.video_id, rel })
  }
  usage.add('live_topic', rows.length)
  rep.live.topic = upd.length
  rep.live.hidden = upd.filter((u) => u.rel === 1).length
  if (!upd.length) return
  // still unlabeled and still live/upcoming: a stream that ended meanwhile is the label's
  await db.prepare(`UPDATE videos SET fashion_relevance = j.rel, channel_only = CASE WHEN j.rel <= 1 THEN 1 ELSE videos.channel_only END
    FROM (SELECT json_extract(value, '$.video_id') AS video_id, json_extract(value, '$.rel') AS rel FROM json_each(?1)) AS j
    WHERE videos.video_id = j.video_id AND videos.label_v IS NULL AND videos.live_status IN ('live', 'upcoming')`).bind(JSON.stringify(upd)).run()
}

// ---------------------------------------------------------------- phase 2: discover

type Due = { channel_id: string; pri: number; list_at: string | null }

async function dueChannels(db: D1Database, cfg: Cfg, nowMs: number, limit: number, only?: string[]): Promise<Due[]> {
  if (only?.length) {
    return all<Due>(db, `SELECT c.channel_id, 1 AS pri, s.list_at FROM channels c LEFT JOIN ingest_channels s ON s.channel_id = c.channel_id
      WHERE c.channel_id IN ${IN_IDS} LIMIT ?2`, jsonIds(only), limit)
  }
  // the channels checked most often: band, then the site's vetting score (no order on YouTube's counts: channel id breaks ties)
  return all<Due>(db, `WITH pri AS (SELECT channel_id FROM channels ORDER BY band_rank, score DESC, channel_id LIMIT ?1)
    SELECT c.channel_id, (p.channel_id IS NOT NULL) AS pri, s.list_at
    FROM channels c LEFT JOIN pri p ON p.channel_id = c.channel_id LEFT JOIN ingest_channels s ON s.channel_id = c.channel_id
    WHERE COALESCE(s.gone, 0) = 0
      AND (s.rss_at IS NULL OR s.rss_at < CASE WHEN p.channel_id IS NOT NULL THEN ?2 ELSE ?3 END)
    ORDER BY pri DESC, s.rss_at IS NOT NULL, s.rss_at, c.band_rank, c.score DESC
    LIMIT ?4`, cfg.priorityChannels, iso(nowMs - cfg.priorityMinutes * 60_000), iso(nowMs - cfg.allHours * 3_600_000), limit)
}

async function sinceIso(db: D1Database, cfg: Cfg, nowMs: number): Promise<string> {
  if (cfg.since && !Number.isNaN(Date.parse(cfg.since))) return iso(Date.parse(cfg.since))
  const m = await db.prepare(`SELECT value FROM meta WHERE key = 'exported_at'`).first<{ value: string }>().catch(() => null)
  const base = m?.value && !Number.isNaN(Date.parse(m.value)) ? Date.parse(m.value) : nowMs
  return iso(base - DEFAULTS.sinceDays * DAY_MS)
}

async function phaseDiscover(env: IngestEnv, cfg: Cfg, yt: YouTube, usage: Usage, rep: IngestReport, o: { dry: boolean; only?: string[]; n?: number; deep?: boolean }) {
  const db = env.DB
  const nowMs = Date.now()
  rep.since = await sinceIso(db, cfg, nowMs)
  const limit = o.n ?? cfg.rssPerRun
  if (limit <= 0) return
  const due = await dueChannels(db, cfg, nowMs, limit, o.only)
  rep.rss.due = due.length
  if (!due.length) return
  let ok = 0
  let failed = 0
  // deep (admin, with channels=): catch-up for channels that posted more long videos than a feed holds (15 entries,
  // Shorts included). The feed is not read; the 50 newest long uploads come from playlistItems, 1 unit per channel.
  const deep = !!o.deep && !!o.only?.length && !o.dry
  const results: (FeedResult | undefined)[] = deep ? due.map(() => ({ ok: false, status: 0 })) : await pool(due, RSS_CONCURRENCY, async (c) => {
    const r = await fetchFeed(c.channel_id)
    if (r.ok) ok++
    else failed++
    return r
  }, () => ok === 0 && failed >= RSS_BREAKER)
  rep.rss.aborted = ok === 0 && failed >= RSS_BREAKER && results.some((r) => r === undefined)
  usage.add('rss', ok + failed)
  rep.rss.tried = ok + failed
  rep.rss.ok = ok
  rep.rss.failed = failed
  const now = iso(nowMs)
  const chanRows: [string, string, string | null, number, string | null][] = [] // id, rss_at, rss_ok_at, fails, list_at
  const perChannel: { c: Due; entries: FeedEntry[]; ok: boolean; status?: number }[] = []
  const shortLists: number[] = [] // INGEST_SHORTS: perChannel entries whose long uploads came from a playlist list
  let fallbackRun = 0
  const fallbackLeft = () => Math.min(cfg.fallbackUnitsDay - usage.get('fallback_units'), FALLBACK_PER_RUN - fallbackRun)
  for (let i = 0; i < due.length; i++) {
    const c = due[i]
    const r = results[i]
    if (!r) continue // not attempted (breaker)
    if (r.ok) {
      chanRows.push([c.channel_id, now, now, 0, null])
      perChannel.push({ c, entries: r.entries, ok: true })
      continue
    }
    let entries: FeedEntry[] = []
    let listAt: string | null = null
    const recent = c.list_at && Date.parse(c.list_at) > nowMs - cfg.allHours * 3_600_000
    if (deep ? yt.left() >= 1 : !o.dry && !recent && fallbackLeft() >= 1 && yt.left() >= 1) {
      const before = yt.units
      const got = await fallbackList(yt, c.channel_id, deep ? 50 : 15)
      if (!deep) {
        usage.add('fallback_units', yt.units - before)
        fallbackRun += yt.units - before
      }
      if (got) {
        entries = got
        listAt = now
        rep.rss.fallback++
        if (rep.shorts) shortLists.push(perChannel.length)
      }
    }
    if (deep) {
      if (listAt) chanRows.push([c.channel_id, now, now, 0, listAt]) // the feed was not tried: it is not failing
      perChannel.push({ c, entries, ok: !!listAt })
      continue
    }
    chanRows.push([c.channel_id, now, null, 1, listAt])
    perChannel.push({ c, entries, ok: false, status: r.status })
  }
  // INGEST_SHORTS: those channels' Shorts from their UUSH playlist, after every long-video list of this run and inside
  // the same fallback budget (deep: 50 each, like its UULF list)
  for (const i of shortLists) {
    if (yt.left() < 1 || (!deep && fallbackLeft() < 1)) break
    const before = yt.units
    const got = await fallbackList(yt, perChannel[i].c.channel_id, deep ? 50 : 15, 'UUSH')
    rep.shorts!.units += yt.units - before
    usage.add('shorts_units', yt.units - before)
    if (!deep) {
      usage.add('fallback_units', yt.units - before)
      fallbackRun += yt.units - before
    }
    if (!got) continue
    perChannel[i].entries.push(...got)
    rep.shorts!.lists++
  }
  // candidates: long uploads (and with INGEST_SHORTS, Shorts) published since INGEST_SINCE, not known yet
  const cand = new Map<string, string>() // video_id -> channel_id, in priority order
  const shortIds = new Set<string>()
  for (const p of perChannel) {
    for (const e of p.entries) {
      if (e.short) {
        rep.rss.shorts++
        if (!rep.shorts) continue
      }
      if (e.published && e.published < rep.since) rep.rss.old++
      else if (!cand.has(e.video_id)) {
        cand.set(e.video_id, p.c.channel_id)
        if (e.short) shortIds.add(e.video_id)
      }
    }
  }
  const ids = [...cand.keys()]
  const fresh = new Set<string>()
  for (const part of chunks(ids, 500)) {
    for (const r of await all<{ id: string }>(db, `SELECT j.value AS id FROM json_each(?1) AS j
        WHERE NOT EXISTS (SELECT 1 FROM videos v WHERE v.video_id = j.value)
          AND NOT EXISTS (SELECT 1 FROM ingest_videos s WHERE s.video_id = j.value)`, jsonIds(part))) fresh.add(r.id)
  }
  const freshShorts = [...fresh].filter((id) => shortIds.has(id))
  rep.discovered = fresh.size - freshShorts.length
  if (rep.shorts) rep.shorts.found += freshShorts.length
  if (o.dry) {
    rep.channels = perChannel.map((p) => ({ channel_id: p.c.channel_id, priority: !!p.c.pri, ok: p.ok, status: p.status, entries: p.entries.length,
      new: p.entries.filter((e) => fresh.has(e.video_id)).map((e) => e.video_id) }))
    return
  }
  const stmts: D1PreparedStatement[] = []
  if (chanRows.length) {
    stmts.push(db.prepare(`INSERT INTO ingest_channels (channel_id, rss_at, rss_ok_at, rss_fails, list_at)
      SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'),
        json_extract(value, '$[4]') FROM json_each(?1) WHERE true
      ON CONFLICT(channel_id) DO UPDATE SET rss_at = excluded.rss_at, rss_ok_at = COALESCE(excluded.rss_ok_at, ingest_channels.rss_ok_at),
        rss_fails = CASE WHEN excluded.rss_ok_at IS NOT NULL THEN 0 ELSE ingest_channels.rss_fails + 1 END,
        list_at = COALESCE(excluded.list_at, ingest_channels.list_at)`).bind(JSON.stringify(chanRows)))
  }
  if (fresh.size) {
    stmts.push(stageStmt(db, [...fresh].map((id) => ({ video_id: id, channel_id: cand.get(id)!, state: shortIds.has(id) ? 'fetch_short' : 'fetch',
      reason: null, attempts: 0, data: null }))))
  }
  if (stmts.length) await db.batch(stmts)
}

// ---------------------------------------------------------------- phase 3: fetch

async function phaseFetch(env: IngestEnv, yt: YouTube, rep: IngestReport) {
  const db = env.DB
  const max = yt.left() * BATCH
  if (max <= 0) return
  const queued = await all<{ video_id: string; channel_id: string; attempts: number }>(db,
    `SELECT video_id, channel_id, attempts FROM ingest_videos WHERE state = 'fetch' ORDER BY created_at LIMIT ?1`, Math.min(max, 1000))
  if (!queued.length) return
  const res = await fetchVideos(yt, queued.map((q) => q.video_id))
  const nowMs = Date.now()
  const now = iso(nowMs)
  const byId = new Map(queued.map((q) => [q.video_id, q]))
  const fetched = res.flatMap((r) => [...r.items.values()])
  const chans = await loadChannels(db, fetched.map((v) => v.channel_id))
  const stage: Staged[] = []
  const finals: Final[] = []
  let probes = 0
  const decide = async (q: { video_id: string; channel_id: string; attempts: number }, v: ApiVideo | undefined): Promise<string> => {
    if (!v) return 'skip:missing'
    if (v.privacy !== 'public') return 'skip:private'
    if (v.embeddable === 0) return 'skip:not_embeddable'
    if (!chans.has(v.channel_id)) return 'skip:channel'
    if (!v.is_live && (v.duration_sec ?? 0) > 0 && v.duration_sec! <= SHORTS_PROBE_MAX_SEC) {
      const s = probes++ < SHORTS_PROBES_PER_RUN ? await shortsProbe(v.video_id) : null
      if (s ?? shortByDuration(v)) return 'skip:short'
    }
    const status = statusOf(v, nowMs)
    if (status === null) return q.attempts + 1 >= LATER_MAX ? 'skip:processing' : 'later'
    if (status === 'live' || status === 'upcoming') return 'live'
    return (v.duration_sec ?? 0) > 0 ? 'label' : 'unlabeled'
  }
  const jobs = res.flatMap((r) => r.asked.map((id) => ({ q: byId.get(id)!, v: r.items.get(id) })))
  const outcomes = await pool(jobs, 8, (j) => decide(j.q, j.v))
  jobs.forEach(({ q, v }, i) => {
    let out = outcomes[i]!
    if (out === 'skip:short' && rep.shorts) out = 'short' // INGEST_SHORTS: labeled as a Short (public, embeddable, not live: checked above)
    tally(rep.fetch, out)
    rep.fetched++
    if (out === 'short') {
      stage.push({ ...q, channel_id: v!.channel_id, state: 'label_short', reason: null, attempts: 0, data: JSON.stringify({ ...v, status: 'none', fetched_at: now }) })
      rep.shorts!.found++
    } else if (out.startsWith('skip:')) stage.push(skipRow(q, out.slice(5)))
    else if (out === 'later') stage.push({ ...q, state: 'fetch', reason: 'processing', attempts: q.attempts + 1, data: null })
    else if (out === 'label') stage.push({ ...q, channel_id: v!.channel_id, state: 'label', reason: null, attempts: 0, data: JSON.stringify({ ...v, status: statusOf(v!, nowMs), fetched_at: now }) })
    else {
      finals.push(finalRow(v!, chans.get(v!.channel_id)!, L.EMPTY_VIEW, statusOf(v!, nowMs)!, now))
      if (out === 'live') stage.push({ ...q, channel_id: v!.channel_id, state: 'live', reason: null, attempts: 0, data: null })
      else stage.push(skipRow(q, 'unlabeled')) // no duration: exported unlabeled, never labeled (pipeline eligibility)
    }
  })
  // 'later' (stream ended, still processing) stays queued and is fetched again next run, LATER_MAX times
  await writeVideos(db, finals, rep, stage.length ? [stageStmt(db, stage)] : [])
}

/** YouTube units the rest of this PT day still has to keep for others before new Shorts may spend any: what the 30-day
 *  refresh still needs today (as far as INGEST_REFRESH_MAX_PER_RUN lets it use units in the runs left) plus a margin
 *  for new long videos and live checks. Long videos and the policy refresh keep priority when the budget is short. */
export function refreshReserve(cfg: { refreshMaxPerRun: number }, usage: { has(k: string): boolean; get(k: string): number }, minutes = ptMinutes()): number {
  const due = usage.has('refresh_target') ? Math.max(0, usage.get('refresh_target') - usage.get('refreshed')) : 0
  const runsLeft = Math.ceil(Math.max(0, 1440 - minutes) / 5)
  return Math.ceil(Math.min(due, cfg.refreshMaxPerRun * runsLeft) / BATCH) + SHORTS_UNIT_MARGIN
}

/** INGEST_SHORTS: videos.list for staged Shorts (after the refresh phase, units beyond refreshReserve only), then
 *  'label_short' or a remembered skip (shortOutcome). Ids a failed call did not answer stay staged for the next run. */
async function phaseFetchShorts(env: IngestEnv, cfg: Cfg, yt: YouTube, usage: Usage, rep: IngestReport) {
  const s = rep.shorts!
  const db = env.DB
  s.reserve = refreshReserve(cfg, usage)
  const room = yt.left() - s.reserve
  if (room < 1) return
  // newest staged first (as for labeling). SEARCH ingest_videos USING INDEX idx_ingest_videos_state (state=?), no sort
  const queued = await all<{ video_id: string; channel_id: string; attempts: number }>(db,
    `SELECT video_id, channel_id, attempts FROM ingest_videos WHERE state = 'fetch_short' ORDER BY updated_at DESC LIMIT ?1`, Math.min(room * BATCH, 1000))
  if (!queued.length) return
  const before = yt.units
  const res = await fetchVideos(yt, queued.map((q) => q.video_id))
  s.units += yt.units - before
  usage.add('shorts_units', yt.units - before)
  const nowMs = Date.now()
  const chans = await loadChannels(db, res.flatMap((r) => [...r.items.values()].map((v) => v.channel_id)))
  const byId = new Map(queued.map((q) => [q.video_id, q]))
  const stage: Staged[] = []
  for (const { asked, items } of res) {
    for (const id of asked) {
      const q = byId.get(id)!
      const v = items.get(id)
      const out = shortOutcome(v, !!v && chans.has(v.channel_id), nowMs)
      tally(s.fetch, out)
      s.fetched++
      if (out === 'label') stage.push({ ...q, channel_id: v!.channel_id, state: 'label_short', reason: null, attempts: 0, data: JSON.stringify({ ...v, status: 'none', fetched_at: iso(nowMs) }) })
      else stage.push(skipRow(q, out.slice(5)))
    }
  }
  if (stage.length) await stageStmt(db, stage).run()
}

// ---------------------------------------------------------------- phase 4: label

const RETRY_DUE = '(attempts = 0 OR (attempts = 1 AND updated_at < ?3) OR (attempts = 2 AND updated_at < ?4))'
type LabelJob = { s: Staged & { created_at?: string }; v: ApiVideo & { status: string; fetched_at?: string } }
/** When a staged video's API data was fetched: carried in the staged data (fetched_at); in rows staged before it was,
 *  the staging row's created_at, which is never later than the fetch. A labeled row is written with it as fetched_at, so
 *  the 30-day refresh counts from the fetch and not from the label (Shorts wait in the label queue for weeks). */
export const fetchedAt = (j: Pick<LabelJob, 's' | 'v'>, now: string) => {
  const t = typeof j.v.fetched_at === 'string' ? j.v.fetched_at : j.s.created_at
  return t && t < now ? t : now
}
/** What one request labels: long videos (label_v2, label_batch long mode) or Shorts (label-shorts.ts, Shorts mode). */
type LabelKind = { short: boolean; per: number; desc: number; system: string }
const LONG_KIND: LabelKind = { short: false, per: L.LABEL_PER_REQUEST, desc: L.LABEL_DESC_CHARS, system: L.LABEL_SYSTEM_V2 }
const SHORT_KIND: LabelKind = { short: true, per: L.SHORTS_PER_REQUEST, desc: L.SHORTS_DESC_CHARS, system: L.LABEL_SYSTEM_SHORTS }

function aiText(out: unknown): { text: string; inTok: number; outTok: number; finish: string } {
  const o = (out ?? {}) as Json
  const c = o.response ?? o.choices?.[0]?.message?.content
  const raw = typeof c === 'string' ? c : c != null ? JSON.stringify(c) : ''
  return {
    text: raw.replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim(),
    inTok: Number(o.usage?.prompt_tokens) || 0,
    outTok: Number(o.usage?.completion_tokens) || 0,
    finish: String(o.choices?.[0]?.finish_reason ?? ''),
  }
}

async function callModel(env: IngestEnv, model: string, system: string, user: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error('timeout')), LABEL_TIMEOUT_MS)))
  try {
    const out = await Promise.race([
      env.AI!.run(model, {
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        max_tokens: LABEL_MAX_TOKENS,
        temperature: 0,
        reasoning_effort: 'none',
      }),
      timeout,
    ])
    return aiText(out)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** One kind's results of a label phase, written together. */
/** answered: videos of the requests the model answered, which is what the daily caps count (a failed request costs
 *  nothing and takes nothing of the day's cap: sweep 2026-11-25, about 11 failing runs used up the day's Shorts cap). */
type LabelOut = { stats: LabelStats; labels: unknown[][]; finals: Final[]; stage: Staged[]; unstage: string[]; skips: Record<string, { video_id: string; channel_id: string }[]>; answered: number }
const labelOut = (stats: LabelStats): LabelOut => ({ stats, labels: [], finals: [], stage: [], unstage: [], skips: {}, answered: 0 })
function labelStatements(db: D1Database, a: LabelOut): D1PreparedStatement[] {
  const extra: D1PreparedStatement[] = []
  if (a.labels.length) {
    extra.push(db.prepare(`INSERT OR REPLACE INTO labels (video_id, prompt_version, model, json, in_tokens, out_tokens, created_at, input_meta)
      SELECT ${[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `json_extract(value, '$[${i}]')`).join(', ')} FROM json_each(?1)`).bind(JSON.stringify(a.labels)))
  }
  if (a.stage.length) extra.push(stageStmt(db, a.stage))
  if (a.unstage.length) extra.push(unstageStmt(db, a.unstage))
  return extra
}
const usdOf = (s: LabelStats) => Math.round(((s.in_tok * PRICE_IN + s.out_tok * PRICE_OUT) / 1e6) * 1e5) / 1e5

async function phaseLabel(env: IngestEnv, cfg: Cfg, usage: Usage, rep: IngestReport) {
  const db = env.DB
  const room = Math.min(cfg.labelPerRun, cfg.labelDay - usage.get('label_videos'))
  // INGEST_SHORTS: staged Shorts too, under their own daily cap; their requests start after this run's long ones
  const roomShorts = rep.shorts ? Math.min(cfg.shortsLabelPerRun, cfg.shortsLabelDay - usage.get('shorts_label')) : 0
  if ((room <= 0 && roomShorts <= 0) || !env.AI) return
  // a retry is due once LABEL_RETRY_AFTER_MS[attempts] has passed since the last attempt (updated_at)
  const retryBefore = [iso(Date.now() - LABEL_RETRY_AFTER_MS[1]), iso(Date.now() - LABEL_RETRY_AFTER_MS[2])]
  const staged = [
    ...(room > 0 ? await all<Staged>(db, `SELECT video_id, channel_id, state, reason, attempts, data, created_at FROM ingest_videos
    WHERE state = 'label' AND attempts < ?1 AND ${RETRY_DUE} ORDER BY attempts, updated_at LIMIT ?2`, MAX_ATTEMPTS, room, ...retryBefore) : []),
    // Shorts: newest staged first, so today's Shorts are not held up behind a backlog (the first runs stage what the
    // 15-entry feeds hold since INGEST_SINCE). SEARCH ingest_videos USING INDEX idx_ingest_videos_state (state=?), no sort
    ...(roomShorts > 0 ? await all<Staged>(db, `SELECT video_id, channel_id, state, reason, attempts, data, created_at FROM ingest_videos
    WHERE state = 'label_short' AND attempts < ?1 AND ${RETRY_DUE} ORDER BY updated_at DESC LIMIT ?2`, MAX_ATTEMPTS, roomShorts, ...retryBefore) : []),
  ]
  const jobs: LabelJob[] = []
  const broken: Staged[] = []
  for (const s of staged) {
    try {
      jobs.push({ s, v: JSON.parse(s.data ?? '') })
    } catch {
      broken.push(skipRow(s, 'bad_data'))
    }
  }
  if (broken.length) await stageStmt(db, broken).run()
  if (!jobs.length) return
  const chans = await loadChannels(db, jobs.map((j) => j.v.channel_id))
  const cids = [...new Set(jobs.map((j) => j.v.channel_id))]
  const descs = cids.length
    ? await db.batch<{ description: string | null }>(cids.map((cid) =>
      db.prepare(`SELECT description FROM videos WHERE channel_id = ?1 ORDER BY published_at DESC LIMIT 200`).bind(cid)))
    : []
  const boiler = new Map(cids.map((cid, i) => [cid, L.boilerplate((descs[i].results ?? []).map((r) => r.description))]))
  const nowMs = Date.now()
  const now = iso(nowMs)
  const isShort = (j: LabelJob) => j.s.state === 'label_short'
  const requests = [
    ...chunks(jobs.filter((j) => !isShort(j)), LONG_KIND.per).map((part) => ({ kind: LONG_KIND, part })),
    ...chunks(jobs.filter(isShort), SHORT_KIND.per).map((part) => ({ kind: SHORT_KIND, part })),
  ]
  type Done = { kind: LabelKind; jobs: LabelJob[]; got: Map<string, Record<string, unknown>> | null; inTok: number; outTok: number; ref: string; error?: string; finish?: string }
  const done = await pool(requests, LABEL_CONCURRENCY, async ({ kind, part }): Promise<Done> => {
    const lines = part.map((j) => {
      const ch = chans.get(j.v.channel_id)
      return L.videoLine({
        video_id: j.v.video_id, channel_id: j.v.channel_id, channel_name: ch?.name ?? null, tier: ch?.tier ?? null,
        region: ch?.region ?? null, language: ch?.language ?? null, published_at: j.v.published_at, duration_sec: j.v.duration_sec,
        title: j.v.title, description: j.v.description, tags: j.v.tags, live: !kind.short && !!j.v.actual_start, // Shorts (as in the pipeline's label_batch --shorts): never "live"
      }, boiler.get(j.v.channel_id) ?? new Set(), kind.desc)
    })
    const ref = `wai:${now}:${part[0].v.video_id}`
    try {
      const r = await callModel(env, cfg.model, kind.system, L.userMessage(lines))
      return { kind, jobs: part, got: L.parseReply(r.text), inTok: r.inTok, outTok: r.outTok, ref, finish: r.finish }
    } catch (err) {
      console.error('ingest label request', errMsg(err))
      return { kind, jobs: part, got: null, inTok: 0, outTok: 0, ref, error: errMsg(err) }
    }
  })
  const long = labelOut(rep.label)
  const shorts = labelOut(rep.shorts?.label ?? newLabelStats())
  for (const d of done) {
    if (!d) continue
    const a = d.kind.short ? shorts : long
    a.stats.requests++
    a.stats.videos += d.jobs.length
    a.stats.in_tok += d.inTok
    a.stats.out_tok += d.outTok
    if (!d.got) a.stats.failed_requests++
    else a.answered += d.jobs.length
    const shareIn = Math.floor(d.inTok / Math.max(1, d.jobs.length))
    const shareOut = Math.floor(d.outTok / Math.max(1, d.jobs.length))
    for (const j of d.jobs) {
      const obj = d.got?.get(j.v.video_id)
      const ch = chans.get(j.v.channel_id)
      if (!obj || !ch) {
        a.stats.missing++
        const attempts = j.s.attempts + 1
        if (attempts < MAX_ATTEMPTS && ch) {
          a.stage.push({ ...j.s, attempts, reason: d.error ?? `missing in reply (finish=${d.finish || '?'})` })
          continue
        }
        if (!ch) {
          a.stage.push(skipRow(j.s, 'channel'))
          continue
        }
        a.stats.gave_up++
        if (d.kind.short) {
          a.stage.push(skipRow(j.s, 'label_failed')) // the export lists only labeled Shorts
          continue
        }
        a.finals.push(finalRow(j.v, ch, L.EMPTY_VIEW, j.v.status, fetchedAt(j, now))) // like the export for an unlabeled video
        a.unstage.push(j.v.video_id)
        continue
      }
      const [lab, dropped] = L.cleanLabel(obj)
      a.labels.push([j.v.video_id, d.kind.short ? L.SHORTS_PROMPT_VERSION : L.PROMPT_VERSION, MODEL_TAG, JSON.stringify(lab), shareIn, shareOut, now,
        JSON.stringify({ ref: d.ref, dropped })])
      a.stats.ok++
      const lv = d.kind.short ? L.shortView(lab) : L.labelView(lab)
      if (lv.skip) {
        a.stats.skipped++
        ;(a.skips[lv.skip] ??= []).push({ video_id: j.v.video_id, channel_id: j.v.channel_id })
        continue
      }
      a.finals.push(d.kind.short ? shortRow(j.v, ch, lv, fetchedAt(j, now)) : finalRow(j.v, ch, lv, j.v.status, fetchedAt(j, now)))
      a.unstage.push(j.v.video_id)
    }
  }
  usage.add('label_videos', long.answered)
  usage.add('ai_in', rep.label.in_tok)
  usage.add('ai_out', rep.label.out_tok)
  rep.label.usd = usdOf(rep.label)
  // the Shorts' calls are counted before any write as well: counted after the long videos' write, a write that threw
  // (D1 refusing work, a batch that keeps failing) left them out of INGEST_SHORTS_LABEL_DAY, and as their attempts were
  // not counted either the same Shorts were sent and paid for again every run (audit 2026-12-04)
  if (rep.shorts) {
    const s = rep.shorts.label
    usage.add('shorts_label', shorts.answered)
    usage.add('shorts_ai_in', s.in_tok)
    usage.add('shorts_ai_out', s.out_tok)
    s.usd = usdOf(s)
  }
  await writeVideos(db, long.finals, rep, labelStatements(db, long))
  for (const [why, list] of Object.entries(long.skips)) await removeVideos(env, list, why, rep) // label drops it (export: label_skipped)
  if (!rep.shorts) return
  await writeShorts(db, shorts.finals, rep, labelStatements(db, shorts))
  // dropped by the label (export: label_skipped_shorts): nothing is in videos yet, so this remembers the skip
  for (const [why, list] of Object.entries(shorts.skips)) await removeVideos(env, list, why, rep)
}

// ---------------------------------------------------------------- phase 5: 30-day refresh

/** YouTube's policy: stored API data is refreshed or deleted within 30 days. Past this age of the oldest stored data the
 *  operator hears it (report.ts, alert refresh_behind), with three days left to act. */
export const REFRESH_ALERT_DAYS = 27

/** The refresh's lag, from three index lookups (plan on production 2026-11-29: SEARCH videos USING COVERING INDEX
 *  idx_videos_fetched, twice, and the meta key; 1.6 ms cold on the local copy with 989k rows never refreshed): the
 *  oldest fetch time, whether any row was never fetched by the Worker, and the pipeline export's time. The status
 *  route's counts (ingestStatus) scan the table; this does not, so every run can afford it. */
export const REFRESH_LAG_SQL = `SELECT (SELECT MIN(fetched_at) FROM videos) AS oldest, EXISTS (SELECT 1 FROM videos WHERE fetched_at IS NULL) AS never,
  (SELECT value FROM meta WHERE key = 'exported_at') AS exported`

/**
 * How old the oldest stored YouTube data is: the oldest fetched_at, or, while rows from the pipeline export have never
 * been fetched by the Worker (fetched_at NULL; the refresh takes them first), the export's time when that is older.
 * Their data was pulled before the export, so for them this is the youngest it can be. null when nothing says.
 */
export function refreshLag(r: { oldest: string | null; never: number | null; exported: string | null }, now = Date.now()): { oldest: string | null; age_days: number | null } {
  const times = [r.oldest, r.never ? r.exported : null].filter((x): x is string => !!x && Number.isFinite(Date.parse(x)))
  if (!times.length) return { oldest: null, age_days: null }
  const oldest = times.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b))
  return { oldest, age_days: Math.floor(((now - Date.parse(oldest)) / DAY_MS) * 10) / 10 }
}

async function phaseRefresh(env: IngestEnv, cfg: Cfg, yt: YouTube, usage: Usage, rep: IngestReport) {
  const db = env.DB
  const nowMs = Date.now()
  const now = iso(nowMs)
  // how far behind the refresh is, before this run's batch (report.ts alerts past REFRESH_ALERT_DAYS); a failed read
  // leaves it unknown and blocks nothing
  const lag = await db.prepare(REFRESH_LAG_SQL).first<{ oldest: string | null; never: number | null; exported: string | null }>().catch((err) => {
    console.error('ingest refresh lag', errMsg(err))
    return null
  })
  if (lag) Object.assign(rep.refresh, refreshLag(lag, nowMs))
  // channels: due after INGEST_REFRESH_DAYS, 50 per run (1 unit). A channel marked gone is asked again too (audit
  // 2026-12-04: one reply without it stopped its feed and its refresh for good; found again, it is polled again)
  if (yt.left() >= 1) {
    const due = await all<{ channel_id: string }>(db, `SELECT c.channel_id FROM channels c LEFT JOIN ingest_channels s ON s.channel_id = c.channel_id
      WHERE (s.api_at IS NULL OR s.api_at < ?1) ORDER BY s.api_at IS NOT NULL, s.api_at LIMIT 50`,
    iso(nowMs - cfg.refreshDays * DAY_MS))
    if (due.length) {
      const data = await yt.get('channels', { part: 'snippet,statistics', id: due.map((d) => d.channel_id).join(',') })
      // a 404 (yt.get answers {items: [], notFound: true}) says nothing about these channels: nothing is marked gone
      if (data && !data.notFound) {
        const got = new Map<string, Json>((data.items ?? []).map((it: Json) => [it.id as string, it]))
        const upd = [...got.values()].map((it) => ({
          id: it.id, name: it.snippet?.title ?? null, thumb: bestThumb(it.snippet?.thumbnails),
          subs: it.statistics?.hiddenSubscriberCount ? null : toInt(it.statistics?.subscriberCount), vids: toInt(it.statistics?.videoCount),
        }))
        await db.batch([
          ...(upd.length ? [db.prepare(`UPDATE channels SET name = COALESCE(j.name, channels.name), api_thumbnail = COALESCE(j.thumb, channels.api_thumbnail),
              subscribers = COALESCE(j.subs, channels.subscribers), video_count = COALESCE(j.vids, channels.video_count)
            FROM (SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.name') AS name, json_extract(value, '$.thumb') AS thumb,
              json_extract(value, '$.subs') AS subs, json_extract(value, '$.vids') AS vids FROM json_each(?1)) AS j
            WHERE channels.channel_id = j.id`).bind(JSON.stringify(upd))] : []),
          db.prepare(`INSERT INTO ingest_channels (channel_id, api_at, gone) SELECT json_extract(value, '$[0]'), ?2, json_extract(value, '$[1]')
            FROM json_each(?1) WHERE true ON CONFLICT(channel_id) DO UPDATE SET api_at = excluded.api_at, gone = excluded.gone`)
            .bind(JSON.stringify(due.map((d) => [d.channel_id, got.has(d.channel_id) ? 0 : 1])), now),
        ])
        rep.refresh.channels += due.length
        const missing = due.filter((d) => !got.has(d.channel_id)).length
        if (missing) console.log(JSON.stringify({ evt: 'ingest_channels_gone', n: missing })) // pull_videos: channelNotFound
      }
    }
  }
  // videos: ~T/INGEST_REFRESH_DAYS per PT day, paced across the day, oldest fetched_at first (NULL = rows from the pipeline export, fetch time unknown)
  if (!usage.has('refresh_target')) {
    const r = await db.prepare(`SELECT COUNT(*) AS n FROM videos`).first<{ n: number }>()
    usage.set('refresh_target', Math.ceil((r?.n ?? 0) / cfg.refreshDays))
    await touchIndexMeta(db, r?.n).catch((err) => console.error('ingest meta', errMsg(err))) // the About page's total, exact once a day
  }
  const target = usage.get('refresh_target')
  rep.refresh.target = target
  const byNow = Math.ceil((target * Math.min(1440, ptMinutes() + 5)) / 1440)
  const n = Math.min(cfg.refreshMaxPerRun, byNow - usage.get('refreshed'), yt.left() * BATCH)
  if (n <= 0) {
    rep.refresh.today = usage.get('refreshed')
    return
  }
  const rows = await all<LiveRow>(db, `SELECT ${OLD_COLS} FROM (SELECT * FROM videos ORDER BY fetched_at, band_rank LIMIT ?1) v
    LEFT JOIN channels c ON c.channel_id = v.channel_id`, n)
  const res = await fetchVideos(yt, rows.map((r) => r.video_id))
  const byId = new Map(rows.map((r) => [r.video_id, r]))
  const upd: ReturnType<typeof updateFor>[] = []
  const gone: Record<string, LiveRow[]> = {}
  for (const { asked, items } of res) {
    for (const id of asked) {
      const old = byId.get(id)!
      const v = items.get(id)
      const why = !v ? 'gone' : v.privacy !== 'public' ? 'private' : v.embeddable === 0 ? 'not_embeddable' : null
      if (why) (gone[why] ??= []).push(old)
      else {
        const u = updateFor(old, v!, now, null, null)
        upd.push(u)
        if (u.changed) rep.refresh.changed++
      }
      rep.refresh.videos++
    }
  }
  usage.add('refreshed', rep.refresh.videos)
  const stmts: D1PreparedStatement[] = []
  if (upd.length) stmts.push(db.prepare(SET_FETCHED).bind(JSON.stringify(upd.map((u) => u.upd))))
  const fts = upd.map((u) => u.fts).filter((f) => f)
  if (fts.length) stmts.push(db.prepare(FTS_UPSERT).bind(JSON.stringify(fts)))
  if (stmts.length) await db.batch(stmts)
  for (const [why, list] of Object.entries(gone)) rep.refresh.removed += await removeVideos(env, list, why, rep)
  rep.refresh.today = usage.get('refreshed')
}

// ---------------------------------------------------------------- entry points

export type RunOpts = { source: 'cron' | 'admin'; dry?: boolean; channels?: string[]; n?: number; deep?: boolean }

/** One ingest pass. dry: discovery only (RSS + known-check), no YouTube API, no model, no writes. */
export async function runIngest(env: IngestEnv, o: RunOpts): Promise<IngestReport> {
  const t0 = Date.now()
  const cfg = config(env)
  const dry = !!o.dry
  const rep = newReport(o.source, dry)
  if (cfg.shorts) rep.shorts = newShortsReport()
  const usage = new Usage(env.DB)
  const done = () => {
    rep.ms = Date.now() - t0
    rep.units.today = usage.get('yt_units')
    rep.units.cap = cfg.ytUnitsDay
    rep.labeled_today = usage.get('label_videos')
    if (rep.shorts) rep.shorts.labeled_today = usage.get('shorts_label')
    const { channels, ...line } = rep
    console.log(JSON.stringify({ evt: 'ingest', ...line, ...(channels ? { channels: channels.length } : {}) }))
    return rep
  }
  if (!dry && !cfg.enabled) {
    rep.skipped = 'disabled'
    return done()
  }
  let lock: string | null = null
  if (!dry) {
    try {
      lock = await takeLock(env.DB, `${o.source}:${t0}:${Math.random().toString(36).slice(2, 10)}`, t0)
    } catch (err) {
      console.error('ingest lock', errMsg(err)) // D1 cannot be asked: neither could the run
    }
    if (!lock) {
      rep.skipped = 'busy'
      return done()
    }
  }
  try {
    await usage.load()
    const yt = new YouTube(dry ? undefined : env.YOUTUBE_API_KEY, usage, cfg.ytUnitsDay)
    const phases: [string, () => unknown][] = dry
      ? [['discover', () => phaseDiscover(env, cfg, yt, usage, rep, { dry, only: o.channels, n: o.n })]]
      : [
          ['live', () => phaseLive(env, cfg, yt, rep)],
          ['discover', () => (yt.left() >= 1 ? phaseDiscover(env, cfg, yt, usage, rep, { dry, only: o.channels, n: o.n, deep: o.deep }) : null)],
          ['fetch', () => phaseFetch(env, yt, rep)],
          ['live_topic', () => phaseLiveTopic(env, cfg, usage, rep)], // after fetch: streams found by this run are asked at once
          ['label', () => phaseLabel(env, cfg, usage, rep)],
          ['refresh', () => (o.channels?.length ? null : phaseRefresh(env, cfg, yt, usage, rep))],
          // INGEST_SHORTS: new Shorts get YouTube units last (they are labeled by the next run's label phase)
          ...(rep.shorts ? [['shorts', () => phaseFetchShorts(env, cfg, yt, usage, rep)] as [string, () => unknown]] : []),
        ]
    for (const [name, fn] of phases) {
      try {
        await fn()
      } catch (err) {
        rep.ok = false
        rep.error = `${name}: ${errMsg(err)}`
        console.error('ingest', rep.error)
      }
      if (!dry) await usage.flush().catch((err) => console.error('ingest usage', errMsg(err)))
    }
    rep.units.run = yt.units
    if (!dry) {
      // per ET day, for the daily report (report.ts)
      usage.add('written', rep.written)
      usage.add('removed', rep.removed)
      const s = rep.shorts
      if (s) {
        usage.add('shorts_found', s.found)
        usage.add('shorts_skipped', Object.entries(s.fetch).reduce((n, [k, v]) => n + (k.startsWith('skip:') ? v : 0), 0))
        usage.add('shorts_listed', s.written - s.channel_only)
        usage.add('shorts_chonly', s.channel_only)
        usage.add('shorts_dropped', s.label.skipped)
        usage.add('shorts_failed', s.label.gave_up)
      }
      await usage.flush().catch((err) => console.error('ingest usage', errMsg(err)))
      await touchIndexMeta(env.DB).catch((err) => console.error('ingest meta', errMsg(err)))
    }
    if (yt.stopped && !dry) rep.stopped = yt.stopped
    const hit = [
      ...(usage.get('yt_units') >= cfg.ytUnitsDay ? ['yt_units'] : []),
      ...(usage.get('label_videos') >= cfg.labelDay ? ['label_videos'] : []),
      ...(usage.get('fallback_units') >= cfg.fallbackUnitsDay && rep.rss.failed ? ['fallback_units'] : []),
      ...(rep.shorts && usage.get('shorts_label') >= cfg.shortsLabelDay ? ['shorts_label'] : []),
    ]
    if (hit.length && !dry) rep.caps_hit = hit
    return done()
  } finally {
    if (lock) await freeLock(env.DB, lock).catch((err) => console.error('ingest lock', errMsg(err)))
  }
}

/** The About page's index line (views/pages.tsx): `updated_at` is the time of the last run; `videos_total` is the
 *  number of rows in videos (long videos and Shorts), written when a run has the count at hand: the refresh phase
 *  counts the table once per PT day for its target, and no other run counts it (the count holds D1 for 1.4 s). */
export const touchIndexMeta = (db: D1Database, total?: number) => {
  const put = (key: string, value: string) =>
    db.prepare(`INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(key, value)
  return db.batch([
    put('updated_at', new Date().toISOString().replace(/\.\d+Z$/, 'Z')),
    ...(total != null && total > 0 ? [put('videos_total', String(Math.trunc(total)))] : []),
  ])
}

/** Counts for the admin route (scans; not for the cron). */
export async function ingestStatus(env: IngestEnv) {
  const cfg = config(env)
  const usage = new Usage(env.DB)
  await usage.load()
  const q = async (sql: string) => (await env.DB.prepare(sql).all()).results ?? []
  return {
    enabled: cfg.enabled,
    key: !!env.YOUTUBE_API_KEY,
    ai: !!env.AI,
    caps: { yt_units_day: cfg.ytUnitsDay, label_day: cfg.labelDay, rss_per_run: cfg.rssPerRun, fallback_units_day: cfg.fallbackUnitsDay },
    today: { pt: usage.pt, et: usage.et, yt_units: usage.get('yt_units'), yt_exhausted: !!usage.get('yt_exhausted'), fallback_units: usage.get('fallback_units'),
      refreshed: usage.get('refreshed'), refresh_target: usage.get('refresh_target'), label_videos: usage.get('label_videos'),
      ai_in: usage.get('ai_in'), ai_out: usage.get('ai_out'), rss: usage.get('rss') },
    staging: await q(`SELECT state, COUNT(*) AS n FROM ingest_videos GROUP BY state`),
    channels: (await q(`SELECT COUNT(*) AS polled, SUM(rss_fails > 0) AS failing, SUM(gone) AS gone, MIN(rss_at) AS oldest_poll FROM ingest_channels`))[0],
    refresh: (await q(`SELECT SUM(fetched_at IS NULL) AS never, SUM(fetched_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')) AS over_30d, MIN(fetched_at) AS oldest FROM videos`))[0],
    pending_names: (await q(`SELECT COUNT(*) AS n FROM entity_pending`))[0],
    labels: (await q(`SELECT COUNT(*) AS n FROM labels`))[0],
    // new Shorts (INGEST_SHORTS); waiting ones are staging fetch_short / label_short above
    shorts: {
      enabled: cfg.shorts,
      caps: { label_day: cfg.shortsLabelDay, label_per_run: cfg.shortsLabelPerRun },
      days: await shortsDays(env.DB, etDay(new Date(Date.now() - 6 * DAY_MS))),
    },
  }
}

/** Shorts per day since `from` (ingest_usage primary key range): found, labeled (sent to the model) and its cost, listed
 *  (+ channel-only), dropped by the label, skipped at fetch, never labeled, YouTube units (PT day). */
export async function shortsDays(db: D1Database, from: string) {
  const rows = await all<{ day: string; kind: string; n: number }>(db,
    `SELECT day, kind, n FROM ingest_usage WHERE day >= ?1 AND kind IN (SELECT value FROM json_each(?2)) ORDER BY day DESC`, from, JSON.stringify(SHORTS_KINDS))
  const out: Record<string, Record<string, number>> = {}
  for (const r of rows) (out[r.day] ??= {})[r.kind.slice(7)] = r.n
  for (const d of Object.values(out)) {
    const usd = ((d.ai_in ?? 0) * PRICE_IN + (d.ai_out ?? 0) * PRICE_OUT) / 1e6
    if (usd) d.usd = Math.round(usd * 1e4) / 1e4
  }
  return out
}

/** 04:00 ET cron run: drop old skip memories, stale pending names and usage rows. Takedown rows are never dropped. */
export async function pruneIngest(db: D1Database) {
  const now = Date.now()
  await db.batch([
    db.prepare(`DELETE FROM ingest_videos WHERE state = 'skip' AND updated_at < ?1`).bind(iso(now - 180 * DAY_MS)),
    db.prepare(`DELETE FROM entity_pending WHERE at < ?1`).bind(iso(now - 365 * DAY_MS)),
    db.prepare(`DELETE FROM ingest_usage WHERE day < ?1`).bind(iso(now - 90 * DAY_MS).slice(0, 10)),
  ])
}

/** Cron entry (src/ai/worker.ts). */
export async function scheduledIngest(env: IngestEnv): Promise<IngestReport | undefined> {
  if ((env.INGEST_ENABLED ?? '').trim() !== '1') return undefined // kill switch: no query, no fetch, no log
  return runIngest(env, { source: 'cron' })
}
