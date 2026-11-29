// Server data for the composed /search page and the entity pages (/e/:slug). Every read is bounded and index-driven
// (statements and their query plans: src/lib/db.ts, "entity pages and the search page's entity header"); the pure
// ordering and picking is in ./logic.ts.
import { slugify as bridgeSlug } from '../ai/bridge'
import { ftsRowid } from '../ingest/label'
import * as q from '../lib/db'
import { type IsolateCache, isolateCache } from '../lib/isolate-cache'
import { swr, type SwrCtx } from '../lib/kv-swr'
import {
  type Arrangeable,
  entitySlugCandidates,
  type EntitySort,
  isConceptQuery,
  orderEntityCands,
  packTierWalk,
  packWalk,
  pickQueryEntity,
  type Prepared,
  prepareWindow,
  rankRelated,
  rankTopics,
  withRecentDesigners,
  relatedTypes,
  SEASON_NAME_TYPES,
  searchSignals,
  seasonCard,
  titleGlobs,
  titlePhraseMatch,
  type TierWalk,
  unpackTierWalk,
  unpackWalk,
  type Walk,
} from './logic'

// ---------------------------------------------------------------- the recent walk (search: date filters, "Newest")

/** The newest long videos with their FTS rowids (search/logic.ts Walk): the same for every query, so read once per
 *  10 minutes for everyone (KV, refreshed behind a response, at most one refresh a minute) and kept 5 minutes per
 *  isolate (settled values only). About 7,000 rows / 400 KB in 2026-11. */
export const WALK_KEY = 'sr:walk:v1'
const walkMemo = isolateCache<Walk>(5 * 60_000)

async function loadWalk(db: D1Database, now = Date.now()): Promise<Walk> {
  const floor = new Date(now - q.WALK_DAYS * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const rows = (await q.recentWalkStmt(db, floor).all<{ video_id: string; channel_id: string; tier: string | null; published_at: string; duration_sec: number | null }>()).results ?? []
  // a full LIMIT may have cut the oldest upload time in two: the walk holds everything after it
  const from = rows.length >= q.WALK_MAX ? (rows[rows.length - 1]?.published_at ?? floor) : floor
  return { at: now, from, rows: rows.map((r) => ({ ...r, rid: ftsRowid(r.video_id) })) }
}

/** The recent walk, or null when it cannot be read (the caller searches without it). `scope` = the request. */
export function recentWalk(db: D1Database, cache: SwrCtx, scope: object): Promise<Walk | null> {
  return walkMemo
    .get(scope, async () => {
      const packed = await swr(cache, WALK_KEY, { freshS: 600, keepS: 86_400, spacing: { name: 'walk', everyS: 60 } }, async () => packWalk(await loadWalk(db)))
      const w = unpackWalk(packed)
      if (!w) throw new Error('walk: bad value')
      return w
    })
    .catch((err) => {
      console.error('search walk', String(err).slice(0, 200))
      return null
    })
}

// ---------------------------------------------------------------- the tier walk (search: the tier filter)

/** A small tier's videos with their FTS rowids (search/logic.ts TierWalk), or the mark that the tier is too large for it:
 *  the same for every query in the tier, so read once an hour for everyone (KV, refreshed behind a response; refreshes of
 *  all tiers start at most once a minute, as each reads up to TIER_WALK_MAX video rows) and kept 5 minutes per isolate.
 *  A video added to a small tier is found by a tier-filtered keyword search at most about an hour later (the vector half
 *  and the search without the filter find it as before). Up to about 600 KB per tier in 2026-11. */
export const tierWalkKey = (tier: string) => `sr:tier:v1:${tier}`
export const TIER_WALK_FRESH_S = 3600
const tierMemos = new Map<string, IsolateCache<TierWalk>>()

async function loadTierWalk(db: D1Database, tier: string, now = Date.now()): Promise<TierWalk> {
  const big: TierWalk = { at: now, big: true, rows: [] }
  // counted from the index first, so a large tier's rows are never read
  const n = (await q.tierSizeStmt(db, tier).first<{ n: number }>())?.n ?? 0
  if (n > q.TIER_WALK_MAX) return big
  const rows = (await q.tierWalkStmt(db, tier).all<{ video_id: string; is_short: number }>()).results ?? []
  if (rows.length > q.TIER_WALK_MAX) return big // it grew between the two reads
  return { at: now, big: false, rows: rows.map((r) => ({ video_id: r.video_id, rid: ftsRowid(r.video_id), short: !!r.is_short })) }
}

/** The tier walk, or null when it cannot be read (the caller takes the capped statement). `scope` = the request. */
export function tierWalk(db: D1Database, cache: SwrCtx, tier: string, scope: object): Promise<TierWalk | null> {
  let memo = tierMemos.get(tier)
  if (!memo) tierMemos.set(tier, (memo = isolateCache<TierWalk>(5 * 60_000)))
  return memo
    .get(scope, async () => {
      const packed = await swr(cache, tierWalkKey(tier), { freshS: TIER_WALK_FRESH_S, keepS: 86_400, spacing: { name: 'tierwalk', everyS: 60 } }, async () => packTierWalk(await loadTierWalk(db, tier)))
      const w = unpackTierWalk(packed)
      if (!w) throw new Error('tier walk: bad value')
      return w
    })
    .catch((err) => {
      console.error('search tier walk', String(err).slice(0, 200))
      return null
    })
}

export type RelatedEntity = q.Entity & { n: number }

/** The library entity the whole query names (exact slug, alias or house name), or else the season page of a query that
 *  names a house, designer or person and one season (logic.ts seasonCard: "Chanel FW24 runway" -> FW24), or null. One
 *  primary-key query (≤ 10 slugs). */
export async function resolveQueryEntity(db: D1Database, query: string): Promise<QueryEntity | null> {
  const cands = entitySlugCandidates(query)
  const sc = seasonCard(query)
  const all = [...new Set([...cands, ...(sc ? [sc.slug, ...sc.nameSlugs] : [])])]
  if (!all.length) return null
  const found = (await q.entitiesBySlugsStmt(db, all).all<q.Entity>()).results ?? []
  const e = pickQueryEntity(cands, found)
  // a season page found through another spelling (AW24 -> FW24) is marked like one found through a house and a season
  if (e) return e.type === 'season' && e.slug !== bridgeSlug(query) ? { ...e, seasonVia: true } : e
  if (!sc) return null
  const season = found.find((x) => x.slug === sc.slug && x.type === 'season' && x.count >= 3)
  const named = sc.house || found.some((x) => sc.nameSlugs.includes(x.slug) && SEASON_NAME_TYPES.has(x.type) && x.count >= 3)
  return season && named ? { ...season, seasonVia: true } : null
}

/** The entity a query resolves to; `seasonVia`: a season page the query names in another spelling or next to a house
 *  (search/logic.ts seasonCard). Such a card reads nothing more from D1 than before (entityAboutKept, no tag probes). */
export type QueryEntity = q.Entity & { seasonVia?: true }

/** Which of these videos carry the resolved entity's tag (primary-key probes, ≤ 150 ids); none for a season page found
 *  through another spelling or a house (its season is read from the cards' own labels). */
export async function taggedAmong(db: D1Database, e: QueryEntity | null, ids: string[]): Promise<Set<string>> {
  if (!e || e.seasonVia || !ids.length) return new Set()
  const r = await q.taggedAmongStmt(db, e.slug, ids).all<{ video_id: string }>().catch(() => null)
  return new Set((r?.results ?? []).map((x) => x.video_id))
}

/**
 * The search page's order for one query's result window, shared by /search and the agent's library searches (ai/tools.ts):
 * the entity the query names (resolveQueryEntity, one primary-key query, started at once), which cards carry its tag,
 * and logic.ts prepareWindow with the query's signals (logic.ts searchSignals: the entity's tag and name in the title,
 * the query's season in any spelling, the runway hint). `entity` is the same lookup, for the page's other uses.
 */
export function searchOrder(db: D1Database, query: string): { entity: Promise<QueryEntity | null>; arrange<T extends Arrangeable & { facts?: string | null }>(cards: T[]): Promise<Prepared<T>> } {
  const entity = resolveQueryEntity(db, query).catch((err) => {
    console.error('search entity', String(err).slice(0, 200))
    return null
  })
  return {
    entity,
    async arrange(cards) {
      const e = await entity
      const tagged = await taggedAmong(db, e, cards.map((x) => x.video_id))
      return prepareWindow(cards, { concept: isConceptQuery(e?.type), entity: e, signals: searchSignals(query, e, tagged) })
    },
  }
}

/** What the search page's card says about a name, from the name page's own copy in KV (`ep:v2`, kept for names over
 *  ENTITY_CACHE_MIN links): its leading formats and related names, without D1. null when no copy is kept (the card then
 *  shows the name, its type, its count and its link). */
export async function entityAboutKept(cache: SwrCtx, e: q.Entity): Promise<{ formats: [string, number][]; related: RelatedEntity[] } | null> {
  const box = (await cache.kv.get(entityCacheKey(e.slug), 'json').catch(() => null)) as { v?: unknown } | null
  const heavy = box ? unpackEntityHeavy(box.v) : null
  if (!heavy) return null
  const { formats } = orderEntityCands(heavy.cand, { sort: 'new' })
  return { formats: formats.filter(([, n]) => n >= 3), related: rankRelated(heavy.rel, { types: relatedTypes(e.type), max: 8 }) }
}

/** What the search page says about the entity a query names: from the name page's copy in KV when there is one (the
 *  same related names as its page, with the newest videos' designers: relatedRows), else from bounded samples of its
 *  links (one D1 round trip). */
export async function entityAbout(db: D1Database, e: q.Entity, cache?: SwrCtx): Promise<{ formats: [string, number][]; related: RelatedEntity[] }> {
  const kept = cache && e.count > ENTITY_CACHE_MIN ? await entityAboutKept(cache, e).catch(() => null) : null
  if (kept) return kept
  const [fm, rel] = await db.batch<any>([q.entityFormatsStmt(db, e.slug), q.entityRelatedStmt(db, e.slug)])
  const formats = ((fm.results ?? []) as { fmt: string | null; n: number }[])
    .filter((r) => r.fmt && r.fmt !== 'other' && r.n >= 3)
    .map((r) => [r.fmt as string, r.n] as [string, number])
  const related = rankRelated((rel.results ?? []) as RelatedEntity[], { types: relatedTypes(e.type), max: 8 })
  return { formats, related }
}

/** Names most common among the top results (≤ 24 ids), minus `skip`. */
export async function searchTopics(db: D1Database, ids: string[], skip: Set<string>, max = 10): Promise<RelatedEntity[]> {
  if (!ids.length) return []
  const rows = (await q.topicsOfVideosStmt(db, ids).all<RelatedEntity>()).results ?? []
  return rankTopics(rows, { skip, max })
}

export type EntityPageData = {
  videos: q.VideoCard[]
  shorts: q.VideoCard[]
  formats: [string, number][]
  related: RelatedEntity[]
  /** long candidates after the format filter (exact up to ENTITY_LINKS_MAX links) */
  total: number
  hasNext: boolean
}

/** Entities with more links than this keep the page's heavy reads in KV (lib/kv-swr.ts). Their candidates are thousands
 *  of rows spread over the whole videos table: read cold, one large house costs D1 0.35 to 0.55 s (0.07 s warm, measured
 *  2026-11-17), and a few of them in a row made D1 refuse every query for some seconds. Smaller entities read a few
 *  hundred rows and stay uncached. */
export const ENTITY_CACHE_MIN = 100
/** A stored copy is served as it is for this long (a new upload shows on the entity's page at most this much later,
 *  plus the wait for a refresh slot), then refreshed behind the response; KV keeps it two days. */
export const ENTITY_FRESH_S = 6 * 60 * 60
export const ENTITY_KEEP_S = 48 * 60 * 60
/** Entities above this many links share one refresh slot every ENTITY_REFRESH_EVERY_S seconds: their reads are the
 *  ones that overload D1 when several run together (a crawler walking the large houses after their copies went stale). */
export const ENTITY_HEAVY_MIN = 1000
export const ENTITY_REFRESH_EVERY_S = 20

/** What an entity page reads that does not depend on language, order, format or page number. */
type EntityHeavy = { cand: q.EntityCand[]; rel: RelatedEntity[]; sh: q.VideoCard[] }
const CAND_KEYS = ['video_id', 'channel_id', 'content_type', 'band_rank', 'published_at', 'duration_sec', 'is_short', 'named', 'archival'] as const
type Packed = { v: 1; cand: unknown[][]; rel: RelatedEntity[]; sh: q.VideoCard[] }

export const entityCacheKey = (slug: string, type?: string) => `ep:v2:${slug}:${type ?? ''}`
/** Candidates as rows of values (about half the size of objects: a large house has 4,000 and more). */
export const packEntityHeavy = (h: EntityHeavy): Packed => ({ v: 1, cand: h.cand.map((r) => CAND_KEYS.map((k) => r[k])), rel: h.rel, sh: h.sh })
export function unpackEntityHeavy(x: unknown): EntityHeavy | null {
  const p = x as Partial<Packed> | null
  if (!p || p.v !== 1 || !Array.isArray(p.cand) || !Array.isArray(p.rel) || !Array.isArray(p.sh)) return null
  const cand = p.cand.map((row) => Object.fromEntries(CAND_KEYS.map((k, i) => [k, row[i]])) as unknown as q.EntityCand)
  return { cand, rel: p.rel, sh: p.sh }
}

/**
 * An entity's related rows: the sample of its links (entityRelatedStmt) and, for an entity with more links than the
 * sample, the designers of its ENTITY_RECENT_SAMPLE newest long videos (the candidates already read, newest first; one
 * statement over their ids, half the sample's reads), merged by logic.ts withRecentDesigners. A failed read of the
 * newest keeps the sample's rows (logged). Shared with the agent access's get_name (access/data.ts).
 */
export async function relatedRows(db: D1Database, e: q.Entity, cand: q.EntityCand[], rel: RelatedEntity[]): Promise<RelatedEntity[]> {
  if (e.count <= q.ENTITY_SAMPLE) return rel
  const ids = cand
    .filter((x) => !x.is_short)
    .sort((a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? '') || a.video_id.localeCompare(b.video_id))
    .slice(0, q.ENTITY_RECENT_SAMPLE)
    .map((x) => x.video_id)
  if (!ids.length) return rel
  try {
    const newest = (await q.relatedAmongStmt(db, e.slug, ids).all<RelatedEntity>()).results ?? []
    return withRecentDesigners(rel, newest, q.ENTITY_SAMPLE / q.ENTITY_RECENT_SAMPLE)
  } catch (err) {
    console.error('entity related newest', e.slug, String(err).slice(0, 200))
    return rel
  }
}

/** Candidates (bounded link walk, + a recent walk for large entities), related names (bounded sample) and Shorts whose
 *  title names the entity, in one D1 round trip; then the newest videos' designers for the related names (relatedRows). */
async function loadEntityHeavy(db: D1Database, e: q.Entity, type?: string): Promise<EntityHeavy> {
  const match = titlePhraseMatch(e.name)
  const stmts = [q.entityCandidatesStmt(db, e, { type, globs: titleGlobs(e.name, e.type) }), q.entityRelatedStmt(db, e.slug)]
  if (match) stmts.push(q.entityShortsStmt(db, match))
  const [cand, rel, sh] = await db.batch<any>(stmts)
  const candRows = (cand.results ?? []) as q.EntityCand[]
  return { cand: candRows, rel: await relatedRows(db, e, candRows, (rel.results ?? []) as RelatedEntity[]), sh: (sh?.results ?? []) as q.VideoCard[] }
}

/**
 * One entity page: the heavy reads (loadEntityHeavy; from KV for entities above ENTITY_CACHE_MIN when `cache` is
 * given), then the page's cards by primary key. Cards are always read from D1, so a video removed since the reads
 * were cached is simply not shown.
 */
export async function entityPage(
  db: D1Database,
  e: q.Entity,
  o: { type?: string; fmt?: string; sort: EntitySort; page: number; size: number },
  cache?: SwrCtx,
): Promise<EntityPageData> {
  const cached = !!cache && e.count > ENTITY_CACHE_MIN
  const heavy = cached
    ? (unpackEntityHeavy(
        await swr(
          cache,
          entityCacheKey(e.slug, o.type),
          { freshS: ENTITY_FRESH_S, keepS: ENTITY_KEEP_S, spacing: e.count > ENTITY_HEAVY_MIN ? { name: 'entity', everyS: ENTITY_REFRESH_EVERY_S } : undefined },
          async () => packEntityHeavy(await loadEntityHeavy(db, e, o.type)),
        ),
      ) ?? (await loadEntityHeavy(db, e, o.type)))
    : await loadEntityHeavy(db, e, o.type)
  const { long, shorts, formats } = orderEntityCands(heavy.cand, { sort: o.sort, fmt: o.fmt })
  const start = (o.page - 1) * o.size
  const pageIds = long.slice(start, start + o.size).map((x) => x.video_id)
  // Shorts: tagged ones first (title names it first), then those whose title carries the name, newest first
  const ftsShorts = heavy.sh
  const shortIds = o.page === 1 ? [...new Set([...shorts.map((x) => x.video_id), ...ftsShorts.map((x) => x.video_id)])].slice(0, 12) : []
  // every card comes from D1 (also the title-matched Shorts when they came from the cache: they may be gone by now)
  const fresh = cached ? [] : ftsShorts
  const cards = await q.videosByIds(db, [...pageIds, ...shortIds.filter((id) => !fresh.some((x) => x.video_id === id))])
  const by = new Map([...cards, ...fresh].map((x) => [x.video_id, x]))
  return {
    videos: pageIds.map((id) => by.get(id)).filter((x): x is q.VideoCard => !!x),
    shorts: shortIds.map((id) => by.get(id)).filter((x): x is q.VideoCard => !!x),
    formats,
    related: rankRelated(heavy.rel, { types: relatedTypes(e.type), max: 12 }),
    total: long.length,
    hasNext: long.length > start + o.size,
  }
}
