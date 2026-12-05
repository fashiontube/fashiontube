// D1 queries. Every list query has a LIMIT (the GROUP BY over channels returns ≤ 26 rows and is cached).
import { isolateCache } from './isolate-cache'
import { etDay } from './format'
import { querySeason } from '../search/season'

export type VideoCard = {
  video_id: string
  title: string | null
  published_at: string | null
  duration_sec: number | null
  view_count: number | null
  tier: string | null
  content_type: string | null
  live_status: string | null // live | upcoming | archive | none (migration 0002)
  scheduled_start: string | null
  is_short: number // 1 = YouTube Short (migration 0006)
  channel_id: string
  channel_name: string | null
  channel_handle: string | null
  channel_thumbnail: string | null
  /** 0 featured, 1 listed, 2 reserve (the agent API says candidate): the search page keeps the better copy of a duplicate (never a ranking
   *  signal from YouTube; docs/STANDARD.md band) */
  band_rank?: number | null
  /** channel vetting score 45–100 (docs/STANDARD.md) */
  channel_score?: number | null
  /** label: 3 = about fashion or beauty, 2 = partly, 1 = barely (the search page's order uses it as a prior) */
  fashion_relevance?: number | null
  /** channels.language: on the home page's cards (WITH_LANG; lib/home-pick.ts chooses per reader language) and the
   *  search page's (SEARCH_EXTRA; search/logic.ts readerTerm) */
  channel_language?: string | null
  /** channels.category and the label's categories (v2 cat, comma list): on the home page's cards only (HOME_EXTRA), by
   *  which watches and reselling come after fashion there (lib/home-pick.ts nextToFashion) */
  channel_category?: string | null
  cats?: string | null
  /** the label's names line (houses, designers, seasons …): only while the search page orders its window (SEARCH_EXTRA;
   *  the query's season against the video's), never kept with the page's data */
  facts?: string | null
}

/** A Short in the player feed: the card plus status.madeForKids (watch statistics only where it is 0) and the API's
 *  best thumbnail (maxres when YouTube has one: a sharper poster than hqdefault at full height). */
export type ShortCard = VideoCard & { mfk: number | null; thumbnail: string | null }

export type VideoFull = VideoCard & {
  description: string | null
  thumbnail: string | null // the best one YouTube has (maxres when there is one); the link preview's image
  has_caption: number | null
  summary_en: string | null // v1 labels only (v2 has no summaries)
  summary_zh: string | null
  sub_langs: string | null
  channel_language: string | null
  channel_band_rank: number | null
  // migration 0004 (v2 labels)
  label_v: string | null // 'v2' | 'v1' | null
  cats: string | null // v2 cat[] comma list
  facts: string | null // names line (houses, designers, seasons …) for the AI
  channel_only: number | null
  mfk: number | null // status.madeForKids: 1, 0, or null = unknown (watch logging only runs on 0)
}

export type Channel = {
  channel_id: string
  handle: string | null
  name: string | null
  tier: string | null
  category: string | null
  language: string | null
  region: string | null
  gender: string | null
  kind: string | null
  band: string | null
  band_rank: number
  score: number | null
  subscribers: number | null
  video_count: number | null
  site_videos: number
  api_thumbnail: string | null
  why: string | null
  why_en: string | null // why in English (migration 0011), shown on every non-Chinese UI
  why_hant: string | null // why in Traditional Chinese (migration 0010); null until filled
}

export type Entity = { slug: string; type: string; name: string; count: number; facets?: string | null }
/** One name on one video (watch page chips): its type and role in that video. */
export type VideoEntity = Entity & { role: string | null }

const CARD_COLS = `v.video_id, v.title, v.published_at, v.duration_sec, v.view_count, v.tier, v.content_type,
  v.live_status, v.scheduled_start, v.is_short, v.band_rank, v.fashion_relevance,
  v.channel_id, c.name AS channel_name, c.handle AS channel_handle, c.api_thumbnail AS channel_thumbnail, c.score AS channel_score`
const CARD_FROM = `FROM videos v JOIN channels c ON c.channel_id = v.channel_id`
const SHORT_COLS = `${CARD_COLS}, v.mfk, v.thumbnail`
/** Extra card column for the home statements (their `extra` argument): the channel's language, by which the home page
 *  chooses each reader's cards (lib/home-pick.ts). The same statements elsewhere (/live, /shorts, agent access) leave
 *  it out, so their output is unchanged. */
export const WITH_LANG = `, c.language AS channel_language`
/** The home statements' extra columns: the channel's language, and what lib/home-pick.ts nextToFashion reads (the
 *  channel's category, the label's categories). From the video and channel rows the card reads anyway: no extra rows. */
export const HOME_EXTRA = `${WITH_LANG}, c.category AS channel_category, v.cats`
/** Extra card columns for the search page's result window and Shorts row (searchVideos / videosByIds `extra`): the
 *  label's names, for the query's season (search/season.ts cardSeasons), and the channel's language, for each reader's
 *  order (search/logic.ts readerTerm). Read from the video and channel rows the card reads anyway: no extra rows. */
export const SEARCH_EXTRA = `, v.facts, c.language AS channel_language`
/** Feeds show published videos (and finished stream replays); live / upcoming streams have their own shelf and /live.
 *  NOT IN on purpose: it cannot use idx_videos_live, so the planner keeps the tier/band/channel recency indexes
 *  (an IN ('none','archive') made it pick idx_videos_live and scan every recent video of all tiers).
 *  channel_only = 0: videos the v2 label keeps off every feed (rel 1, chat/shopping streams, nsfw; export_d1.py)
 *  appear only on their channel page and in search. `a` = table alias prefix ('v.').
 *  is_short = 0: long-video feeds never show Shorts (they have their own row, /shorts, channel row and search row).
 *  A plain filter: no index has is_short as a key column (the Shorts indexes are partial on is_short = 1), so the
 *  plans stay the same (checked with EXPLAIN QUERY PLAN on the local 989k-row copy, 2026-11-12). */
const feed = (a = '') => `${a}live_status NOT IN ('live','upcoming') AND ${a}channel_only = 0 AND ${a}is_short = 0`
/** Not a channel-only video and not a Short (related lists, recommendations, entity pages, stream replays). */
const LISTED = (a = '') => `${a}channel_only = 0 AND ${a}is_short = 0`

const all = async <T>(stmt: D1PreparedStatement): Promise<T[]> => (await stmt.all<T>()).results ?? []
const isoAgo = (ms: number, now = Date.now()) => new Date(now - ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const DAY = 86_400_000

export const latestFeatured = (db: D1Database, limit: number, offset = 0) =>
  all<VideoCard>(db.prepare(`SELECT ${CARD_COLS} ${CARD_FROM} WHERE v.band_rank = 0 AND ${feed('v.')}
    ORDER BY v.published_at DESC LIMIT ?1 OFFSET ?2`).bind(limit, offset))

/** Newest featured uploads, at most `perChannel` per channel (window over the newest 2000). */
export const latestFeaturedDiverseStmt = (db: D1Database, limit: number, perChannel = 2, extra = '') =>
  db.prepare(`WITH recent AS (
      SELECT video_id, channel_id, published_at FROM videos WHERE band_rank = 0 AND ${feed()} ORDER BY published_at DESC LIMIT 2000),
    ranked AS (SELECT video_id, ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY published_at DESC) AS rn FROM recent)
    SELECT ${CARD_COLS}${extra} FROM ranked r JOIN videos v ON v.video_id = r.video_id JOIN channels c ON c.channel_id = v.channel_id
    WHERE r.rn <= ?2 ORDER BY v.published_at DESC LIMIT ?1`).bind(limit, perChannel)
export const latestFeaturedDiverse = (db: D1Database, limit: number, perChannel = 2) => all<VideoCard>(latestFeaturedDiverseStmt(db, limit, perChannel))

export const latestByTier = (db: D1Database, tier: string, limit: number, offset = 0) =>
  all<VideoCard>(db.prepare(`SELECT ${CARD_COLS} ${CARD_FROM} WHERE v.tier = ?1 AND ${feed('v.')}
    ORDER BY v.published_at DESC LIMIT ?2 OFFSET ?3`).bind(tier, limit, offset))

// ------------------------------------------------------------------ curated home shelves (by what the video is)

export type HomeSectionSpec = {
  key: string // = videos.shelf (export_d1.py shelf_of()); i18n home.sec.<key>; page /s/<key>
  recentDays: number // videos inside this window come first
  wideDays: number // fallback window when the recent one is thin (ranked after the recent ones)
}

/** The home shelves, in page order (the live shelf is added in front when anything is live/upcoming).
 *  Membership comes from the v2 label, not the channel tier (export_d1.py shelf_of()):
 *  runway = fmt runway · interviews = fmt interview · craft = fmt tutorial · history = fmt history/documentary
 *  that is timeless · beauty = cat makeup/skincare/haircare/fragrance/nails · red_carpet = fmt red_carpet. */
export const HOME_SECTIONS: HomeSectionSpec[] = [
  { key: 'runway', recentDays: 21, wideDays: 120 },
  { key: 'interviews', recentDays: 30, wideDays: 180 },
  { key: 'craft', recentDays: 60, wideDays: 365 },
  { key: 'history', recentDays: 90, wideDays: 1095 }, // timeless: wide fallback
  { key: 'beauty', recentDays: 21, wideDays: 120 },
  { key: 'red_carpet', recentDays: 14, wideDays: 180 },
]
export const SHELF_KEYS = HOME_SECTIONS.map((s) => s.key)

/**
 * Home ranking, one number per candidate (higher first), inside the shelf's window:
 *
 *   score = W.channel  × channel vetting score, (score − 45) / 55 → 0…1   (docs/STANDARD.md, 45–100)
 *         + W.recency  × position inside the wide window, 0 (oldest) … 1 (now)
 *         + W.behavior × on-site behavior                                  ← HOOK, 0 for now (see below)
 *
 * Candidates inside `recentDays` always come before the wider fallback window; one video per channel per shelf
 * (the channel's best-scoring candidate), as before.
 *
 * NOT USED: "YouTube popularity normalized by channel size and age" (views vs the channel's typical views at that
 * age). YouTube Developer Policies III.E.4 forbid using API Data "to create new or derived data or metrics", e.g.
 * "a score that factors in likes, total views, or any other API Data"
 * (https://developers.google.com/youtube/terms/developer-policies). Not built.
 *
 * HOOK(behavior): first-party signals from bh_video_day (migration 0004; plays, watch time, completions,
 * rewatched segments of our own viewers). When there is enough data, join a per-video score (e.g. a nightly
 * rollup table) into `scored` below and give W.behavior a weight.
 */
export const RANK_WEIGHTS = { channel: 1, recency: 0.35, behavior: 0 }

export function homeSectionStmt(db: D1Database, s: HomeSectionSpec, limit: number, now = Date.now(), extra = '') {
  const wide = isoAgo(s.wideDays * DAY, now)
  return db
    .prepare(`WITH cand AS (
        SELECT video_id, channel_id, published_at FROM videos
        WHERE shelf = ?4 AND published_at >= ?1 AND ${feed()}
        ORDER BY published_at DESC LIMIT 1500),
      scored AS (SELECT cand.video_id, cand.channel_id, cand.published_at, (cand.published_at >= ?2) AS fresh,
          ?5 * (MAX(45, MIN(100, COALESCE(c.score, 60))) - 45) / 55.0
          + ?6 * MAX(0, MIN(1, (julianday(cand.published_at) - julianday(?1)) / ?7))
          /* + W.behavior x behavior score: HOOK, see RANK_WEIGHTS */ AS score
        FROM cand JOIN channels c ON c.channel_id = cand.channel_id),
      best AS (SELECT video_id, channel_id, fresh, score,
        ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY fresh DESC, score DESC) AS rn FROM scored)
      SELECT ${CARD_COLS}${extra} FROM best b JOIN videos v ON v.video_id = b.video_id JOIN channels c ON c.channel_id = b.channel_id
      WHERE b.rn = 1
      ORDER BY b.fresh DESC, b.score DESC LIMIT ?3`)
    .bind(wide, isoAgo(s.recentDays * DAY, now), limit, s.key, RANK_WEIGHTS.channel, RANK_WEIGHTS.recency, s.wideDays)
}

/** /s/:shelf — every video on that shelf, newest first (index idx_videos_shelf). */
export const shelfVideos = (db: D1Database, shelf: string, limit: number, offset = 0) =>
  all<VideoCard>(db.prepare(`SELECT ${CARD_COLS} ${CARD_FROM} WHERE v.shelf = ?1 AND ${feed('v.')}
    ORDER BY v.published_at DESC LIMIT ?2 OFFSET ?3`).bind(shelf, limit, offset))

// ------------------------------------------------------------------ live (index idx_videos_live, migration 0002)

/** Live now. A stream whose start is more than 7 days old is treated as stale (export not refreshed). */
/** `tiers`: only streams of channels in these tiers (the home page's Live shelf: home-pick.ts LIVE_TIERS), a plain
 *  filter on the same index walk (EXPLAIN QUERY PLAN on the local copy: SEARCH v USING INDEX idx_videos_live). */
const tierIn = (tiers?: readonly string[]) => (tiers?.length ? ` AND v.tier IN (${tiers.filter((t) => /^[A-Z]$/.test(t)).map((t) => `'${t}'`).join(',')})` : '')

export const liveNowStmt = (db: D1Database, limit: number, now = Date.now(), maxAgeMs = 7 * DAY, extra = '', tiers?: readonly string[]) =>
  db.prepare(`SELECT ${CARD_COLS}${extra} ${CARD_FROM} WHERE v.live_status = 'live' AND COALESCE(v.actual_start, v.published_at) >= ?1 AND ${LISTED('v.')}${tierIn(tiers)}
    ORDER BY c.score DESC, COALESCE(v.actual_start, v.published_at) DESC LIMIT ?2`).bind(isoAgo(maxAgeMs, now), limit)

/** Upcoming, soonest first. Scheduled more than 6 h ago and still "upcoming" = stale, hidden. */
export const upcomingStmt = (db: D1Database, limit: number, now = Date.now(), extra = '', tiers?: readonly string[]) =>
  db.prepare(`SELECT ${CARD_COLS}${extra} ${CARD_FROM} WHERE v.live_status = 'upcoming' AND COALESCE(v.scheduled_start, v.published_at) >= ?1 AND ${LISTED('v.')}${tierIn(tiers)}
    ORDER BY COALESCE(v.scheduled_start, v.published_at) ASC LIMIT ?2`).bind(isoAgo(6 * 3_600_000, now), limit)

/** Finished streams (UULV archive) of the last `days`, newest first, at most 2 per channel. */
export const streamArchiveStmt = (db: D1Database, days: number, limit: number, now = Date.now(), extra = '') =>
  db.prepare(`WITH a AS (SELECT video_id, published_at, ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY published_at DESC) AS rn
      FROM videos WHERE live_status = 'archive' AND published_at >= ?1 AND ${LISTED()} ORDER BY published_at DESC LIMIT 1000)
    SELECT ${CARD_COLS}${extra} FROM a JOIN videos v ON v.video_id = a.video_id JOIN channels c ON c.channel_id = v.channel_id
    WHERE a.rn <= 2 ORDER BY a.published_at DESC LIMIT ?2`).bind(isoAgo(days * DAY, now), limit)

/** Run statements in one D1 round trip; results in order. */
export async function batchCards(db: D1Database, stmts: D1PreparedStatement[]): Promise<VideoCard[][]> {
  if (!stmts.length) return []
  const res = await db.batch<VideoCard>(stmts)
  return res.map((r) => r.results ?? [])
}

// ------------------------------------------------------------------ tiers

/** Channels and exported videos per tier (channels.site_videos), one GROUP BY over channels, cached 10 min. */
export type TierStat = { channels: number; videos: number }
const statsCache = isolateCache<Record<string, TierStat>>(600_000)
/** `scope`: the request (one read per request while nothing is cached; ./isolate-cache.ts). */
export function tierStats(db: D1Database, scope: object): Promise<Record<string, TierStat>> {
  return statsCache.get(scope, () =>
    all<{ tier: string; n: number; v: number | null }>(
      db.prepare(`SELECT tier, COUNT(*) AS n, SUM(site_videos) AS v FROM channels GROUP BY tier LIMIT 64`),
    ).then((rows) => Object.fromEntries(rows.map((r) => [r.tier, { channels: r.n, videos: r.v ?? 0 }])) as Record<string, TierStat>),
  )
}

export const tierCounts = async (db: D1Database, scope: object) =>
  Object.fromEntries(Object.entries(await tierStats(db, scope)).map(([k, s]) => [k, s.channels])) as Record<string, number>

/** Newest video id per tier (browse tiles). 26 index-range scans in one batch, cached 10 min per isolate. */
let coversCache: { at: number; value: Record<string, string> } | null = null
export async function tierCovers(db: D1Database, tiers: string[]): Promise<Record<string, string>> {
  if (coversCache && Date.now() - coversCache.at < 600_000) return coversCache.value
  const res = await db.batch<{ video_id: string }>(
    tiers.map((t) => db.prepare(`SELECT video_id FROM videos WHERE tier = ?1 AND ${feed()} ORDER BY published_at DESC LIMIT 1`).bind(t)),
  )
  const value: Record<string, string> = {}
  res.forEach((r, i) => {
    const id = r.results[0]?.video_id
    if (id) value[tiers[i]] = id
  })
  coversCache = { at: Date.now(), value }
  return value
}

/** A tier's channels: band, the site's own vetting score, then name (never YouTube's subscriber counts: the rule of
 *  every order on the site; it was the tie-break here until 2026-11-21). */
export const tierChannels = (db: D1Database, tier: string, limit: number, offset = 0) =>
  all<Channel>(db.prepare(`SELECT * FROM channels WHERE tier = ?1 ORDER BY band_rank, score DESC, name COLLATE NOCASE, channel_id
    LIMIT ?2 OFFSET ?3`).bind(tier, limit, offset))

export const channelByHandle = (db: D1Database, handle: string) => {
  const h = handle.startsWith('@') ? handle : '@' + handle
  return db.prepare(`SELECT * FROM channels WHERE handle = ?1 LIMIT 1`).bind(h).first<Channel>()
}

export const channelById = (db: D1Database, id: string) =>
  db.prepare(`SELECT * FROM channels WHERE channel_id = ?1`).bind(id).first<Channel>()

/** A channel's long videos (channel-only ones included), newest first. Its Shorts: channelShorts(). */
export const channelVideosStmt = (db: D1Database, channelId: string, limit: number, offset = 0) =>
  db.prepare(`SELECT ${CARD_COLS} ${CARD_FROM} WHERE v.channel_id = ?1 AND v.is_short = 0
    ORDER BY v.published_at DESC LIMIT ?2 OFFSET ?3`).bind(channelId, limit, offset)
export const channelVideos = (db: D1Database, channelId: string, limit: number, offset = 0) => all<VideoCard>(channelVideosStmt(db, channelId, limit, offset))

/** A keyword search inside one channel reads only that channel's FTS rows when it has at most this many videos (the
 *  rowids of its videos: ai/retrieve.ts channelFilter); 3 channels had more on 2026-11-25, and a channel that large
 *  fills a page of matches quickly. */
export const CHANNEL_AMONG_MAX = 8000

/** The ids of a channel's videos (long and Shorts), at most `limit`, in no particular order (channelFilter, and the search
 *  page's keyword side inside one channel: ai/search.ts). Plan, local copy 2026-11-25: SEARCH videos USING INDEX
 *  idx_videos_channel_recent (channel_id=?); 8,001 rows in 30 ms. */
export const channelVideoIdsStmt = (db: D1Database, channelId: string, limit: number) =>
  db.prepare(`SELECT video_id, is_short, tier FROM videos WHERE channel_id = ?1 LIMIT ?2`).bind(channelId, limit)

/** FTS rowids as a JSON list for `+rowid IN (SELECT value FROM json_each(?))` (decimal digits only; the unary + keeps
 *  the list out of the FTS index constraint, as ftsAmongStmt does). */
export const amongJson = (rids: string[]) => `[${rids.filter((r) => /^\d{1,19}$/.test(r)).join(',')}]`

/** Entity types a home chip section can show (v2 types; 'topic' and 'garment' are v1 leftovers). */
export const topEntities = (db: D1Database, type: string, limit: number) =>
  all<Entity>(db.prepare(`SELECT slug, type, name, count FROM entities WHERE type = ?1 ORDER BY count DESC LIMIT ?2`).bind(type, limit))

export const topEntitiesOfTypes = (db: D1Database, types: string[], limit: number) =>
  all<Entity>(db.prepare(`SELECT slug, type, name, count FROM entities WHERE type IN (${types.map((_, i) => `?${i + 2}`).join(',')})
    ORDER BY count DESC LIMIT ?1`).bind(limit, ...types))

/** The largest names of one type (the home page's name shelves, lib/home-names.ts): `limit` rows of idx_entities_type,
 *  already in count order (no sort). */
export const topEntitiesStmt = (db: D1Database, type: string, limit: number) =>
  db.prepare(`SELECT slug, type, name, count FROM entities WHERE type = ?1 ORDER BY count DESC LIMIT ?2`).bind(type, limit)

/** A bounded sample of one name's videos for its home tile (lib/home-names.ts: the cover, and for a house what it is):
 *  its first `limit` links by primary key (video ids in key order, so the same sample every time until links are added
 *  in its range), the listed long ones with what the cover and the kind are chosen by. Plan, local copy 2026-11-29:
 *  SEARCH video_entities USING PRIMARY KEY (slug=?) · SEARCH v USING INDEX sqlite_autoindex_videos_1 (video_id=?);
 *  at most 2 × `limit` rows. `tier` is the channel's tier, kept on the video row (what kind of channel the cover's
 *  picture comes from, without reading the channel). */
export const nameSampleStmt = (db: D1Database, slug: string, limit: number) =>
  db.prepare(`SELECT v.video_id, v.title, v.published_at, v.duration_sec, v.content_type, v.cats, v.fashion_relevance, v.band_rank, v.tier
    FROM (SELECT video_id FROM video_entities WHERE slug = ?1 LIMIT ?2) l JOIN videos v ON v.video_id = l.video_id
    WHERE ${feed('v.')}`).bind(slug, limit)

export const entityBySlug = (db: D1Database, slug: string) =>
  db.prepare(`SELECT slug, type, name, count, facets FROM entities WHERE slug = ?1`).bind(slug).first<Entity>()

// ------------------------------------------------------------------ entity pages and the search page's entity header
// Bounded reads only (D1 runs one query at a time: a slow one stalls every page that is not edge-cached). Plans checked
// with EXPLAIN QUERY PLAN on the local copy (989k long videos + Shorts, migrations through 0011), 2026-11-15:
//   entityCandidatesStmt (≤ ENTITY_LINKS_MAX links)  SEARCH video_entities USING PRIMARY KEY (slug=?) ·
//                        SEARCH v USING INDEX sqlite_autoindex_videos_1 (video_id=?)
//   entityCandidatesStmt (larger: + recent walk)     MERGE (UNION): the link walk as above, and SCAN videos USING
//                        INDEX idx_videos_recent (≤ ENTITY_RECENT_WALK rows) · SEARCH x EXISTS USING COVERING INDEX
//                        idx_video_entities_video (video_id=? AND slug=?) · then SEARCH v (video_id=?)
//   entityRelatedStmt    SEARCH video_entities USING PRIMARY KEY (slug=?) (≤ ENTITY_SAMPLE) ·
//                        SEARCH ve USING COVERING INDEX idx_video_entities_video (video_id=?) ·
//                        SEARCH e USING INDEX sqlite_autoindex_entities_1 (slug=?) · TEMP B-TREE (GROUP BY, ORDER BY)
//   relatedAmongStmt     SCAN j (json_each, ≤ ENTITY_RECENT_SAMPLE ids) · SEARCH ve USING COVERING INDEX
//                        idx_video_entities_video (video_id=?) · SEARCH e (slug=?) · TEMP B-TREE (GROUP BY, ORDER BY)
//   entityFormatsStmt   SEARCH video_entities USING PRIMARY KEY (slug=?) (≤ ENTITY_SAMPLE) · SEARCH v (video_id=?) ·
//                        TEMP B-TREE (GROUP BY, ORDER BY)
//   entityShortsStmt     SCAN video_fts VIRTUAL TABLE INDEX 0:M… (≤ 1500) · SEARCH v USING INDEX sqlite_autoindex_videos_1
//                        (video_id=?) · SEARCH c (channel_id=?) · TEMP B-TREE FOR ORDER BY (≤ 1500 rows)
//   taggedAmongStmt      SEARCH video_entities USING COVERING INDEX idx_video_entities_video (video_id=? AND slug=?) ·
//                        LIST SUBQUERY json_each (≤ 150 ids)
//   entitiesBySlugsStmt  SEARCH entities USING INDEX sqlite_autoindex_entities_1 (slug=?) · LIST SUBQUERY json_each
//   topicsOfVideosStmt   SCAN j (json_each, ≤ 24 ids) · SEARCH ve USING COVERING INDEX idx_video_entities_video
//                        (video_id=?) · SEARCH e (slug=?) · TEMP B-TREE (GROUP BY, ORDER BY)

/** Links read per entity page (primary-key prefix walk): every link of 99 % of entities; larger ones (Nike, Chanel …)
 *  get a stable arbitrary slice in key order (video ids are random), as related() does, plus the recent walk below. */
export const ENTITY_LINKS_MAX = 4000
/** Larger entities: the newest listed long videos walked (index idx_videos_recent, ~6 weeks) and probed for a link,
 *  so their newest videos are on the page although the slice above is arbitrary. */
export const ENTITY_RECENT_WALK = 8000
/** Links sampled for an entity's related names and leading formats. */
export const ENTITY_SAMPLE = 300

/** One candidate of an entity page: enough to order, filter and count formats in the Worker; cards are read after. */
export type EntityCand = {
  video_id: string
  channel_id: string
  content_type: string | null
  band_rank: number
  published_at: string | null
  duration_sec: number | null
  is_short: number
  named: number
  /** the title names a year before 2020 (an archive upload: "Prada Spring 2003"); Top puts the current ones first */
  archival: number
}

/**
 * Every candidate video of an entity page (long videos and Shorts, channel-only left out) with `named` = the title
 * names it (`globs`: search/logic.titleGlobs, matched against ' ' || lower(title) || ' '). `type` narrows to links where
 * the name has that type. Ordering, paging and the format counts happen in the Worker (search/logic.orderEntityCands).
 */
export function entityCandidatesStmt(db: D1Database, e: Entity, o: { type?: string; globs: string[] }) {
  const binds: unknown[] = [e.slug]
  let typeAt = 0
  if (o.type) typeAt = binds.push(o.type)
  const globAt = binds.length + 1
  binds.push(...o.globs.slice(0, 4))
  const named = o.globs.length
    ? `(${o.globs.slice(0, 4).map((_, i) => `(' ' || lower(COALESCE(v.title, '')) || ' ') GLOB ?${globAt + i}`).join(' OR ')})`
    : '0'
  const links = `SELECT video_id FROM video_entities WHERE slug = ?1${typeAt ? ` AND type = ?${typeAt}` : ''} LIMIT ${ENTITY_LINKS_MAX}`
  const from =
    e.count > ENTITY_LINKS_MAX
      ? `(SELECT video_id FROM (${links})
          UNION
          SELECT w.video_id FROM (SELECT video_id FROM videos WHERE channel_only = 0 AND is_short = 0 ORDER BY published_at DESC LIMIT ${ENTITY_RECENT_WALK}) w
          WHERE EXISTS (SELECT 1 FROM video_entities x WHERE x.slug = ?1 AND x.video_id = w.video_id${typeAt ? ` AND x.type = ?${typeAt}` : ''}))`
      : `(${links})`
  return db
    .prepare(`SELECT v.video_id, v.channel_id, v.content_type, v.band_rank, v.published_at, v.duration_sec, v.is_short, ${named} AS named,
        ((' ' || COALESCE(v.title, '') || ' ') GLOB '*[^0-9]19[0-9][0-9][^0-9]*' OR (' ' || COALESCE(v.title, '') || ' ') GLOB '*[^0-9]20[01][0-9][^0-9]*') AS archival
      FROM ${from} h CROSS JOIN videos v ON v.video_id = h.video_id
      WHERE v.channel_only = 0`)
    .bind(...binds)
}

/** Shorts whose title carries the entity's name (search/logic.titlePhraseMatch: an FTS5 phrase on the title column),
 *  newest first, from a bounded slice of the matches in index order (≤ 1500; the FTS rowid is a hash, so a stable
 *  arbitrary sample). Entity links on Shorts are sparse until their labels land, so the title is the signal here. */
export const entityShortsStmt = (db: D1Database, match: string, limit = 12) =>
  db
    .prepare(`SELECT ${SHORT_COLS} FROM (SELECT video_id FROM video_fts WHERE video_fts MATCH ?1 LIMIT 1500) f
      CROSS JOIN videos v ON v.video_id = f.video_id JOIN channels c ON c.channel_id = v.channel_id
      WHERE v.is_short = 1 AND v.channel_only = 0
      ORDER BY v.published_at DESC LIMIT ?2`)
    .bind(match, limit)

/** Names that co-occur with an entity in a bounded sample of its links (ENTITY_SAMPLE), with how many sampled videos
 *  share each (n). search/logic.rankRelated picks and orders them. */
export const entityRelatedStmt = (db: D1Database, slug: string) =>
  db
    .prepare(`SELECT e.slug, e.type, e.name, e.count, COUNT(*) AS n
      FROM (SELECT video_id FROM video_entities WHERE slug = ?1 LIMIT ${ENTITY_SAMPLE}) h
      CROSS JOIN video_entities ve ON ve.video_id = h.video_id
      CROSS JOIN entities e ON e.slug = ve.slug
      WHERE ve.slug != ?1 AND e.count >= 3
      GROUP BY e.slug ORDER BY n DESC LIMIT 80`)
    .bind(slug)

/** An entity's newest long videos whose names count for its related row besides the sample above (search/data.ts
 *  relatedRows): a sample in key order is arbitrary over time, so a house's current designer was missing. */
export const ENTITY_RECENT_SAMPLE = 150
/** Names on these videos (≤ ENTITY_RECENT_SAMPLE ids, the entity's newest: search/data.ts relatedRows), with how many of
 *  them carry each (n); the same rows as entityRelatedStmt. Plan (local copy, 2026-11-29): SCAN j (json_each) · SEARCH ve
 *  USING COVERING INDEX idx_video_entities_video (video_id=?) · SEARCH e USING INDEX sqlite_autoindex_entities_1
 *  (slug=?) · TEMP B-TREE (GROUP BY, ORDER BY): about 1,100 link rows for 150 videos, half the sample's. */
export const relatedAmongStmt = (db: D1Database, slug: string, ids: string[]) =>
  db
    .prepare(`SELECT e.slug, e.type, e.name, e.count, COUNT(*) AS n
      FROM json_each(?2) j
      CROSS JOIN video_entities ve ON ve.video_id = j.value
      CROSS JOIN entities e ON e.slug = ve.slug
      WHERE ve.slug != ?1 AND e.count >= 3
      GROUP BY e.slug ORDER BY n DESC LIMIT 80`)
    .bind(slug, JSON.stringify(ids.slice(0, ENTITY_RECENT_SAMPLE)))

/** Formats (videos.content_type) of a bounded sample of an entity's listed long videos, most common first. */
export const entityFormatsStmt = (db: D1Database, slug: string) =>
  db
    .prepare(`SELECT v.content_type AS fmt, COUNT(*) AS n
      FROM (SELECT video_id FROM video_entities WHERE slug = ?1 LIMIT ${ENTITY_SAMPLE}) h
      CROSS JOIN videos v ON v.video_id = h.video_id
      WHERE v.channel_only = 0 AND v.is_short = 0
      GROUP BY v.content_type ORDER BY n DESC LIMIT 8`)
    .bind(slug)

/** Which of these videos (≤ 150 ids) carry an entity's tag: one index probe (video_id, slug) per id. */
export const taggedAmongStmt = (db: D1Database, slug: string, ids: string[]) =>
  db.prepare(`SELECT video_id FROM video_entities WHERE slug = ?1 AND video_id IN (SELECT value FROM json_each(?2))`).bind(slug, JSON.stringify(ids.slice(0, 150)))

/** Entity rows by slug (primary key), ≤ 20 slugs. */
export const entitiesBySlugsStmt = (db: D1Database, slugs: string[]) =>
  db.prepare(`SELECT slug, type, name, count, facets FROM entities WHERE slug IN (SELECT value FROM json_each(?1)) LIMIT 20`).bind(JSON.stringify(slugs.slice(0, 20)))

/** The names carried by a list of videos (the search page's top results, ≤ 24) with how many of them carry each. */
export const topicsOfVideosStmt = (db: D1Database, ids: string[]) =>
  db
    .prepare(`SELECT e.slug, e.type, e.name, e.count, COUNT(*) AS n
      FROM json_each(?1) j
      CROSS JOIN video_entities ve ON ve.video_id = j.value
      CROSS JOIN entities e ON e.slug = ve.slug
      WHERE e.count >= 3
      GROUP BY e.slug ORDER BY n DESC, e.count DESC LIMIT 60`)
    .bind(JSON.stringify(ids.slice(0, 24)))

// ------------------------------------------------------------------ Shorts (migration 0006)

/**
 * The home Shorts row and the /shorts feed, ranked like the long-video shelves (homeSectionStmt), never by YouTube
 * views (Developer Policies III.E.4):
 *
 *   score = W.channel × channel vetting score, (score − 45) / 55 → 0…1
 *         + W.recency × position inside the candidate window, 0 (oldest candidate) … 1 (newest)
 *
 * Candidates = the newest SHORTS.window listed Shorts published within SHORTS.wideDays (index idx_videos_shorts; at
 * ~650 Shorts a day that is the last ~3 days). Those within SHORTS.recentDays come first. Order: every channel's best
 * Short (rn 1) by score, then every channel's second (rn 2) …, so a page never fills up with one channel and the
 * feed keeps going (offset paging over the window, SHORTS.window items at most).
 */
export const SHORTS = { recentDays: 3, wideDays: 180, window: 2000 }

/** The ranking's candidates and order (placeholders named by the caller: D1 refuses a statement with unused bindings). */
const shortsRankCte = (p: { wide: string; recent: string; window: string; wc: string; wr: string }) => `WITH cand AS (
        SELECT video_id, channel_id, published_at, cats FROM videos
        WHERE is_short = 1 AND channel_only = 0 AND published_at >= ${p.wide}
        ORDER BY published_at DESC LIMIT ${p.window}),
      span AS (SELECT MIN(julianday(published_at)) AS lo, MAX(julianday(published_at)) - MIN(julianday(published_at)) AS d FROM cand),
      scored AS (SELECT cand.video_id, cand.channel_id, cand.cats, c.category AS channel_category, (cand.published_at >= ${p.recent}) AS fresh,
          ${p.wc} * (MAX(45, MIN(100, COALESCE(c.score, 60))) - 45) / 55.0
          + ${p.wr} * CASE WHEN span.d > 0 THEN (julianday(cand.published_at) - span.lo) / span.d ELSE 1 END
          /* + W.behavior x behavior score: HOOK, see RANK_WEIGHTS */ AS score
        FROM cand CROSS JOIN span JOIN channels c ON c.channel_id = cand.channel_id),
      ranked AS (SELECT video_id, channel_id, cats, channel_category, fresh, score,
        ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY fresh DESC, score DESC) AS rn FROM scored)`

/** One page of the ranked feed as cards: the home page's Shorts row (computed by the cron). The /shorts pages take the
 *  feed from shortsRankedIdsStmt's stored order instead (index.tsx rankedShorts): this statement reads ~22,700 rows
 *  whatever the page (production 11-25: 55% of all rows read, 21,300 runs a day by /shorts/:id renders). */
export function shortsRankedStmt(db: D1Database, limit: number, offset = 0, now = Date.now(), extra = '') {
  return db
    .prepare(`${shortsRankCte({ wide: '?1', recent: '?2', window: '?5', wc: '?6', wr: '?7' })}
      SELECT ${SHORT_COLS}${extra} FROM ranked r JOIN videos v ON v.video_id = r.video_id JOIN channels c ON c.channel_id = r.channel_id
      ORDER BY r.rn, r.fresh DESC, r.score DESC, v.video_id LIMIT ?3 OFFSET ?4`)
    .bind(isoAgo(SHORTS.wideDays * DAY, now), isoAgo(SHORTS.recentDays * DAY, now), limit, offset, SHORTS.window, RANK_WEIGHTS.channel, RANK_WEIGHTS.recency)
}

/** The whole ranked feed (≤ SHORTS.window ids) in shortsRankedStmt's order, without the card join: computed once for
 *  every page and kept in KV (index.tsx rankedShorts); a page is a slice of it, its cards read by primary key
 *  (shortCardsByIds). With each Short's channel category and label categories (read by the ranking anyway), for
 *  lib/home-pick.ts fashionFirst. */
export function shortsRankedIdsStmt(db: D1Database, now = Date.now()) {
  return db
    .prepare(`${shortsRankCte({ wide: '?1', recent: '?2', window: '?3', wc: '?4', wr: '?5' })}
      SELECT video_id, channel_category, cats FROM ranked ORDER BY rn, fresh DESC, score DESC, video_id LIMIT ?3`)
    .bind(isoAgo(SHORTS.wideDays * DAY, now), isoAgo(SHORTS.recentDays * DAY, now), SHORTS.window, RANK_WEIGHTS.channel, RANK_WEIGHTS.recency)
}

/** Shorts-feed cards for these ids (≤ 50, primary key) in the order given; one that is no longer a listed Short (removed
 *  since the ids were stored) is left out. */
export async function shortCardsByIds(db: D1Database, ids: string[]): Promise<ShortCard[]> {
  const uniq = [...new Set(ids)].slice(0, 50)
  if (!uniq.length) return []
  const rows = await all<ShortCard>(
    db.prepare(`SELECT ${SHORT_COLS} ${CARD_FROM} WHERE v.video_id IN (SELECT value FROM json_each(?1)) AND v.is_short = 1 AND v.channel_only = 0`).bind(JSON.stringify(uniq)),
  )
  const by = new Map(rows.map((r) => [r.video_id, r]))
  return uniq.map((id) => by.get(id)).filter((v): v is ShortCard => !!v)
}
export const shortsRanked = (db: D1Database, limit: number, offset = 0, now = Date.now()) => all<ShortCard>(shortsRankedStmt(db, limit, offset, now))

/** A channel's Shorts newest first (channel-only ones included, like its long videos), optionally older than `before`
 *  (the channel feed: /shorts/:id?c=UC…). Index idx_videos_channel_shorts. */
export const channelShortsStmt = (db: D1Database, channelId: string, limit: number, offset = 0, before?: string) =>
  db.prepare(`SELECT ${SHORT_COLS} ${CARD_FROM} WHERE v.channel_id = ?1 AND v.is_short = 1${before ? ' AND v.published_at < ?4' : ''}
    ORDER BY v.published_at DESC LIMIT ?2 OFFSET ?3`).bind(...(before ? [channelId, limit, offset, before] : [channelId, limit, offset]))
export const channelShorts = (db: D1Database, channelId: string, limit: number, offset = 0, before?: string) =>
  all<ShortCard>(channelShortsStmt(db, channelId, limit, offset, before))

/** One video as a Shorts-feed card (is_short tells the route whether it belongs in the player). */
export const shortById = (db: D1Database, id: string) => db.prepare(`SELECT ${SHORT_COLS} ${CARD_FROM} WHERE v.video_id = ?1`).bind(id).first<ShortCard>()

/** Label chips for a page of Shorts: up to `per` names per video (most-used entity pages first). */
export async function shortsChips(db: D1Database, ids: string[], per = 4): Promise<Map<string, VideoEntity[]>> {
  const out = new Map<string, VideoEntity[]>()
  if (!ids.length) return out
  const rows = await all<VideoEntity & { video_id: string }>(db.prepare(`SELECT ve.video_id, e.slug, COALESCE(ve.type, e.type) AS type, e.name, e.count, ve.role
    FROM json_each(?1) j JOIN video_entities ve ON ve.video_id = j.value JOIN entities e ON e.slug = ve.slug
    ORDER BY e.count DESC LIMIT 400`).bind(JSON.stringify(ids.slice(0, 50))))
  for (const r of rows) {
    const list = out.get(r.video_id) ?? []
    if (list.length < per) list.push(r)
    out.set(r.video_id, list)
  }
  return out
}

export const videoFull = (db: D1Database, id: string) =>
  db.prepare(`SELECT ${CARD_COLS}, v.description, v.thumbnail, v.has_caption, v.summary_en, v.summary_zh, v.sub_langs,
      c.language AS channel_language, c.band_rank AS channel_band_rank,
      v.label_v, v.cats, v.facts, v.channel_only, v.mfk
    ${CARD_FROM} WHERE v.video_id = ?1`).bind(id).first<VideoFull>()

/** Names tagged on a video with their type and role in it (watch page "In this video", /api/video/:id).
 *  ve.type is NULL for rows from the v1 exporter: the entity's main type stands in. Max 8 per kind × 19 kinds. */
export const videoEntities = (db: D1Database, id: string) =>
  all<VideoEntity>(db.prepare(`SELECT e.slug, COALESCE(ve.type, e.type) AS type, e.name, e.count, ve.role FROM video_entities ve
    JOIN entities e ON e.slug = ve.slug WHERE ve.video_id = ?1 ORDER BY e.count DESC LIMIT 120`).bind(id))

/** Cards for a list of ids, returned in the order given (max 100: D1 bound-parameter limit).
 *  listedOnly: drop channel-only videos (related lists, recommendations). Local lists (later, history) keep them. */
export async function videosByIds(db: D1Database, ids: string[], opts: { listedOnly?: boolean; extra?: string } = {}): Promise<VideoCard[]> {
  const uniq = [...new Set(ids)].slice(0, 100)
  if (!uniq.length) return []
  const rows = await all<VideoCard>(db.prepare(`SELECT ${CARD_COLS}${opts.extra ?? ''} ${CARD_FROM}
    WHERE v.video_id IN (${uniq.map((_, i) => `?${i + 1}`).join(',')})${opts.listedOnly ? ` AND ${LISTED('v.')}` : ''}`).bind(...uniq))
  const by = new Map(rows.map((r) => [r.video_id, r]))
  return uniq.map((id) => by.get(id)).filter((v): v is VideoCard => !!v)
}

/** related(): entities up to this many links are sorted by date in full; larger ones are sampled. */
const RELATED_SORT_MAX = 1500
/** related(): links read per sampled entity. */
const RELATED_SAMPLE = 400

export type RelatedSeed = { slug: string; w: number; withShelf: boolean; count: number }

/** Which of a video's entity links seed "related" candidates, and how much a shared one is worth.
 *  Designers and named people/events say most about what a video is; a season only means something together with
 *  the format (SS27 + runway = the other SS27 shows); houses with thousands of videos are covered by the channel lists. */
export function relatedSeeds(links: { slug: string; type: string | null; role: string | null; count: number }[], shelf: string | null): RelatedSeed[] {
  const out: RelatedSeed[] = []
  const take = (types: string[], w: number, n: number, maxCount: number, withShelf = false) => {
    links
      .filter((l) => types.includes(l.type ?? '') && l.role !== 'music' && l.count >= 2 && l.count <= maxCount && !out.some((o) => o.slug === l.slug))
      .sort((a, b) => a.count - b.count)
      .slice(0, n)
      .forEach((l) => out.push({ slug: l.slug, w, withShelf, count: l.count }))
  }
  take(['designer'], 3, 2, 20000)
  take(['house'], 2.5, 1, 3000)
  if (shelf) take(['season'], 2, 1, 20000, true)
  take(['person', 'event', 'venue', 'collab', 'era', 'style'], 1.5, 2, 5000)
  take(['credit'], 1, 1, 5000)
  take(['item', 'material', 'technique', 'product', 'garment', 'topic'], 0.6, 2, 3000)
  return out
}

/** Watch-page "related", from the labels: same channel and format first, then videos sharing the designer, house,
 *  people or event, the same season in the same format (other houses' shows), and rarer items/techniques.
 *  A different format costs a point when this video has one (a lipstick film is not related to a runway show).
 *  At most 5 per channel. Bounded reads: the channel + format list uses idx_videos_channel_shelf (migration 0009),
 *  entity lists read at most 2 x RELATED_SORT_MAX rows (sorted) or 2 x RELATED_SAMPLE (sampled). */
export type RelatedRow = { video_id: string; channel_id: string; shelf: string | null }
/** Where related() keeps a small name's list (its newest RELATED_NEWEST + 1 listed long videos, this video's own
 *  included): the same for every watch page that carries the name, while reading it costs every link of the name and
 *  every link's video (production 11-25: 285M rows a day, a third of all rows read, from crawlers' watch pages).
 *  index.tsx keeps them in the edge cache; without one, every list is read. */
export type RelatedListCache = { get(slugs: string[]): Promise<Map<string, RelatedRow[]>>; put(slug: string, rows: RelatedRow[]): void }
/** A small name's list on a watch page: its newest this many (this video left out). */
const RELATED_NEWEST = 40

export async function related(db: D1Database, id: string, channelId: string, limit = 12, cache?: RelatedListCache): Promise<VideoCard[]> {
  const [self, links] = await db.batch<any>([
    db.prepare(`SELECT shelf FROM videos WHERE video_id = ?1`).bind(id),
    db.prepare(`SELECT ve.slug, ve.type, ve.role, e.count FROM video_entities ve JOIN entities e ON e.slug = ve.slug WHERE ve.video_id = ?1`).bind(id),
  ])
  const shelf: string | null = (self.results?.[0] as { shelf: string | null } | undefined)?.shelf ?? null
  const seeds = relatedSeeds((links.results ?? []) as { slug: string; type: string | null; role: string | null; count: number }[], shelf)
  type Row = RelatedRow
  // a list is read (stmt), or taken from the cache (rows); `newest` = a small name's list: read one longer than shown and
  // without this video's own exclusion, so the same stored list serves every video that carries the name
  const lists: { w: number; stmt?: D1PreparedStatement; rows?: Row[]; newest?: string }[] = [
    { w: 0.7, stmt: db.prepare(`SELECT video_id, channel_id, shelf FROM videos WHERE channel_id = ?1 AND video_id != ?2 AND ${LISTED()} ORDER BY published_at DESC LIMIT 6`).bind(channelId, id) },
  ]
  if (shelf)
    lists.push({ w: 1.5, stmt: db.prepare(`SELECT video_id, channel_id, shelf FROM videos WHERE channel_id = ?1 AND video_id != ?2 AND shelf = ?3 AND ${LISTED()}
      ORDER BY published_at DESC LIMIT 8`).bind(channelId, id, shelf) })
  const small = (s: RelatedSeed) => !s.withShelf && s.count <= RELATED_SORT_MAX
  const stored = cache ? await cache.get(seeds.filter(small).map((s) => s.slug)).catch(() => new Map<string, Row[]>()) : new Map<string, Row[]>()
  for (const s of seeds) {
    // Small entity: its newest 40 (reads every link once, <= 2 x RELATED_SORT_MAX rows), from the cache when it holds
    // them. Large entity, or one filtered by shelf (a season): sorting by date would read all its links (up to 20k) on
    // every watch page, and with the shelf term SQLite walks the whole shelf index instead (11-13: 30-40k rows per
    // query, D1 overloaded). Those take a bounded slice of the link list in primary-key order from this video's id on
    // (video ids are random, so it is a stable arbitrary sample of the entity): at most RELATED_SAMPLE links read.
    if (small(s)) {
      const kept = stored.get(s.slug)
      if (kept) lists.push({ w: s.w, rows: kept })
      else
        lists.push({ w: s.w, newest: s.slug, stmt: db.prepare(`SELECT v.video_id, v.channel_id, v.shelf FROM video_entities ve CROSS JOIN videos v ON v.video_id = ve.video_id
          WHERE ve.slug = ?1 AND ${LISTED('v.')} ORDER BY v.published_at DESC LIMIT ${RELATED_NEWEST + 1}`).bind(s.slug) })
      continue
    }
    const shelfSql = s.withShelf ? ' AND v.shelf = ?3' : ''
    const binds = s.withShelf ? [s.slug, id, shelf] : [s.slug, id]
    const sql = `SELECT v.video_id, v.channel_id, v.shelf FROM (SELECT video_id FROM video_entities WHERE slug = ?1 AND video_id > ?2 LIMIT ${RELATED_SAMPLE}) s
          JOIN videos v ON v.video_id = s.video_id WHERE ${LISTED('v.')}${shelfSql} LIMIT 40`
    lists.push({ w: s.w, stmt: db.prepare(sql).bind(...binds) })
  }
  const read = lists.filter((l) => l.stmt)
  const got = read.length ? await db.batch<Row>(read.map((l) => l.stmt!)) : []
  read.forEach((l, i) => {
    l.rows = got[i]?.results ?? []
    if (l.newest) cache?.put(l.newest, l.rows)
  })
  // a small name's list without this video: the newest RELATED_NEWEST others (what `video_id != this` LIMIT 40 read)
  const res = lists.map((l) => ({ results: l.newest || !l.stmt ? (l.rows ?? []).filter((r) => r.video_id !== id).slice(0, RELATED_NEWEST) : (l.rows ?? []) }))
  const score = new Map<string, number>()
  const meta = new Map<string, Row>()
  res.forEach((r, li) => {
    const rows = r.results ?? []
    rows.forEach((row, i) => {
      meta.set(row.video_id, row)
      score.set(row.video_id, (score.get(row.video_id) ?? 0) + lists[li].w + 0.2 * (1 - i / rows.length))
    })
  })
  if (shelf) for (const [vid, row] of meta) score.set(vid, score.get(vid)! + (row.shelf === shelf ? 1.5 : -1))
  // At most 5 per channel; when that leaves the list short, fill from the rest. A few spare for title dedupe.
  const ordered = [...score.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k)
  const want = limit + 4
  const perChannel = new Map<string, number>()
  const ids: string[] = []
  for (const vid of ordered) {
    const ch = meta.get(vid)!.channel_id
    if ((perChannel.get(ch) ?? 0) >= 5) continue
    perChannel.set(ch, (perChannel.get(ch) ?? 0) + 1)
    ids.push(vid)
    if (ids.length >= want) break
  }
  for (const vid of ordered) {
    if (ids.length >= want) break
    if (!ids.includes(vid)) ids.push(vid)
  }
  const seen = new Set<string>()
  return (await videosByIds(db, ids, { listedOnly: true }))
    .filter((v) => {
      const t = (v.title ?? v.video_id).toLowerCase().replace(/\s+/g, ' ').trim()
      if (seen.has(t)) return false
      seen.add(t)
      return true
    })
    .slice(0, limit)
}

/** forYou(): links read per name. A name with at most this many links is read whole and its newest videos taken; a
 *  larger one (sneaker 36,775 links, nike 30,715, chanel 14,024 on the local copy) reads a slice of this many in key
 *  order, as related() does, from a start that moves every ET day and wraps around (video ids are random, so each day a
 *  different arbitrary sample, newest first within it). Before 2026-11-21 every link was read and sorted by date: eight
 *  large names were ~300k rows per request (0.75 s warm, 8 s cold locally). */
export const FORYOU_LINKS = 500
/** Characters of a video id in byte order (the order of the video_entities primary key). */
const ID_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz'
/** Where a name's slice starts today: one id character picked from the slug and the day (stable for the day). */
export function forYouSliceStart(slug: string, day: string): string {
  let h = 2166136261
  for (const ch of `${day}|${slug}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619)
  return ID_CHARS[(h >>> 0) % ID_CHARS.length]
}
/** One name's candidates for forYou: at most FORYOU_LINKS links (from `start`, then wrapping to the ids before it) by
 *  primary key, their videos by primary key, newest 24 listed long videos. Plan (local copy): SEARCH video_entities
 *  USING PRIMARY KEY (slug=? AND video_id>?) · (slug=? AND video_id<?) · SEARCH v USING INDEX sqlite_autoindex_videos_1. */
export const forYouNameStmt = (db: D1Database, slug: string, start: string, limit = 24) =>
  db
    .prepare(`SELECT v.video_id, v.published_at FROM (
        SELECT video_id FROM (SELECT video_id FROM video_entities WHERE slug = ?1 AND video_id >= ?2 LIMIT ${FORYOU_LINKS})
        UNION ALL SELECT video_id FROM (SELECT video_id FROM video_entities WHERE slug = ?1 AND video_id < ?2 LIMIT ${FORYOU_LINKS})
        LIMIT ${FORYOU_LINKS}) s
      CROSS JOIN videos v ON v.video_id = s.video_id
      WHERE ${LISTED('v.')} ORDER BY v.published_at DESC LIMIT ?3`)
    .bind(slug, start, limit)

/** ForYou v1: candidates from weighted channels/entities, scored = weights + recency. Bounded: ≤ 8 channels × 24 rows
 *  (index idx_videos_channel_recent) and ≤ 8 names × FORYOU_LINKS links. */
export async function forYou(db: D1Database, channels: Map<string, number>, entities: Map<string, number>, limit = 48, day = etDay()) {
  const chIds = [...channels.keys()].slice(0, 8)
  const slugs = [...entities.keys()].slice(0, 8)
  const stmts = [
    ...chIds.map((cid) => db.prepare(`SELECT video_id, published_at FROM videos WHERE channel_id = ?1 AND ${LISTED()} ORDER BY published_at DESC LIMIT 24`).bind(cid)),
    ...slugs.map((s) => forYouNameStmt(db, s, forYouSliceStart(s, day))),
  ]
  if (!stmts.length) return latestFeatured(db, limit)
  const res = await db.batch<{ video_id: string; published_at: string | null }>(stmts)
  const now = Date.now()
  const score = new Map<string, number>()
  res.forEach((r, i) => {
    const w = i < chIds.length ? channels.get(chIds[i])! : entities.get(slugs[i - chIds.length])!
    for (const row of r.results) {
      const ageDays = row.published_at ? Math.max(0, (now - Date.parse(row.published_at)) / 86_400_000) : 365
      const recency = Math.exp(-ageDays / 120)
      const prev = score.get(row.video_id)
      score.set(row.video_id, (prev ?? recency) + w)
    }
  })
  const ids = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([k]) => k)
  return videosByIds(db, ids)
}

/** The quoted FTS5 terms of a text (at most `max`; CJK split per character, as the exporter indexes it); the last
 *  one a prefix ("runw" finds runway) when `prefixLast`. */
function ftsTerms(q: string, prefixLast: boolean, max = 8): string[] {
  const terms = q
    .normalize('NFKC')
    .replace(/["*^:()]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, max)
  const CJK = /([぀-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ])/g
  return terms.map((term, i) => {
    const split = term.replace(CJK, ' $1 ').trim().replace(/\s+/g, ' ')
    const isLast = i === terms.length - 1
    const prefix = prefixLast && isLast && !/\s/.test(split) && /^[\p{L}\p{N}]{2,}$/u.test(split) ? '*' : ''
    return `"${split}"${prefix}`
  })
}

/** Build a safe FTS5 MATCH expression: every term quoted; CJK split per character (matches the exporter). */
export function ftsQuery(q: string): string | null {
  const terms = ftsTerms(q, true)
  return terms.length ? terms.join(' ') : null
}

/**
 * The search page's MATCH (its result list, Shorts row, filters, "Newest", the late results' window): ftsQuery, except
 * that a season in the query (search/season.ts querySeason: FW24, AW24, Fall-Winter 2024/25, 24AW, the year with the
 * Chinese or Japanese characters for autumn-winter …) matches in its common spellings (seasonFts: an OR group of 4 to 13
 * terms), and words that only say "the show" next to it (runway, show, collection …) are not required when another
 * word is left: "Chanel FW24 runway" = "Chanel" AND (FW24 in its spellings). Without a season: ftsQuery, unchanged.
 */
export function searchMatch(q: string): string | null {
  const s = querySeason(q)
  if (!s) return ftsQuery(q)
  return [...ftsTerms(s.restWords.join(' '), s.prefix, 7), s.fts].join(' AND ')
}

/** since: published_at ≥ (ISO); len: duration_sec between (seconds, both included); cap: rank only the `cap` best matches
 *  (see SEARCH_FILTER_CAP; set by itself whenever since, len or tier is). handle: the search page's ?channel=, read as the
 *  channel's id first (byChannel). */
type SearchOpts = { tier?: string; handle?: string; limit: number; offset: number; short?: boolean; since?: string; len?: [number, number]; cap?: number; extra?: string }
type StmtOpts = Omit<SearchOpts, 'handle'> & { channelId?: string }

/**
 * The ?channel= filter by the channel's id (one primary-key-sized read, idx_channels_handle): null when no channel has
 * that handle, and then no keyword query runs at all. The filter is applied in the walk over the query's matches in rank
 * order, so a handle that matched nothing used to walk every match of the query before answering "nothing" (sweep
 * 2026-11-25, local copy: "chanel" 4 s, "makeup" 14 s per request, for a mistyped handle in the search page's box).
 */
async function byChannel(db: D1Database, opts: SearchOpts): Promise<StmtOpts | null> {
  const { handle, ...rest } = opts
  if (!handle) return rest
  const ch = await channelByHandle(db, handle)
  return ch ? { ...rest, channelId: ch.channel_id } : null
}

/** A search with an upload-date, length or tier filter (the search page's ?date= / ?len= / ?tier=) ranks only this many
 *  of the best keyword matches, then joins and filters them in rank order: the plain query walks every match in rank
 *  order until its page is full, and a narrow filter on a broad query ("makeup", 76k matches) would read all of them
 *  ("makeup" in tier J, 2026-11-25, local copy: 0.8 s warm, 10-15 s cold). A small tier does not get here: its matches
 *  come from the tier walk (TIER_WALK_MAX), exactly; this cap is for the large tiers and for when the walk is missing. */
export const SEARCH_FILTER_CAP = 2000
/** "Newest" takes the matches older than the recent walk from this many of the best keyword matches (searchPool). */
export const SEARCH_POOL_MAX = 2000

/**
 * FTS5 query for the search page, ranked by f.rank (bm25) only. null when the query has no searchable term.
 * With since / len / cap the FTS side is a bounded subquery (plan, local copy 2026-11-19: CO-ROUTINE f · SCAN video_fts
 * VIRTUAL TABLE INDEX 32:M… · SCAN f · SEARCH v USING INDEX sqlite_autoindex_videos_1 (video_id=?) · SEARCH c USING
 * INDEX sqlite_autoindex_channels_1 (channel_id=?); no temp b-tree: the outer order is the subquery's).
 */
function searchStmt(db: D1Database, q: string, opts: StmtOpts, cols: string): D1PreparedStatement | null {
  const match = searchMatch(q)
  if (!match) return null
  const cap = opts.cap ?? (opts.since || opts.len || opts.tier ? SEARCH_FILTER_CAP : 0)
  const where = cap ? [] : ['video_fts MATCH ?1']
  const binds: unknown[] = [match]
  if (opts.short != null) where.push(`v.is_short = ${opts.short ? 1 : 0}`)
  if (opts.tier) {
    binds.push(opts.tier)
    where.push(`v.tier = ?${binds.length}`)
  }
  if (opts.channelId) {
    binds.push(opts.channelId)
    where.push(`v.channel_id = ?${binds.length}`)
  }
  if (opts.since) {
    binds.push(opts.since)
    where.push(`v.published_at >= ?${binds.length}`)
  }
  if (opts.len) {
    binds.push(opts.len[0], opts.len[1])
    where.push(`v.duration_sec BETWEEN ?${binds.length - 1} AND ?${binds.length}`)
  }
  binds.push(opts.limit, opts.offset)
  const sql = cap
    ? `SELECT ${cols} FROM (SELECT video_id, rank FROM video_fts WHERE video_fts MATCH ?1 ORDER BY rank LIMIT ${Math.floor(cap)}) f
    CROSS JOIN videos v ON v.video_id = f.video_id JOIN channels c ON c.channel_id = v.channel_id${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
    ORDER BY f.rank LIMIT ?${binds.length - 1} OFFSET ?${binds.length}`
    : `SELECT ${cols} FROM video_fts f JOIN videos v ON v.video_id = f.video_id
    JOIN channels c ON c.channel_id = v.channel_id WHERE ${where.join(' AND ')}
    ORDER BY f.rank LIMIT ?${binds.length - 1} OFFSET ?${binds.length}`
  return db.prepare(sql).bind(...binds)
}

/** Full-text search. short: false = long videos only (the result list), true = Shorts only (the Shorts row). */
export async function searchVideos(db: D1Database, q: string, opts: SearchOpts): Promise<VideoCard[]> {
  if (!searchMatch(q)) return []
  const o = await byChannel(db, opts)
  const stmt = o && searchStmt(db, q, o, CARD_COLS + (opts.extra ?? ''))
  return stmt ? all<VideoCard>(stmt) : []
}

/** Same query and order as searchVideos, ids only (the /search page's keyword hits past the hybrid window). */
export async function searchVideoIds(db: D1Database, q: string, opts: SearchOpts): Promise<string[]> {
  if (!searchMatch(q)) return []
  const o = await byChannel(db, opts)
  const stmt = o && searchStmt(db, q, o, 'v.video_id')
  return stmt ? (await all<{ video_id: string }>(stmt)).map((r) => r.video_id) : []
}

// ------------------------------------------------------------------ search page: "Newest" and the upload-date filter
// Plans checked with EXPLAIN QUERY PLAN on the local copy (989k long videos), 2026-11-19; times warm, same copy:
//   recentWalkStmt   SEARCH videos USING INDEX idx_videos_recent (published_at>?)   (32 days: 6,933 rows, 12 ms; once per
//                    10 minutes for everyone, search/data.ts recentWalk)
//   ftsAmongStmt     SCAN video_fts VIRTUAL TABLE INDEX 0:M… (ranked: 32:M…) · LIST SUBQUERY (json_each) · BLOOM FILTER
//                    unranked 2.5–15 ms, ranked = an ordinary search (18–100 ms on "dior" … "makeup")
//   searchPool       the capped searchStmt, ids and dates (≤ SEARCH_POOL_MAX rows; +10–40 ms over an ordinary search, warm)
//   matchesMoreThan  SCAN video_fts VIRTUAL TABLE INDEX 0:M… (the doclist, ≤ cap + 1 rows)
// The tier filter, checked on production 2026-11-29 (plans only):
//   tierSizeStmt     SEARCH videos USING COVERING INDEX idx_videos_tier_recent (tier=?) (≤ TIER_WALK_MAX + 1 index rows)
//   tierWalkStmt     SEARCH videos USING INDEX idx_videos_tier_recent (tier=?) (small tiers only, once an hour each)
//   ftsAmongStmt     ranked, as above: SCAN video_fts VIRTUAL TABLE INDEX 32:M… · LIST SUBQUERY · BLOOM FILTER
//   searchStmt+tier  CO-ROUTINE f · SCAN video_fts VIRTUAL TABLE INDEX 32:M… (≤ SEARCH_FILTER_CAP) · SEARCH v USING
//                    INDEX sqlite_autoindex_videos_1 (video_id=?); before: SCAN f … then a video row per match, unbounded
// Local copy, "makeup" in tier J (76 of 75,906 matches): walk 7,922 rows 224 ms (once an hour), ranked membership 86 ms
// warm / 0.9 s cold, against 0.45 s warm / 14.6 s cold for the unbounded plan; the same 76 videos in the same order.

/** The recent walk covers this many days back (the "this month" filter is 30) … */
export const WALK_DAYS = 32
/** … or this many long videos, whichever is less (about six weeks of uploads in 2026-11; ENTITY_RECENT_WALK). */
export const WALK_MAX = 8000

/** The newest long videos (channel-only ones included, as in keyword search), newest first. */
export const recentWalkStmt = (db: D1Database, since: string) =>
  db
    .prepare(`SELECT video_id, channel_id, tier, published_at, duration_sec FROM videos WHERE published_at >= ?1 AND is_short = 0
      ORDER BY published_at DESC LIMIT ?2`)
    .bind(since, WALK_MAX)

/**
 * A tier with at most this many videos (long and Shorts together) is searched exactly: its videos' FTS rowids are read
 * once an hour for everyone (search/data.ts tierWalk) and a query's matches among them come from one query over the
 * query's doclist (ftsAmongStmt, ranked: the cost of an ordinary search, no video rows read). A larger tier takes the
 * capped statement (SEARCH_FILTER_CAP). On 2026-11-29, 12 of the 26 tiers were this small (5,014 to 16,678 rows); the
 * other 14 have 21,859 long videos or more. A list this long is a 400 KB parameter, which D1 takes (20,000 rowids in
 * json_each: 0.9 ms on production, 2026-11-29).
 */
export const TIER_WALK_MAX = 20_000

/** A tier's videos, counted up to TIER_WALK_MAX + 1 from the index alone (no video rows read). */
export const tierSizeStmt = (db: D1Database, tier: string) =>
  db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM videos WHERE tier = ?1 LIMIT ?2)`).bind(tier, TIER_WALK_MAX + 1)

/** Every video of a tier (long and Shorts, channel-only ones included, as in keyword search), in no particular order. */
export const tierWalkStmt = (db: D1Database, tier: string) =>
  db.prepare(`SELECT video_id, is_short FROM videos WHERE tier = ?1 LIMIT ?2`).bind(tier, TIER_WALK_MAX + 1)

/**
 * Which of these FTS rows (rowids: ingest/label ftsRowid of the video id, as the exporter and the daily update write
 * them) match the query, as decimal strings (a 63-bit rowid does not survive a JS number). Unranked it reads only the
 * query's doclist; ranked it adds FTS5's rank order (the cost of an ordinary search). The unary + keeps the list out of
 * the FTS index constraint: as a constraint FTS5 runs the whole MATCH again for every rowid (seconds, measured).
 * null when the query has no searchable term or the list is empty.
 */
export function ftsAmongStmt(db: D1Database, q: string, rids: string[], ranked: boolean, limit?: number): D1PreparedStatement | null {
  const match = searchMatch(q)
  const list = rids.filter((r) => /^\d{1,19}$/.test(r))
  if (!match || !list.length) return null
  return db
    .prepare(`SELECT CAST(rowid AS TEXT) AS rid FROM video_fts WHERE video_fts MATCH ?1 AND +rowid IN (SELECT value FROM json_each(?2))${ranked ? ' ORDER BY rank' : ''} LIMIT ?3`)
    .bind(match, `[${list.join(',')}]`, Math.min(limit ?? list.length, list.length))
}

/** The best keyword matches (≤ SEARCH_POOL_MAX, rank order) inside the filters, ids and upload dates only. */
export async function searchPool(db: D1Database, q: string, opts: Omit<SearchOpts, 'limit' | 'offset' | 'cap' | 'short'>): Promise<{ video_id: string; published_at: string | null }[]> {
  if (!searchMatch(q)) return []
  const o = await byChannel(db, { ...opts, short: false, limit: SEARCH_POOL_MAX, offset: 0, cap: SEARCH_POOL_MAX })
  const stmt = o && searchStmt(db, q, o, 'v.video_id, v.published_at')
  return stmt ? all<{ video_id: string; published_at: string | null }>(stmt) : []
}

/** Does the query match more than `cap` rows (so a capped search may have left matches out)? The doclist only. */
export async function matchesMoreThan(db: D1Database, q: string, cap: number): Promise<boolean> {
  const match = searchMatch(q)
  if (!match) return false
  const r = await db.prepare(`SELECT count(*) AS n FROM (SELECT rowid FROM video_fts WHERE video_fts MATCH ?1 LIMIT ?2)`).bind(match, cap + 1).first<{ n: number }>()
  return (r?.n ?? 0) > cap
}

export const searchChannels = (db: D1Database, q: string, tier: string | undefined, limit: number): Promise<Channel[]> => {
  const like = `%${q.replace(/[%_\\]/g, (m) => '\\' + m)}%`
  // D1 refuses a LIKE pattern longer than 50 bytes. A text that long is a question, not a channel's name: no channels.
  if (new TextEncoder().encode(like).length > 50) return Promise.resolve([])
  return all<Channel>(db.prepare(`SELECT * FROM channels WHERE (name LIKE ?1 ESCAPE '\\' OR handle LIKE ?1 ESCAPE '\\')
    ${tier ? 'AND tier = ?3' : ''} ORDER BY band_rank, score DESC LIMIT ?2`).bind(...(tier ? [like, limit, tier] : [like, limit])))
}

/** meta rows, cached 60 s per isolate (the settled value; ./isolate-cache.ts says why not the promise). Calls with the
 *  same `scope` (the request) share one read, so a page can start it early (index.tsx does) and render() awaits the
 *  same read instead of a second sequential round trip. A failed read gives {} and is tried again by the next request. */
const metaCache = isolateCache<Record<string, string>>(60_000)
export function meta(db: D1Database, scope: object): Promise<Record<string, string>> {
  return metaCache
    .get(scope, () =>
      all<{ key: string; value: string }>(db.prepare(`SELECT key, value FROM meta LIMIT 100`)).then(
        (rows) => Object.fromEntries(rows.map((r) => [r.key, r.value])) as Record<string, string>,
      ),
    )
    .catch(() => ({}) as Record<string, string>)
}
