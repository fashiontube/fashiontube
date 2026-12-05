// Anonymous on-site behavior: validation + daily aggregates in D1 (migration 0004, tables bh_video_day / bh_click_day;
// migration 0013, table bh_video_lang_day). Client: public/beacon.js (batched navigator.sendBeacon to POST /api/b).
// Privacy page: i18n privacy.stats.*.
//
// What is stored: per ET day and video, plays / seconds played / plays that reached the end / 30-second segments
// played, replayed and skipped (watch page and the Shorts player); per ET day, video and interface language, the same
// plays again (so the most-watched videos can be translated into the languages their viewers read); per ET day, search
// query -> clicked video, entity page -> clicked video, watch-page chip -> entity, related video -> opened video and home
// Shorts row -> opened Short; per ET day, how often each of the AI's entrances was used (ai/entry.ts ENTRY_KEYS: the
// watch page's companion shown, a ready question tapped, a question of one's own sent; the Ask button opened, a ready
// question tapped, one's own sent, per kind of page), in bh_click_day with src 'ai' and no target. Nothing per person:
// no IP, no cookie, no id, no user agent. The IP is used only for a
// per-minute flood limit (this isolate's memory, and the key of the rate-limit binding: lib/rate.ts, class beacon) and is
// never written anywhere. The interface language is the one
// the route resolved for the beacon request (middleware/lang.ts: cookie, then Accept-Language, then en).
//
// YouTube API Services (https://developers.google.com/youtube/terms/developer-policies):
//  - III.E.4 Made For Kids: "For each video that is designated Made For Kids, API Clients must turn off tracking".
//    Watch events are accepted only for videos whose status.madeForKids is known to be false (videos.mfk = 0);
//    unknown status = no tracking (the client checks too).
//  - III.E.4 derived data: these are counts of our own viewers' sessions measured by our page, never combined
//    with YouTube statistics (views, likes) and never displayed as or instead of YouTube data.
//  - III.A.2 / II: disclosed on /privacy (what, why, retention), not used for secondary purposes, kept 13 months.
import { etDay } from './format'
import { isLang } from '../i18n/langs'
import { ENTRY_KEYS } from '../ai/entry'

export const BH_RETENTION_DAYS = 395 // ~13 months (privacy page says 13 months)
export const SEG_SECONDS = 30
export const SEG_MAX = 480 // 4 hours of 30-second buckets; later positions fold into the last bucket
const MAX_BODY = 16_384
/** Events read from one beacon (launch review 2026-11-21, D1: it was 60, and each video costs two row writes). */
const MAX_EVENTS = 20
/** Videos with watch events in one beacon. The watch page sends one; the Shorts player sends a beacon every third Short
 *  (public/shorts.js), so at most 3 with the one on screen. Events of a video already taken still merge into it. */
export const MAX_WATCH_VIDEOS = 4
/** Clicks in one beacon (a tracked click sends its beacon at once: public/beacon.js). */
export const MAX_CLICKS = 10
/** Seconds played that one beacon adds, all its videos together: a page plays one video at a time and one flush covers at
 *  most an hour of playback, so 4 videos cannot add 4 hours. With MAX_WATCH_VIDEOS (one play each) this bounds what a
 *  single beacon can add to the statistics. */
export const MAX_BEACON_S = 3600
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
const SLUG_RE = /^[\p{L}\p{N}_-]{1,80}$/u

export type WatchEv = { t: 'w'; v: string; play: number; s: number; end: number; sw: number[]; sr: number[]; ss: number[] }
export type ClickEv = { t: 'c'; src: 'search' | 'entity' | 'chip' | 'related' | 'shorts'; k: string; target: string; pos: number }
/** One use of an AI entrance (k: one of ENTRY_KEYS). Sent from pages whose video, if any, is known not to be made for kids
 *  (the client checks; nothing here names a video). */
export type EntryEv = { t: 'a'; k: string }
const ENTRY = new Set(ENTRY_KEYS)
/** Uses of one entrance one beacon may add (a page view taps a few questions at most). */
export const MAX_ENTRY_PER_KEY = 5
/** Where a 'shorts' click came from (k): the home page Shorts row. */
const SHORTS_KEYS = new Set(['home'])

// ---------------------------------------------------------------- bots and floods

const BOT_UA = /bot|crawl|spider|slurp|archiver|fetch|headless|phantom|puppeteer|playwright|selenium|lighthouse|pagespeed|preview|facebookexternalhit|embedly|whatsapp|telegram|discord|curl|wget|python|httpclient|okhttp|axios|go-http|java\/|libwww|scrapy|monitor|uptime/i

/** Obvious non-humans: bot-like or missing user agent, cross-site posts. */
export function looksAutomated(h: (name: string) => string | undefined, host: string): boolean {
  const ua = h('user-agent') ?? ''
  if (ua.length < 20 || BOT_UA.test(ua)) return true
  const site = h('sec-fetch-site')
  if (site && site !== 'same-origin') return true
  const origin = h('origin')
  if (origin) {
    try {
      if (new URL(origin).host !== host) return true
    } catch {
      return true
    }
  }
  return false
}

/** Per-isolate flood limit (in memory only; nothing is stored). ~30 beacons per IP per minute. */
const hits = new Map<string, number>()
let windowStart = 0
export function overLimit(ip: string, perMinute = 30, now = Date.now()): boolean {
  if (now - windowStart > 60_000) {
    hits.clear()
    windowStart = now
  }
  const n = (hits.get(ip) ?? 0) + 1
  hits.set(ip, n)
  if (hits.size > 50_000) hits.clear() // memory guard
  return n > perMinute
}

// ---------------------------------------------------------------- parsing

const int = (v: unknown, min: number, max: number): number => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : min
}
const buckets = (v: unknown): number[] => {
  if (!Array.isArray(v)) return []
  const out = new Set<number>()
  for (const x of v.slice(0, SEG_MAX)) {
    const n = Number(x)
    if (Number.isInteger(n) && n >= 0) out.add(Math.min(n, SEG_MAX - 1))
  }
  return [...out]
}

/** Search words as stored: NFKC, lowercase, single spaces, ≤ 100 chars; null for things that look personal
 *  (email address, phone or card number, URL) or empty. */
export function normQuery(q: unknown): string | null {
  if (typeof q !== 'string') return null
  const s = q
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
  if (!s) return null
  if (/\S+@\S+\.\S+/.test(s) || looksLikePhoneOrCard(s) || /https?:\/\/|www\./.test(s)) return null
  return s
}

/** A run of digits and separators with 9+ digits (phone, card), unless every number in it is a year
 *  ("1990-1999", "fw 2024 2025", "1960 1970 1980" stay searchable). */
function looksLikePhoneOrCard(s: string): boolean {
  return (s.match(/\d[\d\s().+-]{6,}\d/g) ?? []).some((run) => {
    if (run.replace(/\D/g, '').length < 9) return false
    return !run.split(/\D+/).filter(Boolean).every((n) => /^(1[89]|20)\d\d$/.test(n))
  })
}

/** Body of POST /api/b: {"e": [...]} with watch ("w") and click ("c") events. Invalid events are dropped. */
export function parseBeacon(text: string): (WatchEv | ClickEv | EntryEv)[] {
  if (!text || text.length > MAX_BODY) return []
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return []
  }
  const list = (body as { e?: unknown })?.e
  if (!Array.isArray(list)) return []
  const out: (WatchEv | ClickEv | EntryEv)[] = []
  const watched = new Set<string>()
  let clicks = 0
  const entries = new Map<string, number>()
  for (const raw of list.slice(0, MAX_EVENTS)) {
    if (!raw || typeof raw !== 'object') continue
    const e = raw as Record<string, unknown>
    if (e.t === 'w' && typeof e.v === 'string' && VIDEO_ID_RE.test(e.v)) {
      if (!watched.has(e.v) && watched.size >= MAX_WATCH_VIDEOS) continue
      const ev: WatchEv = {
        t: 'w',
        v: e.v,
        play: e.play ? 1 : 0,
        s: int(e.s, 0, 3600), // one flush covers at most an hour of playback
        end: e.end ? 1 : 0,
        sw: buckets(e.sw),
        sr: buckets(e.sr),
        ss: buckets(e.ss),
      }
      if (ev.play || ev.s || ev.end || ev.sw.length || ev.sr.length || ev.ss.length) {
        watched.add(ev.v)
        out.push(ev)
      }
    } else if (e.t === 'c' && clicks < MAX_CLICKS && (e.src === 'search' || e.src === 'entity' || e.src === 'chip' || e.src === 'related' || e.src === 'shorts')) {
      // related: k = the video the click came from (watch page "related" list), target = the video opened
      // shorts: k = the place of the Shorts row ('home'), target = the Short opened
      const k =
        e.src === 'search' ? normQuery(e.k)
        : e.src === 'related' ? (typeof e.k === 'string' && VIDEO_ID_RE.test(e.k) && e.k !== e.target ? e.k : null)
        : e.src === 'shorts' ? (typeof e.k === 'string' && SHORTS_KEYS.has(e.k) ? e.k : null)
        : typeof e.k === 'string' && SLUG_RE.test(e.k) ? e.k : null
      const target = typeof e.target === 'string' && VIDEO_ID_RE.test(e.target) ? e.target : null
      if (k && target) {
        clicks++
        out.push({ t: 'c', src: e.src, k, target, pos: int(e.pos, 0, 500) })
      }
    } else if (e.t === 'a' && typeof e.k === 'string' && ENTRY.has(e.k)) {
      const n = entries.get(e.k) ?? 0
      if (n < MAX_ENTRY_PER_KEY) {
        entries.set(e.k, n + 1)
        out.push({ t: 'a', k: e.k })
      }
    }
  }
  return out
}

// ---------------------------------------------------------------- writing (one UPSERT per video / click key)

/** Dense count array from bucket indexes ([0, 3] -> [1,0,0,1]). */
const dense = (idx: number[]): string => {
  if (!idx.length) return '[]'
  const a = new Array<number>(Math.max(...idx) + 1).fill(0)
  for (const i of idx) a[i] = 1
  return JSON.stringify(a)
}

/** Element-wise sum of the stored JSON array and a new one (FULL JOIN on the array index; SQLite ≥ 3.39).
 *  The ORDER BY sits inside the aggregate (SQLite ≥ 3.44, checked on local D1): a subquery ORDER BY does not
 *  guarantee the order an aggregate sees its rows. */
const addArray = (col: string, param: string) =>
  `${col} = (SELECT json_group_array(n ORDER BY i) FROM (SELECT COALESCE(a.key, b.key) AS i, COALESCE(a.value, 0) + COALESCE(b.value, 0) AS n
    FROM json_each(bh_video_day.${col}) a FULL JOIN json_each(${param}) b ON a.key = b.key))`

const UPSERT_WATCH = `INSERT INTO bh_video_day (day, video_id, plays, watch_s, ends, seg_watch, seg_rewatch, seg_skip)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
  ON CONFLICT(day, video_id) DO UPDATE SET plays = plays + ?3, watch_s = watch_s + ?4, ends = ends + ?5,
    ${addArray('seg_watch', '?6')}, ${addArray('seg_rewatch', '?7')}, ${addArray('seg_skip', '?8')}`

const UPSERT_CLICK = `INSERT INTO bh_click_day (day, src, k, target, n, pos_sum) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
  ON CONFLICT(day, src, k, target) DO UPDATE SET n = n + ?5, pos_sum = pos_sum + ?6`

const UPSERT_LANG = `INSERT INTO bh_video_lang_day (day, video_id, lang, plays) VALUES (?1, ?2, ?3, ?4)
  ON CONFLICT(day, video_id, lang) DO UPDATE SET plays = plays + ?4`

/**
 * Write one beacon. Watch events count only for exported videos with mfk = 0 (Made For Kids rule); clicks only for
 * exported videos (and existing entities for chip clicks), so forged ids do not create rows.
 * `lang`: the interface language of the request (the route's c.get('lang')). A counted play is also added under it in
 * bh_video_lang_day, in the same batch; a value that is not one of the 11 interface languages is not recorded (the
 * play still counts in bh_video_day).
 * Returns the number of rows written (D1 bills rows written: one per UPSERT).
 */
export async function writeBeacon(db: D1Database, events: (WatchEv | ClickEv | EntryEv)[], lang?: string | null, day = etDay()): Promise<number> {
  if (!events.length) return 0
  const playLang = isLang(lang) ? lang : null
  // the AI's entrances: a daily total per entrance, nothing to look up (no video, no name)
  const uses = new Map<string, number>()
  for (const e of events) if (e.t === 'a') uses.set(e.k, (uses.get(e.k) ?? 0) + 1)
  const rest = events.filter((e): e is WatchEv | ClickEv => e.t !== 'a')
  const entryStmts = [...uses].map(([k, n]) => db.prepare(UPSERT_CLICK).bind(day, 'ai', k, '', n, 0))
  if (!rest.length) {
    if (entryStmts.length) await db.batch(entryStmts)
    return entryStmts.length
  }
  const vids = [...new Set(rest.flatMap((e) => (e.t === 'w' ? [e.v] : e.src === 'related' ? [e.target, e.k] : [e.target])))]
  const slugs = [...new Set(rest.filter((e): e is ClickEv => e.t === 'c' && (e.src === 'entity' || e.src === 'chip')).map((e) => e.k))]
  const [vr, er] = await db.batch<{ id: string; mfk: number | null }>([
    db.prepare(`SELECT v.video_id AS id, v.mfk FROM json_each(?1) j JOIN videos v ON v.video_id = j.value`).bind(JSON.stringify(vids)),
    db.prepare(`SELECT e.slug AS id, NULL AS mfk FROM json_each(?1) j JOIN entities e ON e.slug = j.value`).bind(JSON.stringify(slugs)),
  ])
  const known = new Map((vr.results ?? []).map((r) => [r.id, r.mfk]))
  const ents = new Set((er.results ?? []).map((r) => r.id))

  // merge per key inside the beacon so each key is one UPSERT
  const watch = new Map<string, { play: number; s: number; end: number; sw: Set<number>; sr: Set<number>; ss: Set<number> }>()
  const clicks = new Map<string, { src: string; k: string; target: string; n: number; pos: number }>()
  let secLeft = MAX_BEACON_S
  for (const e of rest) {
    if (e.t === 'w') {
      if (known.get(e.v) !== 0) continue // unknown video or not known to be "not made for kids": no tracking
      if (!watch.has(e.v) && watch.size >= MAX_WATCH_VIDEOS) continue // parseBeacon already holds to this; a caller may not
      const w = watch.get(e.v) ?? { play: 0, s: 0, end: 0, sw: new Set<number>(), sr: new Set<number>(), ss: new Set<number>() }
      w.play = Math.max(w.play, e.play)
      const sec = Math.min(Math.max(0, Math.floor(e.s) || 0), secLeft) // the beacon's seconds, all videos together
      secLeft -= sec
      w.s += sec
      w.end = Math.max(w.end, e.end)
      e.sw.forEach((i) => w.sw.add(i))
      e.sr.forEach((i) => w.sr.add(i))
      e.ss.forEach((i) => w.ss.add(i))
      watch.set(e.v, w)
    } else {
      if (!known.has(e.target)) continue
      if (e.src === 'related' ? !known.has(e.k) : (e.src === 'entity' || e.src === 'chip') && !ents.has(e.k)) continue
      // III.E.4: no tracking of a video marked Made For Kids, clicks included (opened, or the page a related click came
      // from); a video whose status is not known yet still counts here (playback does not: above)
      if (known.get(e.target) === 1 || (e.src === 'related' && known.get(e.k) === 1)) continue
      const key = `${e.src}\u0001${e.k}\u0001${e.target}`
      const c = clicks.get(key) ?? { src: e.src, k: e.k, target: e.target, n: 0, pos: 0 }
      if (c.n >= 3) continue // a page view cannot click the same thing more than a few times
      c.n += 1
      c.pos += e.pos
      clicks.set(key, c)
    }
  }
  const stmts: D1PreparedStatement[] = []
  for (const [v, w] of watch) {
    stmts.push(db.prepare(UPSERT_WATCH).bind(day, v, w.play, w.s, w.end, dense([...w.sw]), dense([...w.sr]), dense([...w.ss])))
    if (w.play && playLang) stmts.push(db.prepare(UPSERT_LANG).bind(day, v, playLang, w.play))
  }
  for (const c of clicks.values()) stmts.push(db.prepare(UPSERT_CLICK).bind(day, c.src, c.k, c.target, c.n, c.pos))
  stmts.push(...entryStmts)
  if (!stmts.length) return 0
  await db.batch(stmts)
  return stmts.length
}

/** Delete aggregates older than the retention window (run from the daily cron). */
export async function pruneBehavior(db: D1Database, now = new Date()): Promise<void> {
  const cutoff = etDay(new Date(now.getTime() - BH_RETENTION_DAYS * 86_400_000))
  await db.batch([
    db.prepare(`DELETE FROM bh_video_day WHERE day < ?1`).bind(cutoff),
    db.prepare(`DELETE FROM bh_click_day WHERE day < ?1`).bind(cutoff),
    db.prepare(`DELETE FROM bh_video_lang_day WHERE day < ?1`).bind(cutoff),
  ])
}

// ---------------------------------------------------------------- reading (operators and later jobs only, never a public page)

export type HotVideoLangs = { video_id: string; plays: number; langs: { lang: string; plays: number }[] }

/** hotVideoLangs: ?1 = first day (YYYY-MM-DD), ?2 = how many videos. */
export const HOT_LANGS = `SELECT video_id, SUM(n) AS plays, json_group_object(lang, n) AS langs
  FROM (SELECT video_id, lang, SUM(plays) AS n FROM bh_video_lang_day WHERE day >= ?1 GROUP BY video_id, lang)
  GROUP BY video_id ORDER BY plays DESC, video_id LIMIT ?2`

/**
 * The `limit` most-played videos of the last `days` ET days (today included) by bh_video_lang_day, each with its plays
 * per interface language, most first. For the translation of the most-watched videos into their viewers' languages
 * (not built yet). One statement: a primary-key range on `day` (only the recent days are read), grouped in memory.
 * Rows read = the (video, language) rows of those days, so `days` is at most 31 and `limit` at most 500; nothing public
 * calls this.
 */
export async function hotVideoLangs(db: D1Database, days = 7, limit = 50, now = new Date()): Promise<HotVideoLangs[]> {
  const d = Math.max(1, Math.min(31, Math.floor(days) || 1))
  const n = Math.max(1, Math.min(500, Math.floor(limit) || 1))
  const since = etDay(new Date(now.getTime() - (d - 1) * 86_400_000))
  const rows = await db.prepare(HOT_LANGS).bind(since, n).all<{ video_id: string; plays: number; langs: string }>()
  return (rows.results ?? []).map((r) => ({
    video_id: r.video_id,
    plays: r.plays,
    langs: Object.entries(JSON.parse(r.langs) as Record<string, number>)
      .map(([lang, plays]) => ({ lang, plays }))
      .sort((a, b) => b.plays - a.plays || a.lang.localeCompare(b.lang)),
  }))
}
