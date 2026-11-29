// Hybrid retrieval for the /search page (long videos). The page's keyword search (lib/db searchVideos: FTS5, f.rank,
// unchanged) is fused with the Vectorize nearest neighbours of the query by the agent's merge (rank.ts fuseHybrid).
// The Shorts row and the channel list stay keyword-only (Shorts have no vectors). Nothing here looks at YouTube
// view or like counts (Developer Policies III.E.4): ranks come from bm25 and cosine similarity only.
//   window      the first SEARCH_WINDOW (72 = 3 pages) keyword hits and up to 72 vector hits are fused; the result
//               list is that fused list followed by the remaining keyword hits in keyword order (minus the vector hits
//               already placed above), so paging stays stable and every keyword hit is still reachable. The route
//               passes `arrange` (src/search/logic.arrangeResults) to put the window in the page's order: duplicates
//               collapsed, short brand clips held back for concept queries, ≤ 2 per channel in the first 12.
//   late        when the vector branch timed out, the page asks GET /api/search/semantic (src/index.tsx), which waits
//               longer for the same cached query vector and returns the hits not in keywordWindowIds().
//   listing     vector hits are listed videos only (channel_only = 0, is_short = 0: videosByIds listedOnly); keyword
//               hits keep today's rule (channel-only videos do appear in search).
//   profile     the query is embedded with the read profile (AI_EMBED_READ, embed-model.ts) and looked up in that
//               profile's index, scored by exact cosine (vec-score.ts: Vectorize's own scores are approximate; the
//               approximate order with its floor when the exact stage misses AI_VECTOR_EXACT_MS); hits under the floor
//               (vectorFloor: q256 0.56, g256 0.76, or SEARCH_VECTOR_MIN_SCORE) are dropped. The 72 hits are > 50, so
//               the exact stage also reads the approximate candidates past the exact 50 back with getByIds.
//   cost fence  the query vector is cached at the edge (caches.default) by profile + normalized query for 30 days. Only
//               cache misses call the model; they count in KV searchvec:<ET day>:n against SEARCH_VECTOR_DAILY_MAX
//               (default 100,000, "0" = off), and past the cap the page silently stays keyword-only. One query embedding
//               is ~25-30 tokens (prompt included), well under $0.000001; each Vectorize query adds 256 queried dimensions.
//   latency     the vector branch (cache or cap read + embedding + Vectorize query) runs in parallel with the keyword
//               query and races SEARCH_VECTOR_TIMEOUT_MS. On timeout or error the page is keyword-only and is not
//               edge-cached (the route sets Cache-Control: no-store); a late embedding still lands in the cache. When
//               the keyword side found nothing (a sentence with words no title has: "show me … please") the page has
//               nothing to paint before the vector hits, so it waits for the same vector up to SEARCH_VECTOR_ALONE_MS
//               and lists them as its results (it used to say "Nothing in the library" and then show the same hits
//               under it as "More matches"); later than that, the late results as before.
//   off when    the read profile's index or AI not bound, AI_VECTOR=off, the mock (AI_PROVIDER=mock, or auto on
//               localhost), cap 0. An empty or half-filled index just returns fewer or no vector hits: keyword results
//               as before.
//   modes       ?sort=new, ?date=, ?len= (src/search/logic.ts SearchMode): the same keyword and vector halves, from
//               bounded sources, never YouTube's counts (searchByMode below). The default mode is the code above,
//               unchanged.
//   recent      a bare house or designer name (search/logic.ts bareName: "dior", "Bottega Veneta") also takes its best
//               keyword matches among the recent walk's long videos of 3 minutes or more (recentMatches), RECENT_N not
//               already in the window, every other place from the top (logic.ts withRecent): bm25 over 13,000 Dior
//               videos put decade-old short clips first and left the house's new shows out of the window
//   tier        ?tier= in a small tier (db.TIER_WALK_MAX) ranks the query's matches among the tier's videos (tierMatches:
//               exact, no video rows read); a larger tier, or a walk that could not be read, takes the keyword search
//               over its SEARCH_FILTER_CAP best matches, and the page says so where that list ends (markPartial). The
//               vector half is filtered by tier in Vectorize either way.
import { ftsRowid } from '../ingest/label'
import * as q from '../lib/db'
import { composeWindow, fitsFilters, isDefaultMode, lenRange, mergeNewest, type Prepared, type SearchMode, sinceDayNum, sinceIso, type TierWalk, type Walk, walkCovers, walkPick, type Win, withoutFacts, withRecent } from '../search/logic'
import { normQuery, queryVector } from './qvec'
import { fuseHybrid } from './rank'
import type { Filters } from './retrieve'
import { numVar, type AiBindings } from './types'
import { getIndex, vectorFloor, VectorizeIndex } from './vector'

/** Keyword hits and vector hits fused per query (3 pages of 24). Vectorize topK max is 100. */
export const SEARCH_WINDOW = 72
export const SEARCH_VECTOR_TIMEOUT_MS = 2000 // 11-14: first-time queries took 0.15-3.4 s (median 0.9 s); 1.5 s lost about 1 in 6
/** The wait for the vector hits, from the start of the search, when the keyword side found nothing: the page has no
 *  other result to show. As long as the agent's longest wait for a query vector (qvec.ts UNTIL_MAX_MS); the late
 *  results (GET /api/search/semantic, up to 10 s more) take over past it. */
export const SEARCH_VECTOR_ALONE_MS = 6000
export const DEFAULT_SEARCH_VECTOR_DAILY_MAX = 100_000
// The relevance floor (vector hits below it are dropped: a query about nothing in the library still has 72 nearest
// neighbours) belongs to the embedding profile: embed-model.ts PROFILES[…].floor on exact cosine, approxFloor on
// Vectorize's approximate scores (the fallback), read with vectorFloor(env). q256: 0.55 was measured 11-14 on approximate
// scores with POST /admin/search-debug, 45 queries in English, Chinese, Japanese and French (relevant hits 0.57 and up,
// top hit 0.59-0.79; off-topic queries such as bitcoin price, iphone review, kubernetes, random letters peaked at
// 0.40-0.55); on exact cosine it is 0.56 (the benchmark's figure; exact runs 0.02-0.07 over approximate on q256). g256:
// 0.73 exact is the benchmark's estimate (docs/embed-bench-2026-11-15.md, section 4), 0.54 approximate from production
// 11-15. SEARCH_VECTOR_MIN_SCORE overrides the exact floor (0 = keep all).

/** ok = vector hits merged · empty = index had no match (empty / backfill) · off = not configured or cap 0 ·
 *  cap = daily cap reached · timeout / error = vector branch failed (page not edge-cached). */
export type VectorState = 'ok' | 'empty' | 'off' | 'cap' | 'timeout' | 'error'

export type SearchCtx = { env: AiBindings; hostname: string; waitUntil(p: Promise<unknown>): void }

// The cached query vector (edge cache, daily cap) lives in qvec.ts, shared with the agent.
export { normQuery }

/** Vector hits (best first) and the reason when there are none. `late` (state "timeout" only): the same vector branch,
 *  still running, for a caller that has nothing else to show (vectorWithin); it never rejects. */
type VectorIds = { ids: string[]; state: VectorState; late?: Promise<{ ids: string[]; state: VectorState }> }

/** Vector hits for a /search query (best first, ≤ n), or [] with the reason. Never throws, never exceeds the timeout. */
export async function searchVectorIds(ctx: SearchCtx, query: string, f: Filters, n: number): Promise<VectorIds> {
  const index = getIndex(ctx.env, ctx.hostname)
  const max = numVar(ctx.env.SEARCH_VECTOR_DAILY_MAX, DEFAULT_SEARCH_VECTOR_DAILY_MAX)
  const text = normQuery(query)
  if (!(index instanceof VectorizeIndex) || max <= 0 || !text) return { ids: [], state: 'off' }
  const work = (async () => {
    const got = await queryVector({ env: ctx.env, hostname: ctx.hostname, profile: index.profile }, text, max)
    if (got === 'cap') return { ids: [] as string[], state: 'cap' as VectorState }
    const min = vectorFloor(ctx.env, index.profile)
    const ids = (await index.queryScored(got.v, f, n)).filter((m) => m.score >= min).map((m) => m.id)
    return { ids, state: (ids.length ? 'ok' : 'empty') as VectorState, writes: got.writes }
  })()
  // keep the Worker alive for a late embedding (after a timeout) and the cache/counter writes
  try {
    ctx.waitUntil(work.then((r) => ('writes' in r ? r.writes : undefined)).catch(() => undefined))
  } catch {
    /* no execution context (tests) */
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), SEARCH_VECTOR_TIMEOUT_MS)
  })
  try {
    const r = await Promise.race([work, timeout])
    if (r === 'timeout') {
      console.error('search vector timeout', SEARCH_VECTOR_TIMEOUT_MS)
      const late = work.then(
        (x) => ({ ids: x.ids, state: x.state }),
        (err) => (console.error('search vector', String(err).slice(0, 200)), { ids: [] as string[], state: 'error' as VectorState }),
      )
      return { ids: [], state: 'timeout', late }
    }
    return { ids: r.ids, state: r.state }
  } catch (err) {
    console.error('search vector', String(err).slice(0, 200))
    return { ids: [], state: 'error' }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** A timed-out vector branch (searchVectorIds `late`) waited for `ms` more: its hits, or the timeout as it was. */
async function vectorWithin(v: VectorIds, ms: number): Promise<VectorIds> {
  if (!v.late || ms <= 0) return v
  let timer: ReturnType<typeof setTimeout> | undefined
  const out = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
  })
  try {
    const r = await Promise.race([v.late, out])
    return r === 'timeout' ? v : r
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** D1 refused the work (overloaded, connection lost, reset): the same query answers a moment later. */
const D1_BUSY = /D1 DB is overloaded|D1_ERROR: Network connection lost|D1 DB reset/i

/** A read of the result window failed (the keyword hits, or the cards of the vector hits). When D1 refused the work the
 *  error is passed on, so the page answers "busy" (or serves its kept copy) and nothing is stored; read as "no hits", the
 *  page says "Nothing in the library" and that answer is kept in KV for up to 6 hours (the likely story of
 *  /search?q=abaya on production at 02:5x UTC 2026-11-26, just after a 6 s query: "Nothing in the library", while the
 *  library has 38+ abaya videos and the same address lists them now). Any other error is logged and reads as no hits. */
function keywordFailed(err: unknown, what = 'fts error'): void {
  if (D1_BUSY.test(String(err))) throw err
  console.error(what, String(err).slice(0, 200))
}

/** The page's own order for one result window (src/search/logic.arrangeResults: duplicates collapsed, short brand
 *  clips held back for concept queries, at most 2 per channel in the first 12). It must give the same order for the
 *  same window on every page, so paging stays stable. */
export type Arrange = (cards: q.VideoCard[]) => Prepared<q.VideoCard> | Promise<Prepared<q.VideoCard>>

/** One page of long videos. hasNext: set when the mode knows it (otherwise a full page has a next one); partial: a
 *  filtered search ranked only the SEARCH_FILTER_CAP best matches and its list ended on this page (the page says so). */
export type LongResult = { videos: q.VideoCard[]; vector: VectorState; hasNext?: boolean; partial?: boolean; win?: Win<q.VideoCard> }
/** tierWalk: the tier's videos for an exact tier filter (search/data.ts tierWalk); without it a tier takes the capped
 *  statement. bare: is the query a bare house or designer name (search/logic.ts bareName; the search page only: the
 *  plain search takes the recent side, recentMatches). */
type LongOpts = { tier?: string; handle?: string; page: number; size: number; arrange?: Arrange; tierWalk?: () => Promise<TierWalk | null>; bare?: () => Promise<boolean> }

/** Where a window's keyword hits come from: the first n as cards in keyword order, and the ids after an offset. */
type KwSource = { top(n: number): Promise<q.VideoCard[]>; after(offset: number, limit: number): Promise<string[]> }
/** What the vector half keeps: upload date (Vectorize filters by day, cards are checked again) and length (not in
 *  Vectorize metadata: checked on the cards); n = how many nearest neighbours to ask for. recent: the bare name's recent
 *  side (recentMatches), ids in rank order. */
type VecRule = { since: string | null; len: SearchMode['len']; n: number; recent?: () => Promise<string[]> }

/** The recent side of a bare name: how many of its recent matches join the window (one page), and the shortest length
 *  that counts (the window's "substantial" length, logic.ts windowScores). */
export const RECENT_N = 24
export const RECENT_MIN_SEC = 180

/**
 * A query's best keyword matches among the recent walk's long videos of RECENT_MIN_SEC or more (search/data.ts
 * recentWalk: the last WALK_DAYS days, ≤ WALK_MAX, kept in KV for everyone), in keyword rank order, at most
 * RECENT_N × 2 (some are in the window already or channel-only). One query over the query's doclist (db.ftsAmongStmt,
 * ranked: the cost of an ordinary search, no video rows read; "dior" on production 2026-11-29: about 17,700 index rows
 * per pass, 50-600 ms, plan SCAN video_fts VIRTUAL TABLE INDEX 32:M · LIST SUBQUERY · BLOOM FILTER). [] without a walk.
 */
export async function recentMatches(db: D1Database, query: string, walk: Walk | null): Promise<string[]> {
  if (!walk) return []
  const rows = walk.rows.filter((r) => (r.duration_sec ?? 0) >= RECENT_MIN_SEC)
  const stmt = q.ftsAmongStmt(db, query, rows.map((r) => r.rid), true, RECENT_N * 2)
  if (!stmt) return []
  const by = new Map(rows.map((r) => [r.rid, r.video_id]))
  return ((await stmt.all<{ rid: string | number }>()).results ?? []).map((x) => by.get(String(x.rid))).filter((id): id is string => !!id)
}
/** Vectorize's topK limit (vector.ts TOPK_MAX): a length filter asks for more, as it drops some after hydration. */
const VECTOR_TOPK_MAX = 100

/**
 * One page of long-video results for /search: keyword hits, fused with vector hits when available, then `arrange`d.
 * Pages slice the arranged window; past it, the remaining keyword hits follow in keyword order (minus anything placed
 * above), so every keyword hit stays reachable. `mode` other than the default: searchByMode.
 */
export async function searchLongVideos(
  ctx: SearchCtx,
  query: string,
  o: LongOpts & { mode?: SearchMode; walk?: () => Promise<Walk | null> },
): Promise<LongResult> {
  if (o.mode && !isDefaultMode(o.mode)) return searchByMode(ctx, query, { ...o, mode: o.mode })
  const db = ctx.env.DB
  const opts = { tier: o.tier, handle: o.handle, short: false }
  const exact = (o.handle && (await channelKeyword(db, query, o.handle, o.tier))) || (!o.handle && (await tierKeyword(db, query, o))) || null
  const kw: KwSource = exact || {
    top: (n) =>
      q.searchVideos(db, query, { ...opts, limit: n, offset: 0, extra: q.SEARCH_EXTRA }).catch((err) => {
        keywordFailed(err)
        return [] as q.VideoCard[]
      }),
    after: (offset, limit) => q.searchVideoIds(db, query, { ...opts, limit, offset }).catch((err) => (keywordFailed(err), [] as string[])),
  }
  // a bare name in the plain search (no tier, no channel): its recent matches join the window
  const recent = !o.tier && !o.handle && o.bare && o.walk ? async () => ((await o.bare!()) ? recentMatches(db, query, await o.walk!()) : []) : undefined
  const r = await windowed(ctx, query, o, kw, { since: null, len: 'any', n: SEARCH_WINDOW, recent })
  // a tier on the plain statement ranks only the SEARCH_FILTER_CAP best matches (a large tier, the walk unread, or a
  // channel too large for channelMatches); a handle no channel has found nothing for another reason
  const capped = !exact && !!o.tier && (!o.handle || !!(await q.channelByHandle(db, o.handle).catch(() => null)))
  return capped ? markPartial(db, query, o, r) : r
}

/** A capped search (db.SEARCH_FILTER_CAP) whose list ends on this page while the query has more matches than the cap
 *  may have left matches of the filters out: the page says the filters were applied to the best matches only. */
async function markPartial(db: D1Database, query: string, o: LongOpts, r: LongResult): Promise<LongResult> {
  const partial = r.videos.length < o.size && (await q.matchesMoreThan(db, query, q.SEARCH_FILTER_CAP).catch(() => false))
  return partial ? { ...r, partial } : r
}

/**
 * A keyword search inside one small tier (search/data.ts tierWalk, db.TIER_WALK_MAX): the ids of the query's matches
 * among the tier's long videos or its Shorts, in keyword rank order, from one query over the query's doclist
 * (db.ftsAmongStmt, ranked). The plain statement read the video row of every match in rank order to test the tier, so a
 * broad word in a small tier read nearly all of them ("makeup" in tier J: 91,795 matches, 7,955 videos in the tier;
 * 0.8 s warm and 10-15 s cold on a local copy, 2026-11-25). Same videos, same order. null when there is no walk or the
 * tier is too large for one (the caller takes the capped statement).
 */
export async function tierMatches(db: D1Database, query: string, walk: TierWalk | null, short: boolean): Promise<string[] | null> {
  if (!walk || walk.big) return null
  const byRid = new Map(walk.rows.filter((r) => r.short === short).map((r) => [r.rid, r.video_id]))
  const stmt = q.ftsAmongStmt(db, query, [...byRid.keys()], true)
  if (!stmt) return []
  return ((await stmt.all<{ rid: string | number }>()).results ?? []).map((x) => byRid.get(String(x.rid))).filter((id): id is string => !!id)
}

/** The keyword side of a search inside one small tier (tierMatches), or null for the capped statement. */
async function tierKeyword(db: D1Database, query: string, o: LongOpts): Promise<KwSource | null> {
  if (!o.tier || !o.tierWalk) return null
  const ids = await tierMatches(db, query, await o.tierWalk(), false).catch((err) => {
    keywordFailed(err)
    return [] as string[]
  })
  if (!ids) return null
  return {
    top: async (n) => q.videosByIds(db, ids.slice(0, n), { extra: q.SEARCH_EXTRA }).catch((err) => (keywordFailed(err, 'search cards'), [] as q.VideoCard[])),
    after: async (offset, limit) => ids.slice(offset, offset + limit),
  }
}

/**
 * A keyword search inside one channel (?channel=@handle): the ids of the query's matches among the channel's long videos
 * or its Shorts, in keyword rank order, from one query over the query's doclist (db.ftsAmongStmt, ranked). The plain
 * statement ranks every match of the query and reads each one's video row to test the channel, so a common word in a
 * small channel read tens of thousands of rows (/search?q=runway&channel=@CHANEL: 6.3 s on production, 2026-11-25, for
 * 4 results; the page's Shorts row did it once more). Same videos, same order. null (the plain statement) for a handle no
 * channel has or a channel over CHANNEL_AMONG_MAX videos.
 */
export async function channelMatches(db: D1Database, query: string, handle: string, o: { tier?: string; short: boolean }): Promise<string[] | null> {
  const ch = await q.channelByHandle(db, handle).catch(() => null)
  if (!ch) return null
  const rows = (await q.channelVideoIdsStmt(db, ch.channel_id, q.CHANNEL_AMONG_MAX + 1).all<{ video_id: string; is_short: number; tier: string | null }>()).results ?? []
  if (rows.length > q.CHANNEL_AMONG_MAX) return null
  const byRid = new Map(rows.filter((r) => !!r.is_short === o.short && (!o.tier || r.tier === o.tier)).map((r) => [ftsRowid(r.video_id), r.video_id]))
  const stmt = q.ftsAmongStmt(db, query, [...byRid.keys()], true)
  if (!stmt) return []
  return ((await stmt.all<{ rid: string | number }>()).results ?? []).map((x) => byRid.get(String(x.rid))).filter((id): id is string => !!id)
}

/** The keyword side of a search inside one channel (channelMatches), or null for the plain statement. */
async function channelKeyword(db: D1Database, query: string, handle: string, tier?: string): Promise<KwSource | null> {
  const ids = await channelMatches(db, query, handle, { tier, short: false }).catch((err) => {
    keywordFailed(err)
    return [] as string[]
  })
  if (!ids) return null
  return {
    top: async (n) => q.videosByIds(db, ids.slice(0, n), { extra: q.SEARCH_EXTRA }).catch(() => [] as q.VideoCard[]),
    after: async (offset, limit) => ids.slice(offset, offset + limit),
  }
}

/** The hybrid window: the first SEARCH_WINDOW keyword hits fused with the vector hits, arranged, then sliced. */
async function windowed(ctx: SearchCtx, query: string, o: LongOpts, kw: KwSource, rule: VecRule): Promise<LongResult> {
  const db = ctx.env.DB
  const start = (o.page - 1) * o.size
  const vectorSide = async () => {
    const f: Filters = o.tier ? { tiers: [o.tier] } : {}
    if (rule.since) f.since = sinceDayNum(rule.since)
    if (o.handle) {
      const ch = await q.channelByHandle(db, o.handle).catch(() => null)
      if (!ch) return { ids: [] as string[], state: 'off' as VectorState } // unknown handle: the keyword side finds nothing either
      f.channelId = ch.channel_id
    }
    return searchVectorIds(ctx, query, f, rule.n)
  }
  const t0 = Date.now()
  // the recent side reads like a keyword search; when it fails the window is the one it was (logged)
  const recentSide = rule.recent ? rule.recent().catch((err) => (console.error('search recent', String(err).slice(0, 200)), [] as string[])) : Promise.resolve([] as string[])
  const [vec0, top, recentIds] = await Promise.all([vectorSide(), kw.top(SEARCH_WINDOW), recentSide])
  // no keyword hit: nothing to paint before the vector hits, so the page waits for them (SEARCH_VECTOR_ALONE_MS from the
  // start) and lists them as its results, rather than "Nothing in the library" with the same hits late below it
  const vec = !top.length && vec0.late ? await vectorWithin(vec0, SEARCH_VECTOR_ALONE_MS - (Date.now() - t0)) : vec0

  // the window: keyword hits alone, or fused with the vector hits; a bare name's recent matches every other place
  let windowCards = top
  const inTop = new Set(top.map((v) => v.video_id))
  const inVec = new Set(vec.ids)
  const recentNew = recentIds.filter((id) => !inTop.has(id) && !inVec.has(id)).slice(0, RECENT_N)
  const want = [...vec.ids.filter((id) => !inTop.has(id)), ...recentNew]
  if (want.length) {
    // the vector hits' and the recent matches' cards in one read (≤ SEARCH_WINDOW + RECENT_N ids, primary key)
    const extra = (await q.videosByIds(db, want, { listedOnly: true, extra: q.SEARCH_EXTRA }).catch((err) => (keywordFailed(err, 'search cards'), [] as q.VideoCard[]))).filter((v) =>
      fitsFilters(v, rule.since, rule.len),
    )
    const cards = new Map<string, q.VideoCard>([...top, ...extra].map((v) => [v.video_id, v]))
    if (vec.ids.length)
      windowCards = fuseHybrid(
        vec.ids.filter((id) => cards.has(id)),
        top.map((v) => v.video_id),
      ).map((id) => cards.get(id)!)
    const fresh = recentNew.map((id) => cards.get(id)).filter((v): v is q.VideoCard => !!v)
    if (fresh.length) windowCards = withRecent(windowCards, fresh)
  }
  const placed = new Set(windowCards.map((v) => v.video_id))
  // the labels' names (q.SEARCH_EXTRA) are for the order only: not kept with the page's data
  const prep = o.arrange ? await o.arrange(windowCards) : null
  const win0 = prep ? { ...prep, cards: prep.cards.map(withoutFacts) } : null
  const ordered = win0 ? composeWindow(win0) : windowCards.map(withoutFacts)
  const videos = ordered.slice(start, start + o.size)
  const fill: q.VideoCard[] = []
  if (videos.length < o.size && top.length === SEARCH_WINDOW) {
    // past the window: the remaining keyword hits in keyword order, minus the vector hits already placed above
    const t = Math.max(0, start - ordered.length)
    const need = o.size - videos.length
    const ids = await kw.after(SEARCH_WINDOW, t + need + (placed.size - top.length))
    fill.push(...(await q.videosByIds(db, ids.filter((id) => !placed.has(id)).slice(t, t + need)).catch(() => [] as q.VideoCard[])))
    videos.push(...fill)
  }
  // a page that shows part of the window keeps the whole window, so each reader's order (search/logic.ts readerPage:
  // the language prior) is made at render from the same data: `videos` is that order without a reader
  const win = win0 && start < ordered.length ? { ...win0, start, size: o.size, fill } : undefined
  return { videos, vector: vec.state, ...(win ? { win } : {}) }
}

/** The query's matches among the recent walk's videos inside the filters (ranked: keyword rank order; otherwise in no
 *  particular order). One D1 query over the query's doclist (db.ftsAmongStmt). */
async function walkMatches(db: D1Database, query: string, walk: Walk, f: Parameters<typeof walkPick>[1], ranked: boolean) {
  const rows = walkPick(walk, f)
  const stmt = q.ftsAmongStmt(db, query, rows.map((r) => r.rid), ranked)
  if (!stmt) return []
  const by = new Map(rows.map((r) => [r.rid, r]))
  const res = (await stmt.all<{ rid: string | number }>()).results ?? []
  return res.map((x) => by.get(String(x.rid))).filter((r): r is NonNullable<typeof r> => !!r)
}

/**
 * /search with ?sort=new, ?date= or ?len= (search/logic.ts SearchMode). Never YouTube view or like counts.
 *   relevance + this week / this month   the walk's videos in the window that match, in keyword rank order (exact: the
 *                                        walk holds every long video of the last WALK_DAYS days), fused with vector
 *                                        hits from the same window and arranged as usual
 *   relevance + this year and/or length  the keyword search with the filters in SQL over its SEARCH_FILTER_CAP best
 *                                        matches (db.searchStmt), fused and arranged as usual; `partial` when that cap
 *                                        may have hidden matches and the list ends on this page (markPartial)
 *   newest (any filters)                 newestLongVideos
 * The walk missing (KV and D1 both failed) or not reaching back to the window: the capped keyword search instead.
 */
async function searchByMode(ctx: SearchCtx, query: string, o: LongOpts & { mode: SearchMode; walk?: () => Promise<Walk | null> }): Promise<LongResult> {
  const db = ctx.env.DB
  const m = o.mode
  const since = sinceIso(m.date)
  // the channel filter by id (the walk and the vector side); an unknown handle finds nothing, as the keyword side
  let channelId: string | undefined
  if (o.handle) {
    const ch = await q.channelByHandle(db, o.handle).catch(() => null)
    if (!ch) return { videos: [], vector: 'off', hasNext: false }
    channelId = ch.channel_id
  }
  if (m.sort === 'new') return newestLongVideos(ctx, query, o, since, channelId)
  let kw: KwSource | null = null
  if (since && m.date !== 'year' && o.walk) {
    const walk = await o.walk()
    if (walk && walkCovers(walk, since)) {
      const ranked = (await walkMatches(db, query, walk, { since, len: m.len, tier: o.tier, channelId }, true).catch((err) => {
        console.error('search walk fts', String(err).slice(0, 200))
        return null
      }))?.map((r) => r.video_id)
      if (ranked)
        kw = {
          top: (n) => q.videosByIds(db, ranked.slice(0, Math.min(n, 100)), { extra: q.SEARCH_EXTRA }).catch(() => [] as q.VideoCard[]),
          after: async (offset, limit) => ranked.slice(offset, offset + limit),
        }
    }
  }
  const capped = !kw
  if (!kw) {
    const opts = { tier: o.tier, handle: o.handle, short: false, since: since ?? undefined, len: lenRange(m.len) }
    kw = {
      top: (n) =>
        q.searchVideos(db, query, { ...opts, limit: n, offset: 0, extra: q.SEARCH_EXTRA }).catch((err) => {
          keywordFailed(err)
          return [] as q.VideoCard[]
        }),
      after: (offset, limit) => q.searchVideoIds(db, query, { ...opts, limit, offset }).catch((err) => (keywordFailed(err), [] as string[])),
    }
  }
  const r = await windowed(ctx, query, o, kw, { since, len: m.len, n: m.len === 'any' ? SEARCH_WINDOW : VECTOR_TOPK_MAX })
  return capped ? markPartial(db, query, o, r) : r
}

/**
 * "Newest": candidates newest first, then one page of cards by primary key.
 *   recent   the walk's videos inside the filters that match the query (exact for the walk's span: about a month)
 *   vector   the nearest neighbours inside the filters (upload day in Vectorize, length on the cards)
 *   older    when the walk does not hold the whole date window and the page needs more: the query's SEARCH_POOL_MAX
 *            best keyword matches inside the filters, older than the walk (exact for queries with fewer matches)
 * Stable across pages: the older part only ever follows everything the walk holds.
 */
async function newestLongVideos(ctx: SearchCtx, query: string, o: LongOpts & { mode: SearchMode; walk?: () => Promise<Walk | null> }, since: string | null, channelId?: string): Promise<LongResult> {
  const db = ctx.env.DB
  const m = o.mode
  const start = (o.page - 1) * o.size
  const need = start + o.size + 1 // one more than the page: is there a next one?
  const f: Filters = o.tier ? { tiers: [o.tier] } : {}
  if (since) f.since = sinceDayNum(since)
  if (channelId) f.channelId = channelId
  const [vec, walk] = await Promise.all([searchVectorIds(ctx, query, f, m.len === 'any' ? SEARCH_WINDOW : VECTOR_TOPK_MAX), o.walk ? o.walk() : Promise.resolve(null)])
  const [recent, vecCards] = await Promise.all([
    walk
      ? walkMatches(db, query, walk, { since, len: m.len, tier: o.tier, channelId }, false).catch((err) => {
          console.error('search walk fts', String(err).slice(0, 200))
          return null
        })
      : Promise.resolve(null),
    vec.ids.length ? q.videosByIds(db, vec.ids, { listedOnly: true }).then((cs) => cs.filter((v) => fitsFilters(v, since, m.len))).catch(() => [] as q.VideoCard[]) : Promise.resolve([] as q.VideoCard[]),
  ])
  let list = mergeNewest<{ video_id: string; published_at: string | null }>(recent ?? [], vecCards)
  // the walk (when it was read) is exact back to its `from`; the pool fills in what is older
  const from = recent && walk ? walk.from : ''
  if (!(recent && walk && walkCovers(walk, since))) {
    const newer = from ? list.filter((x) => (x.published_at ?? '') >= from).length : 0
    if (newer < need) {
      const pool = await q.searchPool(db, query, { tier: o.tier, handle: o.handle, since: since ?? undefined, len: lenRange(m.len) }).catch((err) => {
        keywordFailed(err, 'search pool')
        return []
      })
      list = mergeNewest(list, from ? pool.filter((x) => (x.published_at ?? '') < from) : pool)
    }
  }
  const pageIds = list.slice(start, start + o.size).map((x) => x.video_id)
  const cards = new Map(vecCards.map((v) => [v.video_id, v]))
  const missing = pageIds.filter((id) => !cards.has(id))
  if (missing.length) for (const c of await q.videosByIds(db, missing).catch(() => [] as q.VideoCard[])) cards.set(c.video_id, c)
  return { videos: pageIds.map((id) => cards.get(id)).filter((v): v is q.VideoCard => !!v), vector: vec.state, hasNext: list.length > start + o.size }
}

/** The keyword hits of a query's result window (ids only, keyword order): what a /search page shows as cards, from the
 *  same source (inside a channel, inside a small tier, or the plain statement, capped with a tier). The late vector
 *  results (GET /api/search/semantic) leave these out. */
export async function keywordWindowIds(db: D1Database, query: string, o: { tier?: string; handle?: string; tierWalk?: () => Promise<TierWalk | null> }): Promise<string[]> {
  const inChannel = o.handle ? await channelMatches(db, query, o.handle, { tier: o.tier, short: false }) : null
  if (inChannel) return inChannel.slice(0, SEARCH_WINDOW)
  const inTier = !o.handle && o.tier && o.tierWalk ? await tierMatches(db, query, await o.tierWalk(), false) : null
  if (inTier) return inTier.slice(0, SEARCH_WINDOW)
  return q.searchVideoIds(db, query, { tier: o.tier, handle: o.handle, short: false, limit: SEARCH_WINDOW, offset: 0 })
}
