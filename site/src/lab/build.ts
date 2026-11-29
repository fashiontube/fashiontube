// /lab: question -> a playable result made of real library videos.
//   path / syllabus  retrieve(): one query embedding with the read profile (AI_EMBED_READ) -> its Vectorize index
//                    (curated tiers + all; exact cosine scores, vec-score.ts), hits under the profile's floor
//                    (vectorFloor: g256 0.76, or SEARCH_VECTOR_MIN_SCORE) dropped; FTS5 with an AND of the subject's words (no prefix
//                    matching); the videos tagged with the subject and with related names the library knows. A
//                    candidate stays only when its vector score is over the floor or its title / tags carry the subject
//                    (logic.tieOf). Then the agent's rerank priors and logic.pickPath (3–8, by format) or
//                    logic.pickSyllabus + packSyllabus. Fewer, right videos: no padding.
//   board            one bounded D1 query: the house's (or designer's) tagged videos that also carry a season tag of the
//                    range; logic.pickBoard fills seasons × show / backstage / review. Rows fall back to upload years
//                    when no season tag matches. No model call.
// Every query here is bounded (LIMIT on the driving index walk) and uses a primary key, an existing index or the FTS
// index; no new index or table. EXPLAIN QUERY PLAN on the local copy (989k videos, migrations through 0011), 2026-11-15:
//   ENTITY_SQL        SEARCH entities USING INDEX sqlite_autoindex_entities_1 (slug=?) · LIST SUBQUERY json_each
//   LAB_FTS_SQL       SCAN video_fts VIRTUAL TABLE INDEX 0:M… · SEARCH v USING INDEX sqlite_autoindex_videos_1 (video_id=?)
//                     [· LIST SUBQUERY json_each for the tier filter] · USE TEMP B-TREE FOR ORDER BY (the matches only)
//   TAGGED_SQL        SEARCH video_entities USING PRIMARY KEY (slug=?)
//   BOARD_SEASON_SQL  CO-ROUTINE h: SEARCH video_entities USING PRIMARY KEY (slug=?) · SCAN h (≤ 20,000) ·
//                     SEARCH s USING COVERING INDEX idx_video_entities_video (video_id=? AND slug=?) ·
//                     SEARCH v USING INDEX sqlite_autoindex_videos_1 (video_id=?) · SEARCH c … (channel_id=?)
//   BOARD_YEAR_SQL    CO-ROUTINE h: SEARCH video_entities USING PRIMARY KEY (slug=?) · SCAN h (≤ 5,000) ·
//                     SEARCH v USING INDEX sqlite_autoindex_videos_1 (video_id=?) · SEARCH c … (channel_id=?)
// hydrate() (ai/retrieve) turns ids into rows by primary key, as for the agent.
import { byScore, interleave, rrf } from '../ai/rank'
import { hydrate, thumbUrl, type VideoRow } from '../ai/retrieve'
import { extractKeywords } from '../ai/text'
import { rerank } from '../ai/tools'
import type { AiBinding } from '../ai/types'
import { embedQueries, VectorizeIndex, type Usage, type VectorIndex } from '../ai/vector'
import {
  type Anchors,
  type BoardCand,
  type BoardRowSpec,
  type Col,
  COLS,
  type EntityHit,
  labMatch,
  ngramSlugs,
  packSyllabus,
  type Parsed,
  pickBoard,
  pickEntity,
  pickPath,
  pickSyllabus,
  type Row,
  seasonRows,
  type Shape,
  type SyllabusDay,
  slugify,
  ALIASES,
  tieOf,
  titleTie,
  yearRows,
} from './logic'
import type { WebSource } from '../ai/web'

export type LabItem = {
  id: string
  title: string
  channel: string
  handle: string | null
  dur: number | null
  tier: string | null
  fmt: string | null
  pub: string | null
  thumb: string
}

export type LabResult = {
  v: 2
  q: string
  lang: string
  shape: Shape
  /** 'list' = an explicit list from /guides/play?ids= (played like a path, nothing generated) */
  kind?: 'list'
  topic: string
  entity: { slug: string; name: string; type: string } | null
  /** related names the library knows (from the topic call), used to find videos */
  related?: string[]
  /** every video in play order (the queue) */
  items: LabItem[]
  board?: { rowsKind: 'season' | 'year'; cols: Col[]; gender: 'women' | 'men' | null; rows: { key: string; label: string; cells: ({ id: string; broad: boolean } | null)[] }[]; filled: Record<Col, number> }
  syllabus?: { minutes: number; daysPerWeek: number; beginner: boolean; weeks: { n: number; days: SyllabusDay[] }[]; plannedDays: number }
  /** one line per video id ("why watch this now"), in the UI language */
  lines?: Record<string, string>
  /** who wrote the lines: a model id, "mock" (dev), "labels" (model failed: lines built from the labels), "none" (board) */
  lines_by?: string
  /** fewer than 3 videos fit (not a board): a short live web note and its sources, shown under "From the web" (ai/web.ts) */
  web?: { text: string; sources: WebSource[] }
  created_at: string
}

/** One candidate as the admin debug view shows it. */
export type CandDiag = {
  id: string
  title: string | null
  channel: string | null
  tier: string | null
  fmt: string | null
  dur: number | null
  vec: number | null // cosine similarity (Vectorize), null = not a vector hit
  vec_rank: number | null
  fts_rank: number | null // position in the keyword (FTS5 bm25) list
  tagged: string | null // entity slug it came from
  tie: string | null // the subject words or name found in its title / tags
  kept: boolean
  why: string
}
export type Diag = {
  timings: Record<string, number>
  search?: { topic: string; embed_text: string | null; fts_match: string | null; extra_match: string | null; tiers: string[]; tag_slugs: string[]; vector: string; floor: number; anchors: Anchors }
  candidates?: CandDiag[]
  [k: string]: unknown
}

/** floor: the read profile's relevance floor; margin: its "clearly relevant" step (a vector score 2 × margin over the
 *  floor orders a video with the title ties; g256 0.02). */
export type BuildCtx = { db: D1Database; index: VectorIndex; ai?: AiBinding; usage: Usage; lang: string; now: number; floor: number; margin?: number; diag?: Diag }

const ms = (t0: number) => Date.now() - t0

const toItem = (r: Row & { channel_handle?: string | null }): LabItem => ({
  id: r.video_id,
  title: r.title ?? '',
  channel: r.channel_name ?? '',
  handle: r.channel_handle ?? null,
  dur: r.duration_sec,
  tier: r.tier,
  fmt: r.content_type,
  pub: r.published_at ?? null,
  thumb: thumbUrl({ video_id: r.video_id }),
})

// ---------------------------------------------------------------- entity and topic

/** Entity rows by slug: primary-key lookups only (≤ 40 slugs, one JSON parameter). */
export const ENTITY_SQL = `SELECT slug, type, name, count FROM entities WHERE slug IN (SELECT value FROM json_each(?1)) LIMIT 40`

export async function findEntities(db: D1Database, parsed: Parsed) {
  const cands = ngramSlugs(parsed.rest)
  const found = cands.length
    ? ((await db.prepare(ENTITY_SQL).bind(JSON.stringify(cands.map((c) => c.slug))).all<EntityHit>()).results ?? [])
    : []
  return { cands, found }
}

/** Search text: the name the viewer typed when it is a library entity ("Margiela"), else the subject the topic call
 *  named (English), else the English the glossary added for Chinese words, else 2–4 keywords of the topic words. */
export function topicOf(parsed: Parsed, entity: { text: string } | null, question: string, modelTopic = ''): string {
  if (entity) return entity.text
  if (modelTopic) return modelTopic
  if (parsed.glossed.length) return parsed.glossed.join(' ')
  const kw = extractKeywords(parsed.rest || question, 4)
  return (kw.length ? kw.join(' ') : parsed.rest || question).slice(0, 120)
}

export { pickEntity }

/** Names (the topic call's, or the topic itself) that the library has as entities: slug (+ the alias table) looked up
 *  by primary key, at least 3 videos. Anything the library does not know is dropped. */
export async function verifyNames(db: D1Database, names: string[]): Promise<EntityHit[]> {
  const slugs = [...new Set(names.flatMap((n) => [slugify(n), ALIASES[slugify(n)] ?? '']).filter((x) => x.length >= 2))].slice(0, 20)
  if (!slugs.length) return []
  const found = (await db.prepare(ENTITY_SQL).bind(JSON.stringify(slugs)).all<EntityHit>()).results ?? []
  const by = new Map(found.map((e) => [e.slug, e]))
  return slugs.map((sl) => by.get(sl)).filter((e): e is EntityHit => !!e && e.count >= 3)
}

// ---------------------------------------------------------------- retrieval for path and syllabus

/** Keyword hits for /lab: FTS5 MATCH (logic.labMatch: an AND of the subject's words), listed long videos only,
 *  optional tier filter, bm25 order (title ×6), at most ?2. */
export const LAB_FTS_SQL = `SELECT v.video_id FROM video_fts JOIN videos v ON v.video_id = video_fts.video_id
  WHERE video_fts MATCH ?1 AND v.channel_only = 0 AND v.is_short = 0
  ORDER BY bm25(video_fts, 0.0, 6.0, 1.0, 3.0, 3.0), v.band_rank LIMIT ?2`
export const LAB_FTS_TIER_SQL = `SELECT v.video_id FROM video_fts JOIN videos v ON v.video_id = video_fts.video_id
  WHERE video_fts MATCH ?1 AND v.channel_only = 0 AND v.is_short = 0 AND v.tier IN (SELECT value FROM json_each(?3))
  ORDER BY bm25(video_fts, 0.0, 6.0, 1.0, 3.0, 3.0), v.band_rank LIMIT ?2`
/** Videos tagged with one entity (primary-key prefix walk, at most ?2 links). */
export const TAGGED_SQL = `SELECT video_id FROM video_entities WHERE slug = ?1 LIMIT ?2`

export type Want = {
  topic: string
  /** what is embedded for the vector side (the subject; English when known) */
  embedText: string
  /** related names the library knows: one more FTS group */
  extraTexts: string[]
  tiers: string[]
  /** entity slugs whose tagged videos are candidates (subject first) and how many links to read from each */
  tags: { slug: string; n: number }[]
  anchors: Anchors
}


const LAB_VECTOR_WAIT_MS = 2500
/**
 * Candidates for a path or a syllabus, best first, relevant ones only. Vector side (production): one embedding, two
 * Vectorize queries (the shape's tiers, all tiers), hits under ctx.floor dropped. Keyword side: one D1 batch with the
 * FTS queries (subject in the tiers, subject anywhere, related names) and the tag reads. Fused by reciprocal rank
 * (vector 1 / 0.6, keyword 0.8 / 0.5, related names 0.4); tagged-only videos follow, taking turns across the entities.
 * Kept when the vector score clears the floor or logic.tieOf finds the subject (or a related name) in the title or
 * tags. Order: the subject in the title, then a related name in the title or a vector score 2 × margin over the floor
 * (0.04 for g256), then the rest.
 */
export async function retrieve(ctx: BuildCtx, w: Want): Promise<{ ranked: VideoRow[]; tagged: Set<string>; direct: Set<string> }> {
  const t0 = Date.now()
  const d = ctx.diag
  const match = labMatch([w.topic])
  const extra = labMatch(w.extraTexts)
  // vector side
  const vecScore = new Map<string, number>()
  let vecF: string[] = []
  let vecA: string[] = []
  let vstate = 'off'
  let late = false
  const vector = (async () => {
    if (!(ctx.index instanceof VectorizeIndex) || !ctx.ai || !w.embedText) return
    try {
      const tv = Date.now()
      const { vectors, tokens } = await embedQueries(ctx.ai, ctx.index.profile, [w.embedText])
      ctx.usage.embedTokens += tokens ?? 25
      if (d) d.timings.embed_ms = ms(tv)
      const tq = Date.now()
      const [f, a] = await Promise.all([ctx.index.queryScored(vectors[0], { tiers: w.tiers }, 60), ctx.index.queryScored(vectors[0], {}, 40)])
      if (d) d.timings.vectorize_ms = ms(tq)
      if (late) return // the answer already went out without vectors
      for (const m of [...f, ...a]) vecScore.set(m.id, Math.max(vecScore.get(m.id) ?? 0, m.score))
      vecF = f.filter((m) => m.score >= ctx.floor).map((m) => m.id)
      vecA = a.filter((m) => m.score >= ctx.floor).map((m) => m.id)
      vstate = f.length || a.length ? 'ok' : 'empty'
    } catch (err) {
      if (!late) vstate = 'error'
      console.error('lab vector', String(err).slice(0, 200))
    }
  })()
  // keyword side + tags: one D1 round trip
  const keyword = (async () => {
    const stmts: D1PreparedStatement[] = []
    const kinds: string[] = []
    if (match) {
      stmts.push(ctx.db.prepare(LAB_FTS_TIER_SQL).bind(match, 120, JSON.stringify(w.tiers)), ctx.db.prepare(LAB_FTS_SQL).bind(match, 80))
      kinds.push('ftsF', 'ftsA')
    }
    if (extra) {
      stmts.push(ctx.db.prepare(LAB_FTS_SQL).bind(extra, 40))
      kinds.push('ftsX')
    }
    for (const t of w.tags) {
      stmts.push(ctx.db.prepare(TAGGED_SQL).bind(t.slug, t.n))
      kinds.push(`tag:${t.slug}`)
    }
    if (!stmts.length) return new Map<string, string[]>()
    const td = Date.now()
    const res = await ctx.db.batch<{ video_id: string }>(stmts).catch((err) => {
      console.error('lab fts', String(err).slice(0, 200))
      return [] as D1Result<{ video_id: string }>[]
    })
    if (d) d.timings.d1_batch_ms = ms(td)
    return new Map(res.map((r, i) => [kinds[i], (r.results ?? []).map((x) => x.video_id)]))
  })()
  // The query embedding (Workers AI) is usually under a second but took 5-14 s on 11-15; the answer does not wait
  // for it longer than LAB_VECTOR_WAIT_MS. Without vectors the keyword and tag sides still find the subject's videos.
  const gaveUp = new Promise<void>((resolve) => setTimeout(() => { if (vstate === 'off' && ctx.index instanceof VectorizeIndex && ctx.ai && w.embedText) { late = true; vstate = 'timeout' } resolve() }, LAB_VECTOR_WAIT_MS))
  const [, lists] = await Promise.all([Promise.race([vector, gaveUp]), keyword])
  const L = (k: string) => lists.get(k) ?? []
  const ftsF = L('ftsF')
  const ftsA = L('ftsA')
  const ftsX = L('ftsX')
  const fused = byScore(rrf([vecF, vecA, ftsF, ftsA, ftsX], 60, [1, 0.6, 0.8, 0.5, 0.4]))
  const tagLists = w.tags.map((t) => L(`tag:${t.slug}`))
  const taggedBy = new Map<string, string>()
  w.tags.forEach((t, i) => tagLists[i].forEach((id) => taggedBy.has(id) || taggedBy.set(id, t.slug)))
  const tagOrder = tagLists.reduce((acc, l) => interleave(acc, l), [] as string[])
  // vector hits under the floor are looked at too (a keyword or tag tie can still keep them), for the debug view
  const below = [...vecScore.entries()].filter(([, sc]) => sc < ctx.floor).map(([id]) => id)
  const ids = [...new Set([...fused, ...tagOrder, ...below])].slice(0, 480)
  const th = Date.now()
  const rows = await hydrate(ctx.db, ids, { listedOnly: true })
  if (d) d.timings.hydrate_ms = ms(th)

  const kept: string[] = []
  const cands: CandDiag[] = []
  const rankIn = (list: string[], id: string) => {
    const i = list.indexOf(id)
    return i < 0 ? null : i + 1
  }
  for (const id of ids) {
    const r = rows.get(id)
    const vec = vecScore.get(id) ?? null
    const tagged = taggedBy.get(id) ?? null
    const tie = r ? tieOf(r, w.anchors) : null
    const ok = !!r && (tie != null || tagged != null || (vec != null && vec >= ctx.floor))
    if (ok) kept.push(id)
    if (d) {
      const why = !r
        ? 'not listed (channel-only, Short, or gone)'
        : tie
          ? `in title/tags: ${tie}`
          : tagged
            ? `tagged ${tagged}`
            : vec != null && vec >= ctx.floor
              ? `vector ${vec.toFixed(3)} ≥ floor`
              : vec != null
                ? `vector ${vec.toFixed(3)} < floor ${ctx.floor}, subject not in title/tags`
                : 'keyword hit (description or summary only), subject not in title/tags'
      cands.push({
        id,
        title: r?.title ?? null,
        channel: r?.channel_name ?? null,
        tier: r?.tier ?? null,
        fmt: r?.content_type ?? null,
        dur: r?.duration_sec ?? null,
        vec: vec == null ? null : Math.round(vec * 1000) / 1000,
        vec_rank: rankIn(vecF, id) ?? rankIn(vecA, id),
        fts_rank: rankIn(ftsF, id) ?? rankIn(ftsA, id) ?? rankIn(ftsX, id),
        tagged,
        tie,
        kept: ok,
        why: ok ? `kept: ${why}` : `dropped: ${why}`,
      })
    }
  }
  if (d) {
    d.search = {
      topic: w.topic,
      embed_text: vstate === 'off' ? null : w.embedText,
      fts_match: match,
      extra_match: extra,
      tiers: w.tiers,
      tag_slugs: w.tags.map((t) => t.slug),
      vector: vstate,
      floor: ctx.floor,
      anchors: w.anchors,
    }
    d.candidates = cands
    d.timings.retrieve_ms = ms(t0)
  }
  // the subject in the title first, then a related name in the title or a strong vector match (2 × margin over the floor),
  // then the rest of the kept ones; relevance order inside each group
  const level = (id: string) => Math.max(titleTie(rows.get(id)!, w.anchors), (vecScore.get(id) ?? 0) >= ctx.floor + 2 * (ctx.margin ?? 0.05) ? 1 : 0)
  const lv = new Map(kept.map((id) => [id, level(id)]))
  const order = [2, 1, 0].flatMap((l) => kept.filter((id) => lv.get(id) === l))
  return { ranked: rerank(order, rows, null), tagged: new Set(taggedBy.keys()), direct: new Set(kept.filter((id) => (lv.get(id) ?? 0) > 0)) }
}

/** After picking: mark the debug candidates with what the picker did. */
function notePicks(ctx: BuildCtx, picked: Row[], why?: Map<string, string>) {
  const d = ctx.diag
  if (!d?.candidates) return
  const at = new Map(picked.map((r, i) => [r.video_id, i + 1]))
  for (const c of d.candidates) {
    if (!c.kept) continue
    const pos = at.get(c.id)
    c.why += pos ? ` · PICKED #${pos}${why?.get(c.id) ? ` (${why.get(c.id)})` : ''}` : ` · not picked${why?.get(c.id) ? `: ${why.get(c.id)}` : ''}`
  }
}

// ---------------------------------------------------------------- path

/** History, craft, documentaries & interviews, criticism, runway, museums, magazines: the tiers a "getting into" path
 *  prefers (their vector and keyword lists weigh more). */
export const PATH_SEARCH_TIERS = ['B', 'C', 'S', 'A', 'P', 'Q', 'D']

export async function buildPath(ctx: BuildCtx, w: Omit<Want, 'tiers'>): Promise<Row[]> {
  const { ranked, direct } = await retrieve(ctx, { ...w, tiers: PATH_SEARCH_TIERS })
  const tp = Date.now()
  const why = ctx.diag ? new Map<string, string>() : undefined
  // videos that name the subject (or a related name) in the title, or match it strongly by meaning, make the path;
  // the ones that only carry it in their tags come in only when that leaves fewer than 5
  let picked = pickPath(ranked.filter((r) => direct.has(r.video_id)), 8, 3, why)
  if (picked.length < 5) {
    why?.clear()
    picked = pickPath(ranked, 8, 3, why)
  }
  if (ctx.diag) ctx.diag.timings.pick_ms = ms(tp)
  notePicks(ctx, picked, why)
  return picked
}

// ---------------------------------------------------------------- syllabus

export const SYLLABUS_TIERS = ['C', 'W', 'R'] // craft & pattern, tailoring, schools

export async function buildSyllabus(
  ctx: BuildCtx,
  w: Omit<Want, 'tiers'>,
  parsed: Parsed,
): Promise<{ syllabus: NonNullable<LabResult['syllabus']>; rows: Row[] } | null> {
  const minutes = parsed.minutes ?? 20
  const daysPerWeek = parsed.daysPerWeek ?? 5
  const plannedDays = Math.min(20, (parsed.weeks ?? 2) * daysPerWeek)
  const { ranked, tagged } = await retrieve(ctx, { ...w, tiers: SYLLABUS_TIERS })
  const tp = Date.now()
  const picked = pickSyllabus(ranked, {
    topic: w.topic,
    minutes,
    count: plannedDays * 2,
    beginner: parsed.beginner,
    tagged,
    latinReader: !['zh', 'zh-Hant', 'ja', 'ko'].includes(ctx.lang),
  })
  const days = packSyllabus(picked, minutes, plannedDays)
  if (ctx.diag) ctx.diag.timings.pick_ms = ms(tp)
  if (!days.length) return null
  const weeks: { n: number; days: SyllabusDay[] }[] = []
  for (let i = 0; i < days.length; i += daysPerWeek) weeks.push({ n: weeks.length + 1, days: days.slice(i, i + daysPerWeek) })
  const used = new Set(days.flatMap((x) => x.ids))
  const rows = picked.filter((r) => used.has(r.video_id))
  notePicks(ctx, rows)
  return { syllabus: { minutes, daysPerWeek, beginner: parsed.beginner, weeks, plannedDays }, rows }
}

// ---------------------------------------------------------------- board

/** The entity's links (at most 20,000, primary-key prefix walk) that also carry one of the row seasons (index probe
 *  per link), and only then the video and channel by primary key: CROSS JOIN pins that order (left to the planner it
 *  reads every linked video row first: Prada 1.2 s -> 0.05 s, Nike 2.2 s -> 0.09 s on the local copy). Nike (30k links)
 *  is the only entity over the cap. */
export const BOARD_SEASON_SQL = `SELECT s.slug AS row, v.video_id, v.title, v.content_type, v.duration_sec, v.published_at, v.tier, v.band_rank,
    v.is_short, v.live_status, v.channel_id, c.name AS channel_name, c.handle AS channel_handle, c.score AS channel_score
  FROM (SELECT video_id FROM video_entities WHERE slug = ?1 LIMIT 20000) h
  CROSS JOIN video_entities s ON s.slug IN (SELECT value FROM json_each(?2)) AND s.video_id = h.video_id
  CROSS JOIN videos v ON v.video_id = h.video_id
  JOIN channels c ON c.channel_id = v.channel_id
  WHERE v.channel_only = 0 AND v.is_short = 0
  LIMIT 2000`

/** Fallback rows by upload year (no season tag matched): a shorter bounded walk (5,000 links), each video read by
 *  primary key and filtered by published_at. */
export const BOARD_YEAR_SQL = `SELECT substr(v.published_at, 1, 4) AS row, v.video_id, v.title, v.content_type, v.duration_sec, v.published_at, v.tier,
    v.band_rank, v.is_short, v.live_status, v.channel_id, c.name AS channel_name, c.handle AS channel_handle, c.score AS channel_score
  FROM (SELECT video_id FROM video_entities WHERE slug = ?1 LIMIT 5000) h
  CROSS JOIN videos v ON v.video_id = h.video_id
  JOIN channels c ON c.channel_id = v.channel_id
  WHERE v.published_at >= ?2 AND v.published_at < ?3 AND v.channel_only = 0 AND v.is_short = 0
  LIMIT 2000`

type BoardRow = BoardCand & { channel_handle: string | null }

export async function buildBoard(db: D1Database, entity: EntityHit, parsed: Parsed, now: number): Promise<{ board: NonNullable<LabResult['board']>; rows: BoardRow[] } | null> {
  const thisYear = new Date(now).getUTCFullYear()
  const [from, to] = parsed.years ?? [thisYear - 3, thisYear]
  let kind: 'season' | 'year' = 'season'
  let specs: BoardRowSpec[] = seasonRows(from, to)
  let cands = (await db.prepare(BOARD_SEASON_SQL).bind(entity.slug, JSON.stringify(specs.map((s) => s.key))).all<BoardRow>()).results ?? []
  let out = pickBoard(specs, cands, { name: entity.name, gender: parsed.gender })
  if (!out.ids.length) {
    kind = 'year'
    specs = yearRows(from, to)
    cands = (await db.prepare(BOARD_YEAR_SQL).bind(entity.slug, `${specs[0].year}-01-01`, `${specs[specs.length - 1].year + 1}-01-01`).all<BoardRow>()).results ?? []
    out = pickBoard(specs, cands, { name: entity.name, gender: parsed.gender })
  }
  if (!out.ids.length) return null
  const by = new Map(cands.map((r) => [r.video_id, r]))
  return {
    board: { rowsKind: kind, cols: COLS, gender: parsed.gender, rows: out.rows, filled: out.filled },
    rows: out.ids.map((id) => by.get(id)!).filter(Boolean),
  }
}

export { toItem }
