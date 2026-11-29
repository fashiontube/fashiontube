// Embedding job: videos -> vectors of the WRITE profile (AI_EMBED_WRITE, embed-model.ts: g256 = embeddinggemma-2 at 256
// dims -> fashiontube-videos-g256 on
// VEC_G256). Queries read with AI_EMBED_READ, which this job never looks at. Progress lives in D1 videos.embedded_at
// (migration 0003): NULL = to do for the write profile.
//   cron "*/5 * * * *" (wrangler.jsonc)   n = AI_EMBED_CRON_N (default 250)
//   POST /admin/embed?n=500                Authorization: Bearer <ADMIN_TOKEN>; n up to 2000 per call
//        &dry=1                            select + build texts + token estimate only (no AI call, no writes)
//        n=0                               status only: read and write profiles with their indexes, pending (counted
//                                          on the partial indexes only), today, cap, Shorts
// Scope (selectTodo): long videos (is_short = 0) with embedded_at NULL, of channels with band_rank <= AI_EMBED_MAX_BAND
// (unset = all), listed only (channel_only = 0, migration 0008). Live/upcoming rows are included.
// Order: featured band first, then channel score, then newest. Text: title + channel + tier name + summary
// (when labeled) + first 300 chars of the cleaned description (embed-text.ts), sent as DOCUMENTS (the profile's
// document form: g256 behind "title: none | text: ").
// Vector id = video_id, metadata {channel_id, tier, published_at: YYYYMMDD, lang}. Model calls of the profile's batch
// (g256 64) texts, EMBED_PARALLEL calls at a time; each group is upserted and stamped together.
// Switching models (README, AI > Switching the embedding model): AI_EMBED_WRITE = the new profile while AI_EMBED_READ
// keeps the old one, then embedded_at is reset in bounded batches (scripts/embed-reset.sh) and this job fills the new
// index; queries keep using the complete old index until AI_EMBED_READ is flipped. A video that arrives meanwhile is
// in the new index only.
// Daily cap AI_EMBED_DAILY_MAX (default 60,000 videos per ET day, all runs together), counted in KV
// embed:<day>:n (+ embed:<day>:tok: tokens as billed when the model reports them, else estimated). Embedding tokens
// are NOT charged to AI_DAILY_TOKEN_BUDGET (that budget is for chat); $ per M input tokens: g256 0.0017.
// A soft KV lock (embed:lock, 60 s) keeps the cron and an admin call from embedding the same rows twice.
// Shorts (AI_EMBED_SHORTS=1, the VEC_SHORTS binding and AI_EMBED_WRITE=g256: the Shorts index holds g256 vectors only,
// shorts-index.ts; default off): listed, labeled Shorts get vectors in their own index from the same job, same model,
// daily cap and per-run size, after the long videos: a run takes long videos first and fills the rest of its n with
// Shorts (selectTodoShorts, partial index of migration 0012; without that index Shorts are left alone). Text:
// buildShortEmbedText (the "#shorts" family of hashtags dropped).
import { etDay } from '../lib/format'
import { buildEmbedText, buildShortEmbedText, embedMeta } from './embed-text'
import { estTokens } from './text'
import { numVar, type AiBindings } from './types'
import { approxFloorOf, embedDocuments, floorSource, profileById, profileIndex, readProfile, vectorFloor, writeProfile, type EmbedProfile } from './embed-model'
import { SHORTS_PROFILE, shortsIndexOn, shortsQueryOn, shortsWriteOn, upsertShorts } from './shorts-index'

/** The embedding job's vars on top of the AI layer's. */
export type EmbedEnv = AiBindings & {
  AI_EMBED_SHORTS?: string // "1" = Shorts get vectors too (index VEC_SHORTS, write profile g256); default off
}
const shortsFlag = (env: EmbedEnv) => (env.AI_EMBED_SHORTS ?? '').trim() === '1'
/** Shorts are embedded only with AI_EMBED_SHORTS=1, VEC_SHORTS bound, AI_VECTOR not off and AI_EMBED_WRITE=g256. */
export const embedShortsOn = (env: EmbedEnv) => shortsFlag(env) && shortsWriteOn(env)

export const DEFAULT_EMBED_DAILY_MAX = 60_000
export const DEFAULT_EMBED_CRON_N = 250
export const MAX_EMBED_PER_RUN = 2000
/** Model calls in flight at once (a Worker keeps at most 6 connections open; 2000 rows = 16 groups). */
export const EMBED_PARALLEL = 4

export type EmbedRow = {
  video_id: string
  title: string | null
  description: string | null
  published_at: string | null
  tier: string | null
  summary_en: string | null
  summary_zh: string | null
  facts: string | null
  channel_id: string
  channel_name: string | null
  channel_language: string | null
  short?: boolean // a Short (selectTodoShorts): text buildShortEmbedText, vector to VEC_SHORTS
}

/**
 * Next videos to embed. CROSS JOIN pins channels as the outer loop: idx_channels_band gives priority order,
 * the partial index idx_videos_embed_todo gives each channel's pending videos newest first, and only ties are
 * sorted ("TEMP B-TREE FOR LAST 2 TERMS"). A plain JOIN lets SQLite scan + sort every pending row instead
 * (157k local rows: 120 ms vs 10 ms; at 1.1M it would read the whole table on every cron run).
 */
export async function selectTodo(db: D1Database, n: number, maxBand = 9): Promise<EmbedRow[]> {
  const res = await db
    .prepare(
      `SELECT v.video_id, v.title, substr(v.description, 1, 1500) AS description, v.published_at, v.tier,
        v.summary_en, v.summary_zh, v.facts, v.channel_id, c.name AS channel_name, c.language AS channel_language
      FROM channels c CROSS JOIN videos v ON v.channel_id = c.channel_id
      WHERE v.embedded_at IS NULL AND c.band_rank <= ?2 AND v.is_short = 0 AND v.channel_only = 0
      ORDER BY c.band_rank, c.score DESC, c.channel_id, v.published_at DESC
      LIMIT ?1`,
    )
    .bind(n, maxBand)
    .all<EmbedRow>()
  return res.results ?? []
}

/**
 * Next Shorts to embed (AI_EMBED_SHORTS): listed, labeled Shorts without a vector, same order and plan as selectTodo
 * on the partial index idx_videos_embed_todo_shorts (migration 0012; callers check hasShortsTodoIndex first). INDEXED BY:
 * without table statistics SQLite takes idx_videos_channel_shorts (0006: same columns, every Short) instead, which
 * walks each channel's embedded Shorts too. EXPLAIN QUERY PLAN (local copy, 1.22M rows, 0012 applied):
 *   SEARCH c USING INDEX idx_channels_band (band_rank<?)
 *   SEARCH v USING INDEX idx_videos_embed_todo_shorts (channel_id=?)
 *   USE TEMP B-TREE FOR LAST 2 TERMS OF ORDER BY
 */
export async function selectTodoShorts(db: D1Database, n: number, maxBand = 9): Promise<EmbedRow[]> {
  const res = await db
    .prepare(
      `SELECT v.video_id, v.title, substr(v.description, 1, 1500) AS description, v.published_at, v.tier,
        v.summary_en, v.summary_zh, v.facts, v.channel_id, c.name AS channel_name, c.language AS channel_language
      FROM channels c CROSS JOIN videos v INDEXED BY idx_videos_embed_todo_shorts ON v.channel_id = c.channel_id
      WHERE v.embedded_at IS NULL AND c.band_rank <= ?2 AND v.is_short = 1 AND v.channel_only = 0 AND v.label_v IS NOT NULL
      ORDER BY c.band_rank, c.score DESC, c.channel_id, v.published_at DESC
      LIMIT ?1`,
    )
    .bind(n, maxBand)
    .all<EmbedRow>()
  return (res.results ?? []).map((r) => ({ ...r, short: true }))
}

/**
 * The text each video is embedded with (buildEmbedText of selectTodo's columns), by primary key, ≤ 200 ids: admin debug
 * (POST /admin/search-debug&text=1; scripts/vector-ab.mjs judges it). EXPLAIN QUERY PLAN (local copy):
 *   SEARCH v USING INDEX sqlite_autoindex_videos_1 (video_id=?) · LIST SUBQUERY · SEARCH c USING INDEX sqlite_autoindex_channels_1 (channel_id=?)
 */
export async function embedTextsById(db: D1Database, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map()
  const res = await db
    .prepare(
      `SELECT v.video_id, v.title, substr(v.description, 1, 1500) AS description, v.published_at, v.tier,
        v.summary_en, v.summary_zh, v.facts, v.channel_id, c.name AS channel_name, c.language AS channel_language
      FROM videos v JOIN channels c ON c.channel_id = v.channel_id
      WHERE v.video_id IN (SELECT value FROM json_each(?1))`,
    )
    .bind(JSON.stringify(ids.slice(0, 200)))
    .all<EmbedRow>()
  return new Map((res.results ?? []).map((r) => [r.video_id, buildEmbedText(r)]))
}

const SHORTS_TODO_INDEX = 'idx_videos_embed_todo_shorts'
const shortsTodoIndex = new WeakSet<D1Database>() // seen once = there for good (nothing drops it)
/** Migration 0012 applied? Without its partial index the Shorts to-do query and count walk every Short of every channel
 *  (and their INDEXED BY fails). One read of sqlite_master ("SCAN sqlite_master": the schema, a few dozen rows). */
export async function hasShortsTodoIndex(db: D1Database): Promise<boolean> {
  if (shortsTodoIndex.has(db)) return true
  const r = await db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'index' AND name = ?1`).bind(SHORTS_TODO_INDEX).first()
  if (r) shortsTodoIndex.add(db)
  return !!r
}

export type EmbedReport = {
  ok: boolean
  source: 'cron' | 'admin'
  /** the write profile (AI_EMBED_WRITE) this run embedded with */
  profile: EmbedProfile['id']
  dry: boolean
  requested: number
  selected: number
  embedded: number
  batches: number
  tokens: number // as billed (model usage.prompt_tokens); estTokens when not reported and in dry runs
  ms: number
  today: { embedded: number; tokens: number; max: number }
  /** Videos the model refused on their own (set aside with embedded_at = 'failed:<time>'); ids of the first few. */
  failed?: number
  failed_ids?: string[]
  skipped?: 'cap' | 'busy' | 'unconfigured' | 'nothing_to_do'
  error?: string
  sample?: { video_id: string; tokens: number; text: string }[]
  avg_tokens?: number
  /** AI_EMBED_SHORTS on and VEC_SHORTS bound: Shorts of this run (included in selected / embedded / tokens above).
   *  skipped: no_index = migration 0012 missing; profile = AI_EMBED_WRITE is not the Shorts index's profile (g256). */
  shorts?: { selected: number; embedded: number; skipped?: 'no_index' | 'profile' }
}

const LOCK_KEY = 'embed:lock'
const DAY_TTL = { expirationTtl: 60 * 60 * 24 * 3 }

function errText(err: unknown) {
  const m = err instanceof Error ? err.message : String(err)
  return /no such column: embedded_at/i.test(m) ? 'migration 0003_ai.sql not applied (videos.embedded_at missing)' : m.slice(0, 200)
}

/** More texts than this refused in one group of calls reads as the model being down, not as bad texts: stop, stamp nothing. */
const POISON_MAX_PER_GROUP = 8
export const FAILED_PREFIX = 'failed:'

type BatchOut = { vectors: (number[] | null)[]; tokens: number | null; error: unknown }

/**
 * One model call for up to p.batch texts. A text the model cannot take fails the whole call, so on an error
 * each text is asked again alone (twice): the others are stored and only the bad one comes back as null.
 */
async function embedBatch(ai: NonNullable<AiBindings['AI']>, p: EmbedProfile, texts: string[]): Promise<BatchOut> {
  try {
    const r = await embedDocuments(ai, p, texts)
    return { vectors: r.vectors, tokens: r.tokens, error: null }
  } catch (err) {
    const vectors: (number[] | null)[] = []
    let tokens = 0
    for (let k = 0; k < texts.length; k += EMBED_PARALLEL) {
      const part = await Promise.all(
        texts.slice(k, k + EMBED_PARALLEL).map(async (t) => {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              return await embedDocuments(ai, p, [t])
            } catch {
              /* second try below, then null */
            }
          }
          return null
        }),
      )
      for (const p of part) {
        vectors.push(p ? p.vectors[0] : null)
        tokens += p?.tokens ?? 0
      }
    }
    return { vectors, tokens, error: err }
  }
}

export async function runEmbedJob(env: EmbedEnv, o: { n: number; dry?: boolean; source: 'cron' | 'admin' }): Promise<EmbedReport> {
  const t0 = Date.now()
  const day = etDay()
  const nKey = `embed:${day}:n`
  const tKey = `embed:${day}:tok`
  const [nRaw, tRaw] = await Promise.all([env.RL.get(nKey), env.RL.get(tKey)])
  const usedN = Number(nRaw ?? 0) || 0
  const usedT = Number(tRaw ?? 0) || 0
  const max = numVar(env.AI_EMBED_DAILY_MAX, DEFAULT_EMBED_DAILY_MAX)
  const dry = !!o.dry
  const n = Math.max(0, Math.min(Math.floor(o.n), MAX_EMBED_PER_RUN, dry ? MAX_EMBED_PER_RUN : max - usedN))
  const p = writeProfile(env)
  const vec = profileIndex(env, p)
  const rep: EmbedReport = {
    ok: true,
    source: o.source,
    profile: p.id,
    dry,
    requested: o.n,
    selected: 0,
    embedded: 0,
    batches: 0,
    tokens: 0,
    ms: 0,
    today: { embedded: usedN, tokens: usedT, max },
  }
  // Shorts: only into the Shorts index's own profile (a run that writes another profile leaves them alone)
  if (shortsFlag(env) && shortsIndexOn(env)) rep.shorts = shortsWriteOn(env) ? { selected: 0, embedded: 0 } : { selected: 0, embedded: 0, skipped: 'profile' }
  const done = (extra: Partial<EmbedReport> = {}) => {
    Object.assign(rep, extra, { ms: Date.now() - t0 })
    console.log(JSON.stringify({ evt: 'embed', source: rep.source, profile: p.id, dry, embedded: rep.embedded, batches: rep.batches, tokens: rep.tokens, ms: rep.ms, skipped: rep.skipped, error: rep.error,
      ...(rep.shorts ? { shorts: rep.shorts } : {}) }))
    return rep
  }
  if (!dry && n <= 0) return done({ skipped: 'cap' })
  if (!dry && (!vec || !env.AI)) return done({ ok: false, skipped: 'unconfigured', error: `${p.binding} (Vectorize, profile ${p.id}) and AI bindings are required` })
  if (!dry) {
    if (await env.RL.get(LOCK_KEY)) return done({ skipped: 'busy' })
    await env.RL.put(LOCK_KEY, `${o.source}:${t0}`, { expirationTtl: 60 })
  }

  try {
    let rows: EmbedRow[]
    try {
      rows = await selectTodo(env.DB, n, numVar(env.AI_EMBED_MAX_BAND, 9))
      // Shorts fill what the long videos leave of this run (long videos first)
      if (rep.shorts && !rep.shorts.skipped && rows.length < n) {
        if (await hasShortsTodoIndex(env.DB)) {
          const shorts = await selectTodoShorts(env.DB, n - rows.length, numVar(env.AI_EMBED_MAX_BAND, 9))
          rep.shorts.selected = shorts.length
          rows = rows.concat(shorts)
        } else rep.shorts.skipped = 'no_index'
      }
    } catch (err) {
      return done({ ok: false, error: errText(err) })
    }
    rep.selected = rows.length
    if (!rows.length) return done({ skipped: 'nothing_to_do' })
    const texts = rows.map((r) => (r.short ? buildShortEmbedText(r) : buildEmbedText(r)))
    const toks = texts.map((t) => estTokens(t))
    if (dry) {
      const total = toks.reduce((a, b) => a + b, 0)
      return done({
        tokens: total,
        avg_tokens: Math.round((total / rows.length) * 10) / 10,
        sample: rows.slice(0, 3).map((r, i) => ({ video_id: r.video_id, tokens: toks[i], text: texts[i] })),
      })
    }
    const now = new Date().toISOString()
    const batch = p.batch
    const group = batch * EMBED_PARALLEL
    for (let g = 0; g < rows.length; g += group) {
      // EMBED_PARALLEL model calls at once, then one Vectorize upsert and one D1 stamp for the vectors that came back.
      // The model failing stops the run after this group; rows not stamped stay pending and are picked up next run.
      const starts: number[] = []
      for (let i = g; i < Math.min(rows.length, g + group); i += batch) starts.push(i)
      const got = await Promise.all(starts.map((i) => embedBatch(env.AI!, p, texts.slice(i, i + batch))))
      const okRows: EmbedRow[] = []
      const badRows: EmbedRow[] = []
      const vectors: VectorizeVector[] = []
      let okBatches = 0
      let failed: unknown = null
      let firstError: unknown = null
      got.forEach((r, b) => {
        const i = starts[b]
        firstError ??= r.error
        let stored = 0
        rows.slice(i, i + batch).forEach((row, j) => {
          const values = r.vectors[j]
          if (!values) return void badRows.push(row)
          okRows.push(row)
          vectors.push({ id: row.video_id, values, metadata: embedMeta(row) })
          stored++
        })
        if (!stored) return
        rep.tokens += r.tokens ?? toks.slice(i, i + batch).reduce((a, x) => a + x, 0) // billed even if the store below fails
        okBatches++
      })
      // Refused texts next to stored ones are bad texts; nothing stored at all, or many refused, is the model failing.
      const poison = badRows.length > 0 && okRows.length > 0 && badRows.length <= POISON_MAX_PER_GROUP
      if (badRows.length && !poison) failed = firstError ?? new Error('embedding failed')
      try {
        if (vectors.length) {
          // <= batch * EMBED_PARALLEL vectors per upsert (g256 256; Workers limit: 1000); long videos to the
          // write profile's index, Shorts to their own
          const long = vectors.filter((_, k) => !okRows[k].short)
          const shorts = vectors.filter((_, k) => okRows[k].short)
          if (long.length) await vec!.upsert(long)
          if (shorts.length) await upsertShorts(env, shorts)
          const stamped = await env.DB.prepare(`UPDATE videos SET embedded_at = ?1 WHERE video_id IN (SELECT value FROM json_each(?2)) RETURNING video_id`)
            .bind(now, JSON.stringify(okRows.map((r) => r.video_id)))
            .all<{ video_id: string }>()
          // a video the daily update removed while this group was embedded (its row and vector deleted before the upsert
          // above put a vector back) has no row to stamp: its vector leaves the index again (sweep 2026-11-25)
          const kept = new Set((stamped.results ?? []).map((r) => r.video_id))
          const gone = okRows.filter((r) => !kept.has(r.video_id))
          if (gone.length) {
            const gl = gone.filter((r) => !r.short).map((r) => r.video_id)
            const gs = gone.filter((r) => r.short).map((r) => r.video_id)
            if (gl.length) await vec!.deleteByIds(gl).catch((err) => console.error('embed gone delete', errText(err)))
            if (gs.length) await env.VEC_SHORTS?.deleteByIds(gs).catch((err) => console.error('embed gone delete shorts', errText(err)))
            console.log(JSON.stringify({ evt: 'embed_gone', n: gone.length, ids: gone.slice(0, 5).map((r) => r.video_id) }))
          }
          rep.embedded += okRows.length - gone.length
          rep.batches += okBatches
          if (rep.shorts) rep.shorts.embedded += shorts.length - gone.filter((r) => r.short).length
        }
        if (poison) {
          // Set aside so they do not come back first on every run. Find: embedded_at LIKE 'failed:%'; retry: set NULL.
          const ids = badRows.map((r) => r.video_id)
          await env.DB.prepare(`UPDATE videos SET embedded_at = ?1 WHERE video_id IN (SELECT value FROM json_each(?2))`)
            .bind(FAILED_PREFIX + now, JSON.stringify(ids))
            .run()
          rep.failed = (rep.failed ?? 0) + ids.length
          rep.failed_ids = [...(rep.failed_ids ?? []), ...ids].slice(0, 20)
          console.error('embed refused', ids.join(','), errText(firstError))
        }
      } catch (err) {
        failed ??= err
      }
      if (failed) {
        rep.ok = false
        rep.error = errText(failed)
        console.error('embed group failed', g / group, rep.error)
        break
      }
    }
    return done()
  } finally {
    if (!dry) {
      await Promise.all([
        rep.embedded ? env.RL.put(nKey, String(usedN + rep.embedded), DAY_TTL) : null,
        rep.tokens ? env.RL.put(tKey, String(usedT + rep.tokens), DAY_TTL) : null,
        env.RL.delete(LOCK_KEY),
      ]).catch((err) => console.error('embed kv', String(err)))
      rep.today = { embedded: usedN + rep.embedded, tokens: usedT + rep.tokens, max }
    }
  }
}

/** One profile in the status: model, dims, its index (binding, name, describe() = vectorCount …) and, for the read
 *  profile, the floors in use (exact cosine, and the approximate fallback's). A var that names no profile is shown (`unknown`) and the default is used. */
async function profileStatus(env: EmbedEnv, p: EmbedProfile, role: 'read' | 'write', described: Map<Vectorize, Promise<unknown>>) {
  const raw = (role === 'read' ? env.AI_EMBED_READ : env.AI_EMBED_WRITE) ?? ''
  const ix = profileIndex(env, p)
  if (ix && !described.has(ix)) described.set(ix, ix.describe().catch((err) => ({ error: String(err).slice(0, 200) })))
  return {
    profile: p.id,
    ...(raw.trim() && !profileById(raw) ? { unknown: raw.trim().slice(0, 40) } : {}),
    model: p.model,
    dims: p.dims,
    binding: p.binding,
    index_name: p.index,
    bound: !!ix,
    index: ix ? await described.get(ix) : null,
    ...(role === 'read' ? { floor: vectorFloor(env, p), approx_floor: approxFloorOf(env, p), floor_from: floorSource(env, p) } : { batch: p.batch, usd_per_m_tokens: p.pricePerM }),
  }
}

/** n=0 on the admin route. Both profiles (read: what queries use; write: what this job fills) with their indexes;
 *  index.vectorCount is how many vectors each holds (Vectorize counts with a short delay). pending = long videos still
 *  to embed with the write profile, counted on the partial index idx_videos_embed_todo only (INDEXED BY: "SCAN videos
 *  USING INDEX idx_videos_embed_todo", its entries, never the table; 863k entries in 24 ms on the local copy). The
 *  top-level model / dims / vectorize / index are the write profile's (as before profiles). full (&full=1) adds done and
 *  failed, which scan the whole videos table: about 8 s on 1.2M rows, and D1 runs one query at a time, so every page
 *  that is not edge-cached waits or fails meanwhile (seen 11-14: /shorts 500). Never on a schedule, and not while the
 *  site is busy. */
export async function embedStatus(env: EmbedEnv, full = false) {
  const day = etDay()
  const [nRaw, tRaw] = await Promise.all([env.RL.get(`embed:${day}:n`), env.RL.get(`embed:${day}:tok`)])
  let counts: { pending: number; done?: number; failed?: number } | { error: string }
  try {
    const p = await env.DB.prepare(`SELECT COUNT(*) AS pending FROM videos INDEXED BY idx_videos_embed_todo
      WHERE embedded_at IS NULL AND is_short = 0 AND channel_only = 0`).first<{ pending: number }>()
    counts = { pending: p?.pending ?? 0 }
    if (full) {
      const r = await env.DB.prepare(`SELECT SUM(embedded_at IS NOT NULL AND embedded_at NOT LIKE 'failed:%') AS done, SUM(embedded_at LIKE 'failed:%') AS failed FROM videos`).first<{ done: number; failed: number }>()
      counts = { pending: p?.pending ?? 0, done: r?.done ?? 0, failed: r?.failed ?? 0 }
    }
  } catch (err) {
    counts = { error: errText(err) }
  }
  const described = new Map<Vectorize, Promise<unknown>>()
  const wp = writeProfile(env)
  const [read, write] = await Promise.all([profileStatus(env, readProfile(env), 'read', described), profileStatus(env, wp, 'write', described)])
  return {
    model: wp.model,
    dims: wp.dims,
    vectorize: write.bound,
    ai: !!env.AI,
    index: write.index,
    read,
    write,
    videos: counts,
    today: { day, embedded: Number(nRaw ?? 0) || 0, tokens: Number(tRaw ?? 0) || 0, max: numVar(env.AI_EMBED_DAILY_MAX, DEFAULT_EMBED_DAILY_MAX) },
    shorts: await shortsEmbedStatus(env),
  }
}

/** Shorts in the status: the flag, the index, its profile, whether it is written / queried now, and pending, counted
 *  on the partial index of migration 0012 only ("SCAN videos USING INDEX idx_videos_embed_todo_shorts": its entries,
 *  never the table; 228k entries in 6 ms on the local copy); before 0012 no count at all. */
async function shortsEmbedStatus(env: EmbedEnv) {
  let pending: number | { error: string }
  try {
    if (!(await hasShortsTodoIndex(env.DB))) pending = { error: 'migration 0012_embed_todo_shorts.sql not applied' }
    else {
      const p = await env.DB.prepare(`SELECT COUNT(*) AS pending FROM videos INDEXED BY idx_videos_embed_todo_shorts
        WHERE embedded_at IS NULL AND is_short = 1 AND channel_only = 0 AND label_v IS NOT NULL`).first<{ pending: number }>()
      pending = p?.pending ?? 0
    }
  } catch (err) {
    pending = { error: errText(err) }
  }
  const index = env.VEC_SHORTS ? await env.VEC_SHORTS.describe().catch((err) => ({ error: String(err).slice(0, 200) })) : null
  return {
    enabled: embedShortsOn(env), // the job adds Shorts (flag, binding, AI_EMBED_WRITE = profile)
    flag: shortsFlag(env),
    vectorize: !!env.VEC_SHORTS,
    profile: SHORTS_PROFILE,
    query: shortsQueryOn(env), // the agent reads them (binding, AI_EMBED_READ = profile)
    index,
    pending,
  }
}

/** Cron entry (src/ai/worker.ts). */
export async function scheduledEmbed(env: EmbedEnv): Promise<EmbedReport> {
  const rep = await runEmbedJob(env, { n: numVar(env.AI_EMBED_CRON_N, DEFAULT_EMBED_CRON_N), source: 'cron' })
  if (!rep.ok && rep.error && rep.skipped !== 'unconfigured') console.error('embed cron', rep.error) // unconfigured: one log line, no error spam
  return rep // the cron's sitemap step reads rep.error (did D1 refuse work in this run?)
}

/** Constant-time comparison of two secrets (hash first so lengths do not leak). */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder()
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))])
  const u = new Uint8Array(x)
  const v = new Uint8Array(y)
  let d = 0
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i]
  return d === 0
}
