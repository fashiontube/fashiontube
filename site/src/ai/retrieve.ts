// Retrieval, keyword side: heuristic keywords -> FTS5 (title/description/summaries) with filters, and
// hydration of ids into rows. The agent (agent.ts) merges this with the vector side (vector.ts) by RRF.
import { ftsRowid } from '../ingest/label'
import { amongJson, CHANNEL_AMONG_MAX, channelVideoIdsStmt, ftsQuery } from '../lib/db'
import { numToIso } from './embed-text'
import { allWords, extractKeywords } from './text'
import { querySeason, seasonTitleFts } from '../search/season'

/** OR of the keywords (each quoted; CJK split per char like the exporter), ranked by bm25 with title weighted up. */
export function askMatch(keywords: string[]): string | null {
  const parts = keywords.map((k) => ftsQuery(k)).filter((x): x is string => !!x)
  return parts.length ? parts.join(' OR ') : null
}

/** Card-sized thumbnail (480×360, same as the site's cards). The stored one is often maxresdefault: ~1280 px, slow, missing on old videos. */
export const thumbUrl = (r: { video_id: string; thumbnail?: string | null }) => `https://i.ytimg.com/vi/${encodeURIComponent(r.video_id)}/hqdefault.jpg`

// ---------------------------------------------------------------- agent retrieval (FTS side + hydration)
// The vector side lives in vector.ts; both return ranked video ids, hydrate() turns ids into rows.

/** Everything the agent shows the model or the viewer about one video. */
export type VideoRow = {
  video_id: string
  title: string | null
  published_at: string | null
  duration_sec: number | null
  tier: string | null
  band_rank: number | null
  content_type: string | null // v2 fmt (runway, interview, red_carpet …); v1 content_type for the 192 old labels
  evergreen: number | null // v1 0–3; v2 time mapped by the exporter (timeless 3, seasonal 1, breaking 0)
  quality: number | null // v1 only
  fashion_relevance: number | null // v1 fashion_relevance / v2 rel, 0–3
  summary_en: string | null // v1 only: v2 labels have no summaries
  summary_zh: string | null
  facts: string | null // v2/v1 names line: houses, designers, seasons, events, people … (migration 0004)
  channel_only: number | null // 1 = keep out of recommendations (rel 1, chat/shopping streams, nsfw)
  description: string | null
  thumbnail: string | null
  live_status: string | null // live | upcoming | archive | none (migration 0002)
  scheduled_start: string | null
  is_short: number | null // 1 = YouTube Short (migration 0006): keyword search can return them, flagged
  channel_id: string
  channel_name: string | null
  channel_handle: string | null
}

/** Rows for ids (any number: one JSON parameter, so D1's 100-parameter limit does not apply).
 *  listedOnly drops channel-only videos (everything the agent recommends; get_channel and cited history keep them). */
export async function hydrate(db: D1Database, ids: string[], opts: { listedOnly?: boolean } = {}): Promise<Map<string, VideoRow>> {
  const uniq = [...new Set(ids)].slice(0, 500)
  if (!uniq.length) return new Map()
  const res = await db
    .prepare(
      `SELECT v.video_id, v.title, v.published_at, v.duration_sec, v.tier, v.band_rank, v.content_type, v.evergreen, v.quality,
        v.fashion_relevance, v.summary_en, v.summary_zh, v.facts, v.channel_only, substr(v.description, 1, 400) AS description, v.thumbnail,
        v.live_status, v.scheduled_start, v.is_short, v.channel_id, c.name AS channel_name, c.handle AS channel_handle
      FROM json_each(?1) j JOIN videos v ON v.video_id = j.value JOIN channels c ON c.channel_id = v.channel_id${opts.listedOnly ? ' WHERE v.channel_only = 0' : ''}`,
    )
    .bind(JSON.stringify(uniq))
    .all<VideoRow>()
  return new Map((res.results ?? []).map((r) => [r.video_id, r]))
}

export type Filters = {
  tiers?: string[]
  channelId?: string
  /** the FTS rowids of the channel's videos (channelFilter), when it has at most db.CHANNEL_AMONG_MAX */
  channelRids?: string[]
  /** YYYYMMDD */
  since?: number
}

/**
 * A channel filter as the keyword side reads it: the channel id and, for a channel of at most CHANNEL_AMONG_MAX videos,
 * the FTS rowids of its videos (ingest/label ftsRowid, as the exporter and the daily update write them). With them a
 * keyword search inside the channel ranks only the channel's rows; with the id alone it ranks every match of the query
 * and reads each one's video row to test the channel (sweep 2026-11-25, local copy: /api/v1/search?q=makeup&channel=
 * @TimDessaint 8.2 s, 27 ms with the rowids). One bounded index read. Every FTS row sits at ftsRowid(video_id) (checked
 * on a sample of the local copy, 993 of 993; the recent walk relies on it too).
 */
export async function channelFilter(db: D1Database, channelId: string): Promise<Pick<Filters, 'channelId' | 'channelRids'>> {
  const rows = (await channelVideoIdsStmt(db, channelId, CHANNEL_AMONG_MAX + 1).all<{ video_id: string }>()).results ?? []
  return rows.length > CHANNEL_AMONG_MAX ? { channelId } : { channelId, channelRids: rows.map((r) => ftsRowid(r.video_id)) }
}

/** ids best first. scores: cosine similarity of the vector hits (relevance gate, answer.ts); vector: what happened to
 *  the vector side (ok, timeout = the query embedding was late, cap, error, empty, off = keyword-only index); ms: its wait. */
/** vector.stage: which scores ordered the vector hits (vec-score.ts: exact cosine, or the approximate fallback). */
export type SearchOut = { ids: string[]; note?: 'filters_only'; scores?: Record<string, number>; vector?: { state: string; ms: number; cached?: boolean; stage?: string } }
/** all: every keyword required (FTS AND). Used for the searches run before the first model call with the viewer's own
 *  words: an OR of common words ("creative", "director", "latest") ranks hundreds of thousands of rows (1–6 s measured on
 *  the full library, and D1 runs one query at a time); an AND of them is a few ms.
 *  shorts: Shorts only (listed ones: is_short = 1, channel_only = 0), all-words mode; the answer's Shorts rail.
 *  until: the vector side may wait for this too (the agent's web call runs anyway; qvec.ts queryVectorWithin). */
export type SearchMode = { all?: boolean; shorts?: boolean; until?: Promise<unknown> }

const LATIN = /^[a-z0-9][a-z0-9-]*$/

/**
 * Keyword side: 2–5 keywords from the query (same heuristics as /api/ask), FTS5 OR query ranked by bm25
 * (title ×6), with tier / channel / since filters in SQL. If the keywords match nothing but filters were
 * given, the newest videos under the filters are returned instead (note: "filters_only").
 */
export async function ftsSearch(db: D1Database, query: string, f: Filters, limit: number, mode: SearchMode = {}): Promise<SearchOut> {
  if (mode.all || mode.shorts) return ftsAll(db, query, f, limit, mode)
  const match = askMatch(extractKeywords(query, 5))
  const filters: string[] = []
  const binds: unknown[] = []
  const bind = (v: unknown) => {
    binds.push(v)
    return `?${binds.length}`
  }
  if (f.tiers?.length) filters.push(`v.tier IN (${f.tiers.map(bind).join(', ')})`)
  if (f.channelId) filters.push(`v.channel_id = ${bind(f.channelId)}`)
  if (f.since) filters.push(`v.published_at >= ${bind(numToIso(f.since))}`)
  const nFilterBinds = binds.length
  const newest = async () => {
    const lim = `?${nFilterBinds + 1}`
    const r = await db
      // No keywords. With a date window ("what's new this week"): take turns across the home-page shelves
      // (runway, red carpet, interviews, history, craft, beauty, then the rest), best-vetted channels first.
      // Without one: newest first. Never YouTube views (Developer Policies III.E.4).
      .prepare(
        f.since
          ? `SELECT video_id FROM (SELECT v.video_id, v.shelf, ROW_NUMBER() OVER (PARTITION BY COALESCE(v.shelf, '')
              ORDER BY c.score DESC, v.published_at DESC) AS rn
              FROM videos v JOIN channels c ON c.channel_id = v.channel_id WHERE ${filters.join(' AND ')} AND v.channel_only = 0 AND v.is_short = 0)
            ORDER BY rn, CASE shelf WHEN 'runway' THEN 0 WHEN 'red_carpet' THEN 1 WHEN 'interviews' THEN 2 WHEN 'history' THEN 3
              WHEN 'craft' THEN 4 WHEN 'beauty' THEN 5 ELSE 6 END LIMIT ${lim}`
          : `SELECT v.video_id FROM videos v WHERE ${filters.join(' AND ')} AND v.channel_only = 0 AND v.is_short = 0 ORDER BY v.published_at DESC LIMIT ${lim}`,
      )
      .bind(...binds.slice(0, nFilterBinds), limit)
      .all<{ video_id: string }>()
    return (r.results ?? []).map((x) => x.video_id)
  }
  if (!match) return filters.length ? { ids: await newest(), note: 'filters_only' } : { ids: [] }
  const m = bind(match)
  const lim = bind(limit)
  // the channel's rows only (channelFilter), on the FTS side: not in `filters`, which newest() reads without video_fts
  const among = f.channelRids ? ` AND +video_fts.rowid IN (SELECT value FROM json_each(${bind(amongJson(f.channelRids))}))` : ''
  const sql = `SELECT v.video_id FROM video_fts JOIN videos v ON v.video_id = video_fts.video_id
    WHERE video_fts MATCH ${m}${among}${filters.length ? ' AND ' + filters.join(' AND ') : ''}
    ORDER BY bm25(video_fts, 0.0, 6.0, 1.0, 3.0, 3.0), v.band_rank LIMIT ${lim}`
  const r = await db.prepare(sql).bind(...binds).all<{ video_id: string }>()
  const ids = (r.results ?? []).map((x) => x.video_id)
  if (!ids.length && filters.length) return { ids: await newest(), note: 'filters_only' }
  return { ids }
}

/** All-words search: the keywords (generic words dropped, text.ts allWords) ANDed; with fewer than 4 hits, the Latin
 *  keywords alone (house and designer names: a Chinese question carries the Latin house name, see route.ts); never an OR. */
export { allWords }

async function ftsAll(db: D1Database, query: string, f: Filters, limit: number, mode: SearchMode = {}): Promise<SearchOut> {
  // a season in the query (search/season.ts): its words leave the keyword list and every try requires the season in its
  // common spellings instead (FW24 = AW24 = Fall/Winter 2024 = 2024/25 …), as on the search page (lib/db.ts searchMatch)
  const season = querySeason(query)
  const kw = allWords(season ? season.restWords.join(' ') : query)
  // the first four words; then the first three ("maison margiela artisanal special": a framing word at the end no longer
  // drops the third, 11-28); then the first two; then the last two ("tailleur bar dior": "bar dior"); then the Latin ones
  // (house and designer names) when there are two of them.
  // Never one common word over every column: "chanel" alone ranks 15k rows (3.7 s in local D1), so one word = titles only.
  const lat = kw.filter((k) => LATIN.test(k)).slice(0, 2)
  const tries = [kw.slice(0, 4), kw.length > 3 ? kw.slice(0, 3) : [], kw.slice(0, 2), kw.length > 2 ? kw.slice(-2) : [], lat.length >= 2 ? lat : []].filter((t, i, a) => t.length && a.findIndex((x) => x.join() === t.join()) === i)
  // with a season each of the first two words alone also goes with it (a house written in two scripts, as the agent adds
  // the Latin name to a Chinese question: Chanel in Chinese + 2024 autumn-winter finds the English FW24 shows too)
  if (season) for (const w of kw.slice(0, 2)) if (!tries.some((t) => t.length === 1 && t[0] === w)) tries.push([w])
  if (season && !tries.length) tries.push([]) // the season alone
  // ?1 match, ?2 limit, then only the filters that are set (D1 refuses unused bindings)
  const filters: string[] = []
  const binds: unknown[] = []
  const bind = (v: unknown) => {
    binds.push(v)
    return `?${binds.length + 2}`
  }
  if (f.tiers?.length) filters.push(`v.tier IN (SELECT value FROM json_each(${bind(JSON.stringify(f.tiers))}))`)
  if (f.channelId) filters.push(`v.channel_id = ${bind(f.channelId)}`)
  if (f.channelRids) filters.push(`+video_fts.rowid IN (SELECT value FROM json_each(${bind(amongJson(f.channelRids))}))`)
  if (f.since) filters.push(`v.published_at >= ${bind(numToIso(f.since))}`)
  // the Shorts rail: listed Shorts only (plan: SCAN video_fts VIRTUAL TABLE INDEX 0:M… · SEARCH v USING INDEX
  // sqlite_autoindex_videos_1 (video_id=?) · USE TEMP B-TREE FOR ORDER BY: the matches of an all-words MATCH only)
  if (mode.shorts) filters.push('v.is_short = 1 AND v.channel_only = 0')
  const ids: string[] = []
  for (const t of tries) {
    // whole words (no prefix "*": a prefix of a common word is as costly as an OR)
    const words = t.map((k) => ftsQuery(k)?.replace(/\*$/, '')).filter((x): x is string => !!x)
    const plain = words.length === 1 ? `title : ${words[0]}` : words.join(' ')
    const match = season ? (words.length ? [...words, season.fts].join(' AND ') : seasonTitleFts(season.keys)) : plain
    if (!match) continue
    const r = await db
      .prepare(
        `SELECT v.video_id FROM video_fts JOIN videos v ON v.video_id = video_fts.video_id
        WHERE video_fts MATCH ?1${filters.length ? ' AND ' + filters.join(' AND ') : ''}
        ORDER BY bm25(video_fts, 0.0, 6.0, 1.0, 3.0, 3.0), v.band_rank LIMIT ?2`,
      )
      .bind(match, limit, ...binds)
      .all<{ video_id: string }>()
    for (const x of r.results ?? []) if (!ids.includes(x.video_id)) ids.push(x.video_id)
    if (ids.length >= 4) break
  }
  return { ids }
}
