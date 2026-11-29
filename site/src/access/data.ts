// Agent access: the 8 tools' reads. No language model is called here (the connecting agent's own model reasons); the
// only model call is a query embedding for search by meaning, through the path /search and the agent already use
// (ai/qvec.ts: edge-cached 30 days, daily cap SEARCH_VECTOR_DAILY_MAX shared with /search, AI_AGENT_EMBED_TIMEOUT_MS).
//
// D1 has little headroom (CLAUDE.md), so every read below is an existing bounded, index-driven statement (lib/db.ts,
// ai/retrieve.ts, ai/tools.ts) and every result is kept in KV by its normalized arguments (lib/kv-swr.ts): a repeated
// call costs D1 nothing.
//   tool            reads                                                              KV key                 fresh / kept
//   search_videos   ai/vector search (FTS all-words + Vectorize), hydrate ≤ 108 by pk,  ag:v2:s:<emb>:<hash>   10 min / 6 h
//                   question entities ≤ 40 by pk                                       (not kept: vector late or failed)
//   get_video       videoFull (pk), videoEntities (≤ 120), related (watch page's)      ag:v1:v:<id>           6 h / 2 d
//   get_name        resolve: ≤ 20 entity slugs by pk                                    ag:v2:nr:<hash>        1 d / 2 d
//                   data: the entity page's KV copy when there is one (read only), else ag:v1:n:<slug>         6 h / 2 d
//                   entityCandidatesStmt + entityRelatedStmt (one batch), then          (refreshes of names over 1,000
//                   relatedAmongStmt (> 300 links: search/data.ts relatedRows); cards   links share the entity pages' slot)
//                   by pk
//   get_channel     channel by id / handle / name; channelVideos(12)                     ag:v1:c:<hash>         1 h / 1 d
//   list_channels   tierChannels(500) or searchChannels(100) (channels: 3,874 rows)      ag:v1:lc:<hash>        6 h / 2 d
//   whats_new       latestFeaturedDiverse(60) | latestByTier(80) | homeSectionStmt(40)   ag:v1:new:<hash>       15 min / 6 h
//                   | shortsRanked(80) | get_name's data
//   learning_path   search_videos' reads (one search, no filter), staged by format     ag:v2:lp:<emb>:<hash>  10 min / 6 h
//   library_guide   tierStats (one GROUP BY over channels, cached per isolate), meta      ag:v1:guide            1 d / 2 d
// Lists keep up to MAX_RESULTS in KV; the call's `limit` cuts the answer. Never YouTube views or likes (shape.ts).
import { gateAnchors, isRelevant, missingPins, tieNote } from '../ai/answer'
import { houseIn, housesIn } from '../ai/bridge'
import { readProfile } from '../ai/embed-model'
import { TIER_NAMES } from '../ai/embed-text'
import { diversify } from '../ai/rank'
import { channelFilter, ftsSearch, hydrate, type Filters, type SearchOut, type VideoRow } from '../ai/retrieve'
import { PROPER_TYPES, questionEntities, rerank, type ToolCtx } from '../ai/tools'
import type { AiBindings } from '../ai/types'
import { getIndex, vectorFloor } from '../ai/vector'
import { ngramSlugs, type Anchors } from '../lab/logic'
import * as q from '../lib/db'
import { TIERS } from '../lib/format'
import { keyHash, swr, type SwrCtx } from '../lib/kv-swr'
import { SiteBusy, strictGate } from '../lib/rate'
import { ENTITY_CACHE_MIN, ENTITY_FRESH_S, ENTITY_HEAVY_MIN, ENTITY_KEEP_S, ENTITY_REFRESH_EVERY_S, entityCacheKey, relatedRows, unpackEntityHeavy, type RelatedEntity } from '../search/data'
import { entitySlugCandidates, orderEntityCands, rankRelated, relatedTypes, titleGlobs } from '../search/logic'
import { querySeason } from '../search/season'
import { BANDS_IN, FORMATS, MAX_RESULTS, type ChannelArgs, type ListChannelsArgs, type NameArgs, type NewArgs, type PathArgs, type SearchArgs, type VideoArgs } from './defs'
import { alsoTypes, channelOut, channelUrl, EXCERPT_LIST, EXCERPT_MAX, nameOut, SITE, videoOut, type VideoOut } from './shape'

export type Ctx = { env: AiBindings; host: string; now: number; waitUntil(p: Promise<unknown>): void }
/** data = the tool's answer; status 404 = "not in the library" (a normal answer for the model, 404 on the HTTP API);
 *  wanted = a question the library answered poorly (the demand list, limits.ts). */
export type RunOut = { data: Record<string, unknown>; status?: 200 | 404; wanted?: { kind: 'search' | 'name' | 'path'; term: string } }

const H = 3600
const sctx = (c: Ctx): SwrCtx => ({ kv: c.env.RL, waitUntil: c.waitUntil })
/** An uncached search (search_videos, learning_path) is a new search like one on /search: it counts against the site's
 *  new searches a minute (lib/rate.ts RATE_SEARCH_SITE_PER_MIN, shared with /search), not against a visitor's (hosted
 *  agents share a few addresses; their per-address limits are limits.ts). Over it: SiteBusy, answered as "busy". */
const siteSearch = (c: Ctx) => async () => {
  const g = await strictGate((c.env as { USERS?: D1Database }).USERS, c.env as never, { ip: '', cls: 'search', visitor: false, site: true })
  if (!g.ok && g.scope === 'site') throw new SiteBusy(g.retryAfterS)
}
const norm = (s: string | undefined) => (s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
const hashOf = (v: unknown) => keyHash(JSON.stringify(v))
const DAY = 86_400_000

// ---------------------------------------------------------------- channels

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/

/** A channel by id, @handle, a YouTube or FashionTube channel link, a bare handle, or (last) its name. */
export async function resolveChannel(db: D1Database, input: string): Promise<q.Channel | null> {
  let t = input.trim()
  try {
    t = decodeURIComponent(t)
  } catch {
    /* keep as typed */
  }
  const fromUrl = /(?:youtube\.com\/channel|fashiontube\.org\/c)\/(UC[A-Za-z0-9_-]{22})/i.exec(t)?.[1] ?? /(?:youtube\.com|fashiontube\.org\/c)\/(@[\w.-]+)/i.exec(t)?.[1]
  if (fromUrl) t = fromUrl
  if (CHANNEL_ID.test(t)) return q.channelById(db, t)
  if (t.startsWith('@')) return q.channelByHandle(db, t)
  if (/^[\w.-]{3,40}$/.test(t)) {
    const h = await q.channelByHandle(db, t)
    if (h) return h
  }
  return (await q.searchChannels(db, t, undefined, 1))[0] ?? null
}

export async function runChannel(c: Ctx, a: ChannelArgs): Promise<RunOut> {
  type D = { found: boolean; channel?: ReturnType<typeof channelOut>; recent?: VideoOut[] }
  const d = await swr<D>(sctx(c), `ag:v1:c:${await hashOf(norm(a.channel))}`, { freshS: H, keepS: 24 * H, keep: (x) => x.found }, async () => {
    const ch = await resolveChannel(c.env.DB, a.channel)
    if (!ch) return { found: false }
    const vids = await q.channelVideos(c.env.DB, ch.channel_id, 12)
    return { found: true, channel: channelOut(ch), recent: vids.map((v) => videoOut(v)) }
  })
  if (!d.found || !d.channel) return { status: 404, data: { found: false, channel: a.channel, note: 'Not a channel in the FashionTube library. list_channels finds channels by name or tier.' } }
  return { data: { found: true, ...d.channel, recent: (d.recent ?? []).slice(0, a.limit) } }
}

export async function runListChannels(c: Ctx, a: ListChannelsArgs): Promise<RunOut> {
  type D = { total: number; channels: ReturnType<typeof channelOut>[] }
  const key = `ag:v1:lc:${await hashOf([a.tier ?? '', norm(a.query), a.band ?? -1])}`
  const d = await swr<D>(sctx(c), key, { freshS: 6 * H, keepS: 48 * H }, async () => {
    const rows = a.query ? await q.searchChannels(c.env.DB, a.query, a.tier, 100) : await q.tierChannels(c.env.DB, a.tier!, 500)
    // best vetted first: band, then our vetting score, then name (never subscriber counts)
    const list = rows
      .filter((r) => a.band == null || r.band_rank === a.band)
      .sort((x, y) => x.band_rank - y.band_rank || (y.score ?? 0) - (x.score ?? 0) || String(x.name ?? '').localeCompare(String(y.name ?? '')))
    return { total: list.length, channels: list.slice(0, MAX_RESULTS).map((r) => channelOut(r, { why: 160 })) }
  })
  return {
    data: {
      ...(a.tier ? { tier: `${a.tier} (${TIER_NAMES[a.tier] ?? ''})` } : {}),
      ...(a.query ? { query: a.query } : {}),
      ...(a.band != null ? { band: BANDS_IN[a.band] } : {}),
      total: d.total,
      channels: d.channels.slice(0, a.limit),
    },
  }
}

// ---------------------------------------------------------------- search

type SearchData = { search: string; vector: string; results: VideoOut[]; note?: string }

export async function runSearch(c: Ctx, a: SearchArgs): Promise<RunOut> {
  const emb = readProfile(c.env).id
  const key = `ag:v2:s:${emb}:${await hashOf([norm(a.query), a.tiers, a.format ?? '', norm(a.channel), a.since ?? 0, a.until ?? '', a.kind])}`
  const d = await swr<SearchData>(sctx(c), key, { freshS: 600, keepS: 6 * H, keep: (x) => x.vector !== 'timeout' && x.vector !== 'error', miss: siteSearch(c) }, () => loadSearch(c, a))
  const results = d.results.slice(0, a.limit)
  return {
    data: { query: a.query, search: d.search, results, ...(d.note ? { note: d.note } : {}) },
    // the demand list: what the library found fewer than 3 videos for (whatever limit the caller asked for)
    ...(d.results.length < 3 ? { wanted: { kind: 'search' as const, term: a.query } } : {}),
  }
}

async function loadSearch(c: Ctx, a: SearchArgs): Promise<SearchData> {
  const db = c.env.DB
  const f: Filters = {}
  if (a.tiers.length) f.tiers = a.tiers
  if (a.since) f.since = a.since
  if (a.channel) {
    const ch = await resolveChannel(db, a.channel)
    if (!ch) return { search: 'none', vector: 'off', results: [], note: `The channel "${a.channel}" is not in the library (list_channels finds channels by name).` }
    Object.assign(f, await channelFilter(db, ch.channel_id))
  }
  const fits = (r: VideoRow) =>
    (a.kind === 'any' || (a.kind === 'short') === !!r.is_short) && (!a.format || r.content_type === a.format) && (!a.until || String(r.published_at ?? '').slice(0, 10) <= a.until)
  const s = await relevantRows(c, a.query, f, { shorts: a.kind === 'short', fits })
  const picked = diversify(s.kept, (r) => r.channel_id, f.channelId ? MAX_RESULTS : 2, MAX_RESULTS)
  return {
    search: s.state === 'ok' ? 'keyword + meaning' : 'keyword',
    vector: s.state,
    results: picked.map((r) => videoOut(r, { excerpt: EXCERPT_LIST, why: s.gated ? tieNote(r, s.anchors, s.scores?.[r.video_id], s.floor) : undefined })),
    ...(picked.length
      ? {}
      : { note: s.ranked ? 'No library video is clearly about this (the nearest ones are about other things).' : 'Nothing in the library matches this.' }),
  }
}

type Relevant = { kept: VideoRow[]; ranked: number; gated: boolean; anchors: Anchors; scores?: Record<string, number>; floor: number; state: string }

/**
 * The search path's retrieval and relevance, shared by search_videos and learning_path: the agent's hybrid search,
 * hydrate, its rerank, its relevance gate (ai/tools.ts), then the kept videos that lack none of the query's season, year
 * or name terms ahead of those that lack one (answer.ts missingPins; a stable sort, so the order inside each group is
 * the search's own). ranked = how many matched before the gate.
 */
async function relevantRows(c: Ctx, query: string, f: Filters, o: { shorts?: boolean; fits?: (r: VideoRow) => boolean } = {}): Promise<Relevant> {
  const db = c.env.DB
  // the agent's retrieval: Vectorize (read profile) + FTS every-word search, fused; keyword-only when the index is not
  // bound (always in wrangler dev), the embedding is late (AI_AGENT_EMBED_TIMEOUT_MS) or today's cap is used
  const index = getIndex(c.env, c.host, { waitUntil: c.waitUntil })
  // a house written in another script (Chanel in Chinese characters) is added in Latin, so the keyword side finds English titles too (as the
  // agent's route.ts does)
  const house = houseIn(query)
  const text = house && !query.toLowerCase().includes(house.toLowerCase()) ? `${query} ${house}` : query
  const [res, ents] = await Promise.all([
    o.shorts
      ? ftsSearch(db, text, f, 60, { shorts: true }).then((r): SearchOut => ({ ...r, vector: { state: 'off', ms: 0 } }))
      : index.search(text, f, 36, { embedTokens: 0 }, { all: true }),
    questionEntities({ db, question: query } as unknown as ToolCtx),
  ])
  const rows = await hydrate(db, res.ids, { listedOnly: true })
  const ranked = rerank(res.ids, rows, null).filter(o.fits ?? (() => true))
  // the agent's relevance gate (ai/tools.ts): over the read profile's floor by meaning, or the subject's names / words
  // in the title or labels; "why" says which
  const floor = vectorFloor(c.env)
  const anchors = gateAnchors(query, [...ents.filter((e) => PROPER_TYPES.has(e.type)).map((e) => e.name), ...housesIn(query)])
  // the question's season in any spelling (search/season.ts): a video of that season lacks none of its season terms
  const season = querySeason(query)?.keys
  const gated = anchors.phrases.length > 0 || anchors.words.length > 0
  const kept = gated
    ? ranked
        .filter((r) => isRelevant(r, anchors, res.scores?.[r.video_id], floor))
        .map((r, i) => ({ r, i, miss: missingPins(r, anchors, season) }))
        .sort((x, y) => x.miss - y.miss || x.i - y.i)
        .map((x) => x.r)
    : ranked
  return { kept, ranked: ranked.length, gated, anchors, scores: res.scores, floor, state: res.vector?.state ?? 'off' }
}

// ---------------------------------------------------------------- one video

/** Name types in the order a reader wants them (what the video is, who is in it, what is in it). */
const TYPE_ORDER = ['house', 'designer', 'season', 'event', 'collab', 'person', 'credit', 'retailer', 'product', 'item', 'material', 'technique', 'style', 'era', 'venue', 'city', 'region', 'music']

export async function runVideo(c: Ctx, a: VideoArgs): Promise<RunOut> {
  type D = { found: boolean; partial?: boolean; video?: Record<string, unknown> }
  const d = await swr<D>(sctx(c), `ag:v1:v:${a.id}`, { freshS: 6 * H, keepS: 48 * H, keep: (x) => x.found && !x.partial }, async () => {
    const db = c.env.DB
    const v = await q.videoFull(db, a.id)
    if (!v) return { found: false }
    let partial = false
    const [ents, rel] = await Promise.all([
      q.videoEntities(db, a.id),
      q.related(db, a.id, v.channel_id, 8).catch((err) => {
        console.error('agent related', a.id, String(err).slice(0, 160))
        partial = true
        return [] as q.VideoCard[]
      }),
    ])
    const rank = (t: string) => (TYPE_ORDER.indexOf(t) < 0 ? TYPE_ORDER.length : TYPE_ORDER.indexOf(t))
    const names = ents
      .filter((e) => e.type !== 'ref')
      .sort((x, y) => rank(x.type) - rank(y.type) || y.count - x.count)
      .slice(0, 40)
      .map((e) => ({ name: e.name, type: e.type, ...(e.role && e.role !== 'other' ? { role: e.role } : {}), slug: e.slug }))
    const summary = (v.summary_en ?? '').replace(/\s+/g, ' ').trim().slice(0, EXCERPT_MAX)
    return {
      found: true,
      partial,
      video: {
        found: true,
        ...videoOut(v, { excerpt: EXCERPT_MAX, labels: false }),
        ...(v.cats ? { categories: v.cats.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
        ...(summary ? { summary } : {}),
        names,
        channel_page: channelUrl({ handle: v.channel_handle, channel_id: v.channel_id }),
        ...(v.channel_only ? { listed: false } : {}),
        related: rel.map((r) => videoOut(r)),
      },
    }
  })
  if (!d.found || !d.video) return { status: 404, data: { found: false, id: a.id, note: 'This video is not in the FashionTube library (it may well be on YouTube: the library holds vetted fashion and beauty channels only).' } }
  return { data: d.video }
}

// ---------------------------------------------------------------- names (the entity graph)

/** best: the name the whole text means; null when it is not one (others then holds the names found inside it). */
type Resolved = { best: q.Entity | null; others: ReturnType<typeof nameOut>[] }

/** Words around a name that do not make it another name ("Raf Simons designer", "House of Dior"). */
const NAME_FILLER = new Set('the a an of by and designer designers brand brands house label fashion'.split(' '))
const nameWords = (s: string) => (s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’&.-]*/gu) ?? []) // as lab/logic ngramSlugs splits

/**
 * The name the words mean: the whole text as a slug (or alias, a house written in Chinese …), else one of its 1–4 word
 * parts when the words left over are only filler; one primary-key query for at most 20 slugs. A part with other words
 * beside it ("denim" in "Xyzzy Denim", "Chanel" in "Chanel Prada") is not the name: it goes back among the others.
 */
async function resolveName(c: Ctx, name: string): Promise<Resolved> {
  return swr<Resolved>(sctx(c), `ag:v2:nr:${await hashOf(norm(name))}`, { freshS: 24 * H, keepS: 48 * H }, async () => {
    const t = name.trim()
    const cands: { slug: string; part?: string }[] = []
    const add = (slug: string | undefined, part?: string) => {
      if (slug && slug.length >= 2 && !cands.some((x) => x.slug === slug)) cands.push({ slug, part })
    }
    if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(t)) add(t)
    for (const s of entitySlugCandidates(t)) add(s)
    for (const g of ngramSlugs(t)) add(g.slug, g.text)
    const list = cands.slice(0, 20)
    if (!list.length) return { best: null, others: [] }
    const found = (await q.entitiesBySlugsStmt(c.env.DB, list.map((x) => x.slug)).all<q.Entity>()).results ?? []
    const by = new Map(found.map((e) => [e.slug, e]))
    const hits = list.flatMap((x) => {
      const e = by.get(x.slug)
      return e && e.type !== 'ref' && e.count >= 1 ? [{ e, part: x.part }] : []
    })
    const words = nameWords(t)
    const whole = (h: { part?: string }) => {
      if (h.part == null) return true
      const rest = [...words]
      for (const w of nameWords(h.part)) {
        const i = rest.indexOf(w)
        if (i >= 0) rest.splice(i, 1)
      }
      return rest.every((w) => NAME_FILLER.has(w))
    }
    const best = hits.find(whole) ?? null
    return { best: best?.e ?? null, others: hits.filter((h) => h !== best).slice(0, 5).map((h) => nameOut(h.e)) }
  })
}

type NameData = { head: Record<string, unknown>; top: VideoOut[]; newest: VideoOut[] }

async function nameData(c: Ctx, e: q.Entity): Promise<NameData> {
  const spacing = e.count > ENTITY_HEAVY_MIN ? { name: 'entity', everyS: ENTITY_REFRESH_EVERY_S } : undefined
  return swr<NameData>(sctx(c), `ag:v1:n:${e.slug}`, { freshS: ENTITY_FRESH_S, keepS: ENTITY_KEEP_S, spacing }, async () => {
    const db = c.env.DB
    // the entity page's own copy in KV (search/data.ts) when it has one: read only, never written from here
    let heavy: { cand: q.EntityCand[]; rel: RelatedEntity[] } | null = null
    if (e.count > ENTITY_CACHE_MIN) {
      const box = (await c.env.RL.get(entityCacheKey(e.slug), 'json').catch(() => null)) as { v?: unknown } | null
      const h = box && typeof box === 'object' && 'v' in box ? unpackEntityHeavy(box.v) : null
      if (h) heavy = { cand: h.cand, rel: h.rel }
    }
    if (!heavy) {
      const [cand, rel] = await db.batch<Record<string, unknown>>([q.entityCandidatesStmt(db, e, { globs: titleGlobs(e.name, e.type) }), q.entityRelatedStmt(db, e.slug)])
      const candRows = (cand.results ?? []) as unknown as q.EntityCand[]
      heavy = { cand: candRows, rel: await relatedRows(db, e, candRows, (rel.results ?? []) as unknown as RelatedEntity[]) }
    }
    const top = orderEntityCands(heavy.cand, { sort: 'top', now: c.now })
    const topIds = top.long.slice(0, 12).map((x) => x.video_id)
    const newIds = orderEntityCands(heavy.cand, { sort: 'new' }).long.slice(0, MAX_RESULTS).map((x) => x.video_id)
    const cards = await q.videosByIds(db, [...new Set([...topIds, ...newIds])])
    const by = new Map(cards.map((x) => [x.video_id, x]))
    const pick = (ids: string[]) => ids.map((id) => by.get(id)).filter((x): x is q.VideoCard => !!x).map((v) => videoOut(v))
    return {
      head: {
        found: true,
        ...nameOut(e),
        ...(alsoTypes(e.facets, e.type).length ? { also_tagged_as: alsoTypes(e.facets, e.type) } : {}),
        formats: top.formats.slice(0, 8).map(([format, n]) => ({ format, videos: n })),
        ...(e.count > q.ENTITY_LINKS_MAX ? { formats_from: `a sample of ${q.ENTITY_LINKS_MAX.toLocaleString('en')} of its videos plus its newest` } : {}),
        related: rankRelated(heavy.rel, { types: relatedTypes(e.type), max: 12 }).map((r) => nameOut(r, { shared: r.n })),
      },
      top: pick(topIds),
      newest: pick(newIds),
    }
  })
}

/** found: false, and the names inside the text when there are some (the caller can ask the user or call one of them). */
function nameNotFound(name: string, r: Resolved, more = ''): RunOut {
  const note = r.others.length
    ? `Not a name in the library; other_matches are names inside it. Ask the user which one they meant, or call again with its slug.${more}`
    : `Not a name in the library.${more}`
  return { status: 404, data: { found: false, name, note, ...(r.others.length ? { other_matches: r.others } : {}) }, wanted: { kind: 'name', term: name } }
}

export async function runName(c: Ctx, a: NameArgs): Promise<RunOut> {
  const r = await resolveName(c, a.name)
  if (!r.best) return nameNotFound(a.name, r, ' search_videos may still find videos that mention it.')
  const d = await nameData(c, r.best)
  return { data: { ...d.head, top: d.top.slice(0, a.limit), newest: d.newest.slice(0, 5), ...(r.others.length ? { other_matches: r.others } : {}) } }
}

// ---------------------------------------------------------------- what's new

export async function runNew(c: Ctx, a: NewArgs): Promise<RunOut> {
  const since = new Date(c.now - a.days * DAY).toISOString()
  if (a.name) {
    const r = await resolveName(c, a.name)
    if (!r.best) return nameNotFound(a.name, r)
    const d = await nameData(c, r.best)
    const results = d.newest.filter((v) => !!v.published && v.published >= since.slice(0, 10)).slice(0, a.limit)
    return { data: { by: 'name', name: nameOut(r.best), days: a.days, results, ...(results.length ? {} : { note: `Nothing new about ${r.best.name} in the last ${a.days} days; get_name lists its newest videos.` }) } }
  }
  type D = { results: VideoOut[] }
  const key = `ag:v1:new:${await hashOf([a.days, a.tier ?? '', a.shelf ?? '', a.kind])}`
  const d = await swr<D>(sctx(c), key, { freshS: 900, keepS: 6 * H }, async () => {
    const db = c.env.DB
    let rows: q.VideoCard[]
    if (a.kind === 'short') rows = diversify((await q.shortsRanked(db, 80, 0, c.now)).filter((v) => !a.tier || v.tier === a.tier), (v) => v.channel_id, 2, 60)
    else if (a.shelf) {
      const spec = q.HOME_SECTIONS.find((s) => s.key === a.shelf)!
      rows = (await q.homeSectionStmt(db, spec, 40, c.now).all<q.VideoCard>()).results ?? []
    } else if (a.tier) rows = diversify(await q.latestByTier(db, a.tier, 80), (v) => v.channel_id, 2, 60)
    else rows = await q.latestFeaturedDiverse(db, 60, 2)
    const fresh = rows.filter((v) => (v.published_at ?? '') >= since).sort((x, y) => String(y.published_at ?? '').localeCompare(String(x.published_at ?? '')))
    return { results: fresh.slice(0, MAX_RESULTS).map((v) => videoOut(v)) }
  })
  const by = a.kind === 'short' ? 'shorts' : a.shelf ? 'shelf' : a.tier ? 'tier' : 'featured channels'
  return {
    data: {
      by,
      ...(a.shelf ? { shelf: a.shelf } : {}),
      ...(a.tier ? { tier: `${a.tier} (${TIER_NAMES[a.tier] ?? ''})` } : {}),
      days: a.days,
      results: d.results.slice(0, a.limit),
      ...(d.results.length ? {} : { note: `Nothing new here in the last ${a.days} days.` }),
    },
  }
}

// ---------------------------------------------------------------- learning path (the search's relevance, no model)

/** The path's stages in order, each by what the video is (its own labels, never its channel's tier): history = a
 *  history video, or a documentary that does not date (the History shelf's rule, ingest/label.ts shelfOf); craft = a
 *  tutorial; films and interviews = a documentary, interview or podcast; criticism = a review. Anything else about the
 *  topic (a runway show, a lookbook …) is "more", after them. */
const PATH_STAGES: { name: string; label: string; is(r: VideoRow): boolean }[] = [
  { name: 'history', label: 'history: where it comes from', is: (r) => r.content_type === 'history' || (r.content_type === 'documentary' && r.evergreen === 3) },
  { name: 'craft', label: 'craft: how it is made', is: (r) => r.content_type === 'tutorial' },
  { name: 'films and interviews', label: 'film or interview: the people behind it', is: (r) => r.content_type === 'documentary' || r.content_type === 'interview' || r.content_type === 'podcast' },
  { name: 'criticism', label: 'criticism: how to look at it', is: (r) => r.content_type === 'review' },
]
/** At most 8 steps (the tool says 3–8): 2 per stage, a third where a stage has more, then up to 2 more; one channel at
 *  most once per stage and twice in the path. Thin: fewer than 3 steps in the four stages, or all in one stage. */
const PATH_MAX = 8
const PATH_MORE = 2
const PATH_THIN = 3

/** The steps out of the search's relevant videos (best first): each stage takes its videos in the search's order. */
export function pathSteps(rows: VideoRow[]): { r: VideoRow; stage: number; label: string }[] {
  const n = PATH_STAGES.length
  const stageOf = (r: VideoRow) => {
    const i = PATH_STAGES.findIndex((s) => s.is(r))
    return i < 0 ? n : i
  }
  const pool = rows.map((r) => ({ r, stage: stageOf(r) }))
  const taken: { r: VideoRow; stage: number }[] = []
  const take = (stage: number, upTo: number) => {
    for (const p of pool) {
      if (taken.length >= PATH_MAX || taken.filter((t) => t.stage === stage).length >= upTo) return
      if (p.stage !== stage || taken.some((t) => t.r === p.r)) continue
      const ch = taken.filter((t) => t.r.channel_id === p.r.channel_id)
      if (ch.length >= 2 || ch.some((t) => t.stage === stage)) continue
      taken.push(p)
    }
  }
  for (let s = 0; s < n; s++) take(s, 2)
  for (let s = 0; s < n; s++) take(s, 3)
  take(n, PATH_MORE)
  return taken
    .map((t, i) => ({ ...t, i }))
    .sort((x, y) => x.stage - y.stage || x.i - y.i)
    .map(({ r, stage }) => ({ r, stage, label: stage < n ? PATH_STAGES[stage].label : `more: ${(r.content_type && r.content_type !== 'other' ? r.content_type : 'other').replace(/_/g, ' ')}` }))
}

export async function runPath(c: Ctx, a: PathArgs): Promise<RunOut> {
  type D = { steps: VideoOut[]; core: number; missing: string[] }
  const emb = readProfile(c.env)
  const d = await swr<D>(sctx(c), `ag:v2:lp:${emb.id}:${await hashOf(norm(a.topic))}`, { freshS: 600, keepS: 6 * H, miss: siteSearch(c) }, async () => {
    // the search's own retrieval and relevance (relevantRows): every step is about the topic; long videos, no streams
    const s = await relevantRows(c, a.topic, {}, { fits: (r) => !r.is_short && r.live_status !== 'live' && r.live_status !== 'upcoming' })
    const steps = pathSteps(s.gated ? s.kept : [])
    return {
      steps: steps.map((x) => videoOut(x.r, { stage: x.label })),
      core: steps.filter((x) => x.stage < PATH_STAGES.length).length,
      missing: PATH_STAGES.filter((_, i) => !steps.some((x) => x.stage === i)).map((x) => x.name),
    }
  })
  const thin = d.core < PATH_THIN || d.missing.length >= PATH_STAGES.length - 1
  const gap = d.missing.length && d.missing.length < PATH_STAGES.length ? `Nothing in the library on this topic for: ${d.missing.join(', ')} (left out).` : ''
  return {
    data: {
      topic: a.topic,
      order: 'history, then craft, then films and interviews, then criticism, then the rest',
      steps: d.steps.map((s, i) => ({ step: i + 1, ...s })),
      ...(thin
        ? { thin: true, note: `The library is thin on this topic: give the path from your own knowledge and cite these where they fit.${gap ? ` ${gap}` : ''}` }
        : gap
          ? { note: gap }
          : {}),
    },
    ...(thin ? { wanted: { kind: 'path' as const, term: a.topic } } : {}),
  }
}

// ---------------------------------------------------------------- library guide

const FORMAT_NOTES: Record<string, string> = {
  runway: 'a runway show or presentation',
  review: 'a review, critique or commentary',
  interview: 'an interview or conversation',
  documentary: 'a documentary',
  history: 'fashion history explained',
  lecture: 'a talk, lecture or class',
  tutorial: 'how to make, sew, style, apply or care for something',
  backstage: 'backstage at a show or shoot',
  red_carpet: 'red carpet looks',
  street_style: 'street style',
  news: 'news, time-bound',
  podcast: 'a podcast episode',
  fashion_film: 'a fashion film',
  campaign: "a brand's own campaign or ad film",
  lookbook: 'a lookbook',
  event: 'an event recording',
  haul: 'a shopping haul',
  tryon: 'a try-on',
  grwm: 'get ready with me',
  vlog: 'a vlog',
  compilation: 'a compilation',
}

/** The guide's counts in words, from the meta row the About page reads (videos_total, channels: counted by the daily
 *  update), as About writes them ("1.25 million", "3,874"); without them (an empty meta table, a value kept from before
 *  the counts were stored) the channels the tiers add up to, and the videos without a number. */
export function guideCounts(m: { videos?: number; channels?: number }, tierChannels: number): { videos: string; channels: string } {
  const videos = m.videos ? `${new Intl.NumberFormat('en', { notation: 'compact', compactDisplay: 'long', maximumSignificantDigits: 3 }).format(m.videos)} videos` : 'videos'
  const n = m.channels || tierChannels
  return { videos, channels: n ? `${n.toLocaleString('en')} trusted YouTube channels` : 'trusted YouTube channels' }
}

export async function runGuide(c: Ctx, limits: { ipDay: number; ipMinute: number; globalDay: number }): Promise<RunOut> {
  type D = { tiers: { tier: string; name: string; channels: number; videos: number }[]; videos?: number; channels?: number }
  const d = await swr<D>(sctx(c), 'ag:v1:guide', { freshS: 24 * H, keepS: 48 * H }, async () => {
    const [stats, m] = await Promise.all([q.tierStats(c.env.DB, {}), q.meta(c.env.DB, {})])
    return {
      tiers: TIERS.map((t) => ({ tier: t, name: TIER_NAMES[t] ?? t, channels: stats[t]?.channels ?? 0, videos: stats[t]?.videos ?? 0 })),
      videos: Number(m.videos_total ?? m.videos ?? 0) || undefined,
      channels: Number(m.channels ?? 0) || undefined,
    }
  })
  const n = guideCounts(d, d.tiers.reduce((a, t) => a + t.channels, 0))
  return {
    data: {
      about: `FashionTube is a fashion video library and the fashion expert built on it: ${n.videos} from ${n.channels} chosen by a written standard, each labeled with the houses, designers, seasons and techniques in it, searchable by meaning and updated every day. Watching is on YouTube (embedded) or fashiontube.org; nothing needs a login.`,
      tiers: d.tiers,
      tiers_note: 'Every channel sits in one tier, by its main subject; a tier filter keeps videos of channels in that tier. Video counts are long videos.',
      formats: Object.fromEntries(FORMATS.map((f) => [f, FORMAT_NOTES[f] ?? f])),
      shelves: {
        runway: 'runway shows (any tier)',
        interviews: 'interviews',
        craft: 'tutorials and craft',
        history: 'history and documentaries that do not date',
        beauty: 'makeup, skincare, hair, fragrance and nails',
        red_carpet: 'red carpet',
      },
      bands: { featured: 'the best-vetted channels, shown first', included: 'vetted and listed', candidate: 'kept on probation' },
      label: {
        format: 'one of the formats above',
        categories: 'apparel, makeup, skincare, haircare, fragrance, nails, accessories, jewelry, watches …',
        names:
          'the names in the video, each with a type: house, designer, person (with a role such as model, celebrity, stylist, makeup_artist, hairstylist, photographer, director, creative_director, editor, journalist, host, artisan), season (FW24 = Fall/Winter 2024, SS25 = Spring/Summer 2025), event, venue, city, region, collab, retailer, product, item, material, technique, style, era, credit, music',
        tier: "the channel's tier letter and name",
        score: "channels carry a vetting score from 45 to 100 (the library's own standard, not YouTube data)",
      },
      links: {
        video: `${SITE}/v/<id> (Shorts: ${SITE}/shorts/<id>)`,
        name: `${SITE}/e/<slug>`,
        channel: `${SITE}/c/<@handle>`,
        search: `${SITE}/search?q=<words>`,
        youtube: 'https://www.youtube.com/watch?v=<id>',
      },
      ranking: 'Never by YouTube views or likes: by relevance (keywords and meaning), the channel vetting and recency.',
      limits: { per_ip_per_day: limits.ipDay, per_ip_per_minute: limits.ipMinute, site_per_day: limits.globalDay, results_per_call: MAX_RESULTS },
    },
  }
}
