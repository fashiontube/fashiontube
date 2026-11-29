// The agent's tools. Each takes loose model-written args (normalized here), reads D1 / the vector
// index, records every video it shows in ctx.seen (the only ids the answer may cite), and returns compact
// text for the model plus the ids in display order.
// Relevance gate (Ask v5, answer.ts): search_videos, explain_term and learning_path show the model (and the viewer)
// only videos that are about the question: a vector score over the /search floor, or the subject's names / words in
// the title or tags. What a search found and how much of it passed (library strength) goes back in ToolOut.
//   search_videos {query, tier?, channel?, since?, k}  hybrid (Vectorize + FTS, RRF) or FTS; filters; quality priors
//   get_channel   {handle}                             channel card + latest uploads
//   list_tier     {tier, k}                            leading channels + newest videos (featured first)
//   explain_term  {term}                               entity facts + 3 supporting videos; the model explains
//   recommend     {k}                                  similar to recent views (vectors) + favored channels/topics
//   learning_path {topic}                              5–10 videos ordered B history → C craft → S films → A criticism
//   whats_hot     {days, k}                            topics the most vetted channels covered lately (coverage, never views)
//   web_search    {query, url?}                        live web answer (DeepSeek, web.ts) or a pasted link read; only
//                                                      when ctx.web exists (key set, under the daily cap); once per question
import { isChinese, type Lang } from '../i18n'
import * as q from '../lib/db'
import { duration, etDay, TIERS } from '../lib/format'
import { ALIASES, ngramSlugs, parseQuestion, slugify as labSlug, type Anchors, type EntityHit } from '../lab/logic.ts'
import { gateAnchors, isRelevant, shortsGate, tieNote, type Block, type Play } from './answer.ts'
import { searchOrder } from '../search/data'
import { composeWindow } from '../search/logic'
import { cardSeasons, foldSame, querySeason, seasonFit } from '../search/season'
import { namesOf } from './subjects'
import { cleanDescription, sinceNum, TIER_NAMES } from './embed-text'
import { diversify, interleave, pathStage, PATH_TIERS } from './rank'
import { channelFilter, ftsSearch, hydrate, type Filters, type SearchOut, type VideoRow } from './retrieve'
import { queryShorts, shortsQueryOn } from './shorts-index'
import { oneLine } from './text'
import type { AiBindings } from './types'
import { normQuery } from './qvec'
import { VectorizeIndex, type Usage, type VectorIndex } from './vector'
import { cleanUrl, type WebAnswer, type WebHook } from './web'
import { bridgeTerms, housesIn, type BridgeTerm } from './bridge.ts'
import { lookupTerms, type BridgeHit } from './bridge-db'

export type Profile = { channels: { id: string; w: number }[]; entities: { slug: string; w: number }[]; recent: string[] }
/** A video card as the client gets it (agent.ts AgentVideo). */
type AgentVideoLike = { video_id: string; title: string | null; channel: string | null; thumbnail: string; is_short?: number }

/** Live progress for a streamed answer (router.ts sends each as an event). All optional. */
export type AgentHooks = {
  /** the route and the planned form (answer | watch | path | brief), right after routing: the client lays out by it */
  plan?(p: { form: string; route: string; qlang: string }): void
  /** the answer's structured blocks so far (pending = more may follow), as each one closes in the model's reply */
  blocks?(b: Block[], pending: boolean): void
  /** Shorts about the question (fetched while the model writes) */
  shorts?(v: AgentVideoLike[]): void
  /** library entities the question or answer names */
  entities?(e: { slug: string; name: string; type: string; count: number }[]): void
  /** "Play all" */
  play?(p: Play): void
  /** the text shown so far is void (a broken reply is being retried) */
  reset?(): void
  /** a lookup or a model call started / finished (n = videos or sources found) */
  step?(e: { id: number; tool: string; state: 'start' | 'done'; args?: Record<string, unknown>; n?: number; queries?: string[]; error?: boolean; pre?: boolean }): void
  /** library candidates that passed the relevance gate, as soon as a search returns (before the answer picks among them) */
  videos?(ids: string[]): void
  /** the web answer, as soon as it returns (its sources become cards) */
  web?(w: WebAnswer): void
  /** web -> library bridge: hits (videos for names in the web answer) and misses so far */
  library?(b: { hits: BridgeHit[]; misses: string[] }): void
  /** the answer as the model writes it */
  delta?(field: 'headline' | 'body', text: string): void
}
/** The bridge's state for one request: terms already looked up, what was found. */
export type BridgeState = { looked: Set<string>; hits: BridgeHit[]; misses: string[] }

export type ToolCtx = {
  db: D1Database
  index: VectorIndex
  lang: Lang
  profile: Profile | null
  /** every video shown to the model this turn (and in the history): the allowed citations */
  seen: Map<string, VideoRow>
  usage: Usage
  now: number
  /** live web answers for this request; absent = web search off (no key, or today's cap used up) */
  web?: WebHook | null
  /** the viewer's latest question (the bridge borrows its house name; the relevance gate reads its subject) */
  question?: string
  hooks?: AgentHooks
  bridge?: BridgeState
  /** vector hits under this cosine similarity are noise (the read profile's floor, embed-model.ts vectorFloor) */
  floor?: number
  /** a vector score this much over the floor reads as clearly about the question (the read profile's margin) */
  margin?: number
  /** the library entities the question names (questionEntities, looked up once per request) */
  qents?: Promise<EntityHit[]>
  /** the vector side of a search may wait for this too (the web call running beside it) */
  vectorUntil?: Promise<unknown>
  /** Shorts index access (shorts-index.ts) */
  env?: AiBindings
}
/** relevant: the shown ids that passed the gate (all of them for tools that pick by topic themselves); strength: how
 *  many did (search tools only); vector: the vector side's state for the debug view. */
export type ToolOut = { text: string; ids: string[]; web?: WebAnswer; relevant?: string[]; strength?: number; vector?: SearchOut['vector']; seasonWide?: boolean }
type Args = Record<string, unknown>
type Tool = { normalize(a: Args): Args; run(a: Args, ctx: ToolCtx): Promise<ToolOut> }

const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/

// ---------------------------------------------------------------- arg helpers

const str = (v: unknown, max: number) => (typeof v === 'string' || typeof v === 'number' ? oneLine(String(v)).slice(0, max) : '')
const int = (v: unknown, def: number, min: number, max: number) => {
  const n = typeof v === 'number' ? v : Number.parseInt(String(v ?? ''), 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def
}
/** "P", "p", "tier P", ["B","C"], "B,C" -> ["P"] / ["B","C"]; unknown letters dropped. */
function tiersOf(v: unknown): string[] {
  const raw = Array.isArray(v) ? v.join(',') : str(v, 40)
  const out = raw
    .toUpperCase()
    .replace(/TIER/g, ' ')
    .split(/[\s,;/|+]+/)
    .map((t) => t.trim())
    .filter((t) => t.length === 1 && TIERS.includes(t))
  return [...new Set(out)].slice(0, 6)
}
const clean = (o: Args) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v != null && !(Array.isArray(v) && !v.length)))

// ---------------------------------------------------------------- formatting for the model

const shortDate = (iso: string | null) => (iso ? iso.slice(0, 10) : '')

/** v1: the label summary. v2 (no summaries): the tagged names, then the cleaned description opening. */
function blurb(v: VideoRow, lang: Lang): string {
  // stored summaries are en or Simplified zh only: a zh-Hant reader's agent gets the Chinese one (it answers in Traditional)
  const s = (isChinese(lang) ? (v.summary_zh ?? v.summary_en) : (v.summary_en ?? v.summary_zh)) ?? null
  if (s) return oneLine(s).slice(0, 240)
  const facts = v.facts ? `Tags: ${oneLine(v.facts).slice(0, 160)}` : ''
  const desc = cleanDescription(v.description, facts ? 120 : 160)
  return [facts, desc].filter(Boolean).join(' · ')
}

/** "[v:ID] Title — Channel (@h) · P Runway · 2026-10-30 · 12:34" + an indented summary line. */
export function videoLine(v: VideoRow, lang: Lang, tag?: string): string {
  const live = v.live_status === 'live' ? 'LIVE now' : v.live_status === 'upcoming' ? `upcoming stream ${shortDate(v.scheduled_start) || ''}`.trim() : ''
  const meta = [v.tier ? `${v.tier} ${TIER_NAMES[v.tier] ?? ''}`.trim() : '', live || shortDate(v.published_at), live ? '' : duration(v.duration_sec), v.content_type && v.content_type !== 'other' ? v.content_type.replace(/_/g, ' ') : '']
    .filter(Boolean)
    .join(' · ')
  const kind = v.is_short ? ' · Short (vertical, under 3 min)' : ''
  const head = `[v:${v.video_id}] ${oneLine(v.title ?? '(untitled)').slice(0, 140)} — ${oneLine(v.channel_name ?? '')}${v.channel_handle ? ` (${v.channel_handle})` : ''}${meta ? ` · ${meta}` : ''}${kind}${tag ? ` · ${tag}` : ''}`
  const b = blurb(v, lang)
  return b ? `${head}\n   ${b}` : head
}

function show(ctx: ToolCtx, rows: VideoRow[], tags?: Map<string, string>): string {
  for (const r of rows) ctx.seen.set(r.video_id, r)
  return rows.map((r) => videoLine(r, ctx.lang, tags?.get(r.video_id))).join('\n')
}

const ordered = (ids: string[], rows: Map<string, VideoRow>) => ids.map((id) => rows.get(id)).filter((r): r is VideoRow => !!r)

/**
 * Relevance order + small priors: featured band, evergreen/quality/relevance labels, channels the viewer likes.
 * RRF-scale numbers (rank 1 ≈ 0.016), so a prior moves a video a few places, never from the bottom to the top.
 */
export function rerank(ids: string[], rows: Map<string, VideoRow>, profile: Profile | null): VideoRow[] {
  const liked = new Map((profile?.channels ?? []).map((c) => [c.id, c.w]))
  const maxW = Math.max(1, ...liked.values())
  return ordered(ids, rows)
    .map((r, i) => {
      let s = 1 / (61 + i)
      if (r.band_rank === 0) s += 0.003
      if (r.evergreen != null) s += 0.001 * r.evergreen
      if (r.quality != null) s += 0.0007 * r.quality
      if (r.fashion_relevance === 3) s += 0.001 // v2 rel 3: fashion is the whole subject
      if (r.is_short) s -= 0.004 // Shorts (keyword matches) rank behind comparable long videos, as on the search page
      const w = liked.get(r.channel_id)
      if (w) s += 0.004 * Math.min(1, w / maxW)
      return { r, s }
    })
    .sort((a, b) => b.s - a.s)
    .map((x) => x.r)
}

async function resolveChannel(db: D1Database, s: string): Promise<q.Channel | null> {
  const t = s.trim()
  if (!t) return null
  if (CHANNEL_ID_RE.test(t)) return q.channelById(db, t)
  if (t.startsWith('@')) return q.channelByHandle(db, t)
  if (/^[\w.-]{3,40}$/.test(t)) {
    const h = await q.channelByHandle(db, t)
    if (h) return h
  }
  return (await q.searchChannels(db, t, undefined, 1))[0] ?? null
}

function filtersOf(a: Args, now: number): Filters {
  const f: Filters = {}
  const tiers = tiersOf(a.tier ?? a.tiers)
  if (tiers.length) f.tiers = tiers
  const since = sinceNum(a.since, now)
  if (since) f.since = since
  return f
}

// ---------------------------------------------------------------- tools

const search_videos: Tool = {
  normalize: (a) =>
    clean({
      query: str(a.query ?? a.q ?? a.topic ?? a.text, 200),
      tier: tiersOf(a.tier ?? a.tiers).join(','),
      channel: str(a.channel ?? a.handle, 100),
      since: str(a.since ?? a.after, 20),
      k: int(a.k ?? a.limit ?? a.n, 8, 1, 12),
      // set only by the agent for the searches it runs before the first model call (not in the prompt): "all" = the
      // viewer's own words, "subject" = one subject of the question (subjects.ts planSubjects)
      match: a.match === 'all' || a.match === 'subject' ? a.match : '',
    }),
  async run(a, ctx) {
    const query = String(a.query ?? '')
    const k = Number(a.k ?? 8)
    const f = filtersOf(a, ctx.now)
    const notes: string[] = []
    if (a.channel) {
      const ch = await resolveChannel(ctx.db, String(a.channel))
      if (ch) Object.assign(f, await channelFilter(ctx.db, ch.channel_id))
      else notes.push(`channel "${a.channel}" is not in the library, so all channels were searched`)
    }
    if (!query && !f.tiers && !f.channelId && !f.since) return { text: 'ERROR: give a query or at least one filter (tier, channel, since).', ids: [] }
    const pre = a.match === 'all' || a.match === 'subject' // the agent's own searches, before the first model call
    // the search page's order for this query (search/data.ts searchOrder: the entity it names, that name in the title, its
    // season in any spelling): its one primary-key lookup starts now, beside the search
    const order = query ? searchOrder(ctx.db, query) : null
    // every keyword search is all-words (retrieve.ts ftsAll: 4 words, then 2, then the Latin names): an OR of a model's
    // keywords ranked 100k+ rows (11-15: an explain_term OR search took 22 s on the local copy; D1 runs one query at a time)
    const [res, ents] = await Promise.all([
      ctx.index.search(query, f, Math.min(k * OVERFETCH, 36), ctx.usage, { ...(query ? { all: true } : {}), ...(pre && ctx.vectorUntil ? { until: ctx.vectorUntil } : {}) }), // channel-only rows drop in hydrate
      query ? questionEntities(ctx) : Promise.resolve([] as EntityHit[]),
    ])
    if (res.note === 'filters_only') notes.push('no keyword matches; these are the newest videos under the filters')
    const rows = await hydrate(ctx.db, res.ids, { listedOnly: true })
    // a query: the search page's order of the hybrid list (collapsed duplicates, priors, ≤ 2 per channel in the first
    // 12); filters alone: newest-first priors (rerank)
    const base = order ? composeWindow(await order.arrange(ordered(res.ids, rows))) : rerank(res.ids, rows, ctx.profile)
    const ranked = diversify(base, (r) => r.channel_id, f.channelId ? k : 2, k * 2)
    // the relevance gate: this search's subject (its query, its season in any spelling) and the library names written in
    // it; a browse by filters alone (no query) has nothing to gate on
    const season = query ? querySeason(query)?.keys : undefined
    const g = gate(ctx, query, ents, ranked, res, { inQuery: true, season })
    const picked = g.on ? g.kept.slice(0, k) : ranked.slice(0, k)
    const kind = ctx.index.kind === 'vectorize' && res.vector?.state === 'ok' ? 'semantic + keyword' : 'keyword'
    // each result says which search it is, so the answer can tell "the library has none" (this search found 0) from
    // "not searched" (11-28: one search for two houses showed one of them, and the answer said the other was missing)
    // a season with no name ("FW24 runway"): the season as a whole, so the answer does not read it as a search for any one house
    const seasonWide = !!season && g.on && !g.anchors.phrases.length
    const label = query ? `Search "${oneLine(query).slice(0, 100)}"${seasonWide ? ' (the season as a whole, no house named)' : ''}` : 'Browse'
    const head = `${label}: ${picked.length} videos (${kind} search)${notes.length ? `; note: ${notes.join('; ')}` : ''}`
    const none = g.on && ranked.length ? `${label}: no video is clearly about it (the nearest titles are about other things).` : `${label}: 0 videos. Nothing in the library matches this search.`
    // each line says how it ties to the question ("matches: winter, wedding · missing: scotland"): the model weighs it
    const tags = g.on ? new Map(picked.map((r) => [r.video_id, tieNote(r, g.anchors, res.scores?.[r.video_id], ctx.floor ?? 0.55, season)])) : undefined
    return {
      text: picked.length ? `${head}\n${show(ctx, picked, tags)}` : `${none}${notes.length ? ` Note: ${notes.join('; ')}.` : ''}`,
      ids: picked.map((r) => r.video_id),
      relevant: picked.map((r) => r.video_id),
      strength: g.on ? g.kept.length : picked.length,
      ...(res.vector ? { vector: res.vector } : {}),
      ...(seasonWide ? { seasonWide } : {}),
    }
  },
}

// ---------------------------------------------------------------- relevance gate, question entities, Shorts

/** Library entities the question names: its 1–4 word n-grams (and the glossary's English for Chinese words, the
 *  houses the bridge knows) as slugs, looked up by primary key (lab ENTITY_SQL plan: SEARCH entities USING INDEX
 *  sqlite_autoindex_entities_1 (slug=?) · LIST SUBQUERY json_each). At least 3 videos each. Once per request. */
export const QUESTION_ENTITY_SQL = `SELECT slug, type, name, count FROM entities WHERE slug IN (SELECT value FROM json_each(?1)) LIMIT 40`

export function questionEntities(ctx: ToolCtx): Promise<EntityHit[]> {
  ctx.qents ??= (async () => {
    const qn = ctx.question ?? ''
    if (!qn.trim()) return []
    const p = parseQuestion(qn)
    const slugs = new Set<string>()
    for (const c of ngramSlugs([p.rest, ...p.glossed, ...housesIn(qn)].join(' '))) slugs.add(c.slug)
    for (const h of housesIn(qn)) {
      const sl = labSlug(h)
      slugs.add(sl)
      if (ALIASES[sl]) slugs.add(ALIASES[sl])
    }
    const list = [...slugs].filter((x) => x.length >= 2).slice(0, 40)
    if (!list.length) return []
    const r = await ctx.db.prepare(QUESTION_ENTITY_SQL).bind(JSON.stringify(list)).all<EntityHit>()
    const houses = housesIn(qn)
    return (r.results ?? [])
      .filter((e) => keepEntity(e, qn, houses))
      .sort((x, y) => y.name.split(/\s+/).length - x.name.split(/\s+/).length || y.count - x.count)
      .slice(0, 8)
  })().catch((err) => {
    console.error('question entities', String(err).slice(0, 200))
    return [] as EntityHit[]
  })
  return ctx.qents
}

/** Entity types that are proper names (a house, a person, a product): their name alone ties a video to the question. */
export const PROPER_TYPES = new Set(['house', 'designer', 'person', 'retailer', 'collab', 'product'])
const NO_CHIP_TYPES = new Set(['credit', 'ref', 'music', 'venue'])
const COMMON_WORDS = new Set('look looks work new set show shows style fit top best one day night way wear made care tie dress coat bag shoe'.split(' '))

/**
 * Is an entity the question names worth using (gate names, chips)? Not a credit, ref, music or venue tag; at least 3
 * videos. A proper name (house, designer, person …) must be written as a name in the question: with its capitals
 * ("Take Care" the label is not "take care of a sweater", "Winter" the person is not "a winter wedding"), or be a house
 * the bridge read from a Chinese / Japanese spelling. A common term (cashmere, silk scarf) needs 5+ videos, 20+ for one
 * word, and must not be an everyday word ("look", "work").
 */
export function keepEntity(e: EntityHit, question: string, houses: string[] = []): boolean {
  if (e.count < 3 || NO_CHIP_TYPES.has(e.type)) return false
  const words = e.name.trim().split(/\s+/)
  if (PROPER_TYPES.has(e.type)) {
    if (houses.includes(e.name)) return true
    if (words.length === 1 && e.count < 10) return false // "New" (person, 8 videos) of "New Look", "Joan" of "Joan of Arc"
    // a name starts with a capital (or a digit); "est" the label is not the French "est"
    if (!/^[\p{Lu}\p{N}]/u.test(e.name) && !/[\p{Lu}]/u.test(e.name.slice(1))) return false
    const esc = e.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // as written, or the same words with the name's capitals where the question has them ("phoebe philo" is fine too
    // for a two-word person: lower-case questions are common; one word must match its capitals)
    return new RegExp(`(^|[^\\p{L}])${esc}(?!\\p{L})`, words.length > 1 && e.type !== 'house' ? 'iu' : 'u').test(question)
  }
  if (words.length > 1) return e.count >= 5
  return e.count >= 20 && !COMMON_WORDS.has(e.name.toLowerCase())
}

/** Chips: no name that a longer chip already contains ("sweater" beside "cashmere sweater", "Phoebe" beside "Phoebe
 *  Philo", "Kelly" beside "Hermès Kelly"); a house is kept ("Hermès" beside "Hermès Kelly"). */
export function chipEntities<T extends { name: string; type: string }>(list: T[]): T[] {
  const low = (s: string) => ` ${s.toLowerCase()} `
  return list.filter((e) => e.type === 'house' || !list.some((o) => o !== e && o.name.length > e.name.length && low(o.name).includes(low(e.name))))
}

/** The gate for one search: anchors from `text` + the proper names among the question's entities and houses; kept =
 *  rows that pass. inQuery: only the names written in `text` (a search for one of the question's houses is not about the
 *  others), and the houses `text` names in any spelling. season: the search's season codes (answer.ts isRelevant). */
function gate(ctx: ToolCtx, text: string, ents: EntityHit[], rows: VideoRow[], res: SearchOut, o: { inQuery?: boolean; season?: string[] } = {}): { on: boolean; kept: VideoRow[]; anchors: Anchors } {
  let names = [...ents.filter((e) => PROPER_TYPES.has(e.type)).map((e) => e.name), ...housesIn(ctx.question ?? '')]
  if (o.inQuery) {
    const t = foldSame(text)
    // the names written in the query: the question's library names, its houses in any spelling, and a capitalised name
    // the library does not know (subjects.ts namesOf), so a search for it is still about it (and finds 0)
    names = [...new Set([...names.filter((n) => t.includes(foldSame(n))), ...namesOf(text, ents).flatMap((n) => n.parts ?? [n.name])])]
  }
  const anchors = gateAnchors(text, names)
  const on = anchors.phrases.length > 0 || anchors.words.length > 0
  const floor = ctx.floor ?? 0.55
  return { on, kept: on ? rows.filter((r) => isRelevant(r, anchors, res.scores?.[r.video_id], floor, o.season)) : rows, anchors }
}

/**
 * Up to `max` Shorts about the question for the answer's Shorts rail: keyword (all-words FTS over listed Shorts,
 * retrieve.ts) and, when the Shorts index is bound (VEC_SHORTS) and queries are embedded with its profile (g256,
 * shorts-index.ts shortsQueryOn), its nearest neighbours to the question's vector (the one the long-video search already
 * got; no new embedding). A stricter gate than for videos (answer.ts shortsGate; a Shorts vector hit needs the profile's
 * margin over the floor: 0.02 for g256), since a Short goes on screen unread by the model. `newest`: news,
 * red carpet, street style, "latest" questions put the newest first. Never YouTube views.
 */
export async function findShorts(ctx: ToolCtx, text: string, o: { max?: number; newest?: boolean; subjects?: ShortSubject[] } = {}): Promise<VideoRow[]> {
  const max = o.max ?? 6
  // a question with a season (subjects.ts planSubjects): the Shorts of each subject's own search, that season only
  // (subjects that name a house or a person; a season alone, "SS25", would bring any brand's 25SS campaign)
  const named = (o.subjects ?? []).filter((x) => x.names.length)
  if (named.some((x) => x.season?.length)) return seasonShorts(ctx, named, max, !!o.newest)
  // no season in the plan: a Short that names another season than the question's own words still goes
  const qs = querySeason(text)?.keys
  const ents = await questionEntities(ctx)
  const names = [...ents.filter((e) => PROPER_TYPES.has(e.type)).map((e) => e.name), ...housesIn(ctx.question ?? '')]
  const anchors = gateAnchors(text, names) // for the keyword query
  if (!anchors.phrases.length && !anchors.words.length) return []
  const passes = shortsGate(text, names) // stricter than for videos (answer.ts)
  // keyword side: the subject words, else the names (a Chinese question carries the Latin house name)
  const words = [...anchors.words.filter((w) => /^[\p{Script=Latin}\p{N}]+$/u.test(w)), ...anchors.phrases.slice(0, 2)].join(' ')
  const v = ctx.index instanceof VectorizeIndex ? ctx.index.vectors.get(normQuery(ctx.question ?? text)) : undefined
  const [fts, vec] = await Promise.all([
    words ? ftsSearch(ctx.db, words, {}, 24, { shorts: true }).catch(() => ({ ids: [] }) as SearchOut) : Promise.resolve({ ids: [] } as SearchOut),
    v && ctx.env && shortsQueryOn(ctx.env) ? queryShorts(ctx.env, v, 24).catch(() => []) : Promise.resolve([] as { id: string; score: number }[]),
  ])
  const scores: Record<string, number> = Object.fromEntries(vec.map((m) => [m.id, m.score]))
  const floor = ctx.floor ?? 0.55
  const ids = [...new Set([...vec.filter((m) => m.score >= floor).map((m) => m.id), ...fts.ids])]
  if (!ids.length) return []
  const rows = await hydrate(ctx.db, ids, { listedOnly: true })
  const ok = ids
    .map((id) => rows.get(id))
    .filter((r): r is VideoRow => !!r && r.is_short === 1 && r.live_status !== 'live' && r.live_status !== 'upcoming')
    .filter((r) => (scores[r.video_id] ?? 0) >= floor + (ctx.margin ?? 0.05) || passes(r))
    .filter((r) => !qs || seasonFit(qs, cardSeasons(r.title, r.facts)) !== -1)
  const ordered = o.newest ? [...ok].sort((x, y) => String(y.published_at ?? '').localeCompare(String(x.published_at ?? ''))) : ok
  return diversify(ordered, (r) => r.channel_id, 2, max)
}

/** One search of a question's subjects (subjects.ts Subject): its query, the names it is about, its season's codes. */
export type ShortSubject = { query: string; names: string[]; season: string[] | null }

/**
 * The Shorts rail for a question with a season (11-29 eval: Chanel and 2024 autumn-winter, written in Chinese, showed Chanel Cruise 2024/25 and Spring
 * 2024 Shorts, 6 of 6, because the rail searched the question's Latin words, "2024 Chanel", and its gate never read the
 * season). Each subject's own search ("Chanel FW24 runway"), all-words over listed Shorts with the season in its common
 * spellings (retrieve.ts ftsAll); a Short is kept when it carries the subject's name (title or tags) and does not name
 * another season (search/season.ts seasonFit; the labels' season counts too). Subjects take turns, at most 2 per channel.
 */
async function seasonShorts(ctx: ToolCtx, subjects: ShortSubject[], max: number, newest: boolean): Promise<VideoRow[]> {
  const lists = await Promise.all(
    subjects.map(async (sub) => {
      const res = await ftsSearch(ctx.db, sub.query, {}, 24, { shorts: true }).catch(() => ({ ids: [] }) as SearchOut)
      if (!res.ids.length) return [] as VideoRow[]
      const rows = await hydrate(ctx.db, res.ids, { listedOnly: true })
      const names = sub.names.map((n) => foldSame(n).toLowerCase())
      return res.ids
        .map((id) => rows.get(id))
        .filter((r): r is VideoRow => !!r && r.is_short === 1 && r.live_status !== 'live' && r.live_status !== 'upcoming')
        .filter((r) => {
          const hay = foldSame(`${r.title ?? ''} ${r.facts ?? ''}`).toLowerCase()
          const own = cardSeasons(r.title, r.facts)
          return (!names.length || names.some((n) => hay.includes(n) || hay.includes(n.replace(/\s+/g, '')))) && (!sub.season || seasonFit(sub.season, own) !== -1)
        })
        // the season named first, then the ones that leave it unsaid
        .sort((x, y) => (sub.season ? seasonFit(sub.season, cardSeasons(y.title, y.facts)) - seasonFit(sub.season, cardSeasons(x.title, x.facts)) : 0))
    }),
  )
  const merged: VideoRow[] = []
  for (let i = 0; merged.length < max * 3 && lists.some((l) => i < l.length); i++) for (const l of lists) if (l[i] && !merged.some((m) => m.video_id === l[i].video_id)) merged.push(l[i])
  const ordered = newest ? [...merged].sort((x, y) => String(y.published_at ?? '').localeCompare(String(x.published_at ?? ''))) : merged
  return diversify(ordered, (r) => r.channel_id, 2, max)
}

const get_channel: Tool = {
  normalize: (a) => clean({ handle: str(a.handle ?? a.channel ?? a.name ?? a.query, 100) }),
  async run(a, ctx) {
    const ch = await resolveChannel(ctx.db, String(a.handle ?? ''))
    if (!ch) return { text: `No channel "${a.handle}" in the library.`, ids: [] }
    const cards = await q.channelVideos(ctx.db, ch.channel_id, 6)
    const rows = await hydrate(ctx.db, cards.map((c) => c.video_id))
    const list = ordered(
      cards.map((c) => c.video_id),
      rows,
    )
    const facts = [
      `${ch.name ?? ch.handle} (${ch.handle ?? ch.channel_id})`,
      ch.tier ? `tier ${ch.tier} ${TIER_NAMES[ch.tier] ?? ''}`.trim() : '',
      ch.band_rank === 0 ? 'featured' : ch.band_rank === 1 ? 'included' : 'candidate',
      ch.kind ?? '',
      [ch.language, ch.region].filter(Boolean).join('/'),
      ch.subscribers ? `${ch.subscribers.toLocaleString('en')} subscribers` : '',
      ch.site_videos ? `${ch.site_videos} videos here` : '',
    ].filter(Boolean)
    const note = ch.why_en || ch.why
    const why = note ? `\nWhy it is in the library (editor note): ${oneLine(note).slice(0, 240)}` : ''
    return { text: `Channel: ${facts.join(' · ')}${why}\nLatest uploads:\n${list.length ? show(ctx, list) : '(none yet)'}`, ids: list.map((r) => r.video_id) }
  },
}

const list_tier: Tool = {
  normalize: (a) => clean({ tier: tiersOf(a.tier ?? a.letter)[0] ?? '', k: int(a.k ?? a.limit, 8, 1, 12) }),
  async run(a, ctx) {
    const tier = String(a.tier ?? '')
    if (!TIERS.includes(tier)) return { text: 'ERROR: tier must be one letter A–Z.', ids: [] }
    const k = Number(a.k ?? 8)
    const [channels, cards] = await Promise.all([q.tierChannels(ctx.db, tier, 6), q.latestByTier(ctx.db, tier, k * 3)])
    const rows = await hydrate(ctx.db, cards.map((c) => c.video_id), { listedOnly: true })
    const vids = diversify(
      ordered(
        cards.map((c) => c.video_id),
        rows,
      ).sort((x, y) => (x.band_rank ?? 3) - (y.band_rank ?? 3)),
      (r) => r.channel_id,
      2,
      k,
    )
    const chs = channels.map((c) => `${c.name ?? c.handle} (${c.handle ?? c.channel_id})`).join(', ')
    return {
      text: `Tier ${tier} · ${TIER_NAMES[tier]}. Leading channels: ${chs || '(none)'}.\nNewest videos (featured channels first):\n${vids.length ? show(ctx, vids) : '(none yet)'}`,
      ids: vids.map((r) => r.video_id),
    }
  },
}

const explain_term: Tool = {
  normalize: (a) => clean({ term: str(a.term ?? a.query ?? a.topic ?? a.word, 120) }),
  async run(a, ctx) {
    const term = String(a.term ?? '')
    if (!term) return { text: 'ERROR: term is required.', ids: [] }
    // by slug only (plan: SEARCH entities USING INDEX sqlite_autoindex_entities_1 (slug=?) · LIST SUBQUERY json_each;
    // the old "OR name = ? COLLATE NOCASE" scanned all 200k entities)
    const sl = labSlug(term)
    const [ents, res, qe] = await Promise.all([
      ctx.db
        .prepare(`SELECT slug, type, name, count FROM entities WHERE slug IN (SELECT value FROM json_each(?1)) ORDER BY count DESC LIMIT 3`)
        .bind(JSON.stringify([...new Set([sl, ALIASES[sl] ?? sl])]))
        .all<q.Entity>()
        .then((r) => r.results ?? [])
        .catch(() => [] as q.Entity[]),
      ctx.index.search(term, {}, 6 * OVERFETCH, ctx.usage, { all: true }),
      questionEntities(ctx),
    ])
    const rows = await hydrate(ctx.db, res.ids, { listedOnly: true })
    const g = gate(ctx, term, [...qe, ...(ents as EntityHit[])], rerank(res.ids, rows, ctx.profile), res)
    const vids = diversify(g.kept, (r) => r.channel_id, 1, 3)
    const facts = ents.length ? ents.map((e) => `${e.type} "${e.name}" appears in ${e.count} videos (page /e/${e.slug})`).join('; ') : 'not a tagged entity in the library yet'
    return {
      text: `Term: ${term}. Library: ${facts}.\nSupporting videos:\n${vids.length ? show(ctx, vids) : '(none clearly about it)'}\nExplain the term fully from your own knowledge (what it is, where it comes from, who is known for it), then point to the videos that show it, with [v:ID].`,
      ids: vids.map((r) => r.video_id),
      relevant: vids.map((r) => r.video_id),
      strength: g.kept.length,
    }
  },
}

const recommend: Tool = {
  normalize: (a) => clean({ k: int(a.k ?? a.limit ?? a.n, 6, 1, 12) }),
  async run(a, ctx) {
    const k = Number(a.k ?? 6)
    const p = ctx.profile
    if (!p || (!p.channels.length && !p.entities.length && !p.recent.length)) {
      const cards = await q.latestFeaturedDiverse(ctx.db, k, 1)
      const rows = await hydrate(ctx.db, cards.map((c) => c.video_id), { listedOnly: true })
      const list = ordered(
        cards.map((c) => c.video_id),
        rows,
      )
      return { text: `No taste profile yet (the viewer has not watched anything here). Newest featured videos instead:\n${show(ctx, list)}`, ids: list.map((r) => r.video_id) }
    }
    const recent = p.recent.slice(0, 5)
    const [similar, liked] = await Promise.all([
      recent.length ? ctx.index.similar(recent, {}, k * OVERFETCH).catch(() => [] as string[]) : Promise.resolve([] as string[]),
      p.channels.length || p.entities.length
        ? q
            .forYou(ctx.db, new Map(p.channels.map((c) => [c.id, c.w])), new Map(p.entities.map((e) => [e.slug, e.w])), k * 3)
            .then((cards) => cards.map((c) => c.video_id))
        : Promise.resolve([] as string[]),
    ])
    const watched = new Set(p.recent)
    const ids = interleave(similar, liked).filter((id) => !watched.has(id))
    const rows = await hydrate(ctx.db, ids, { listedOnly: true })
    const list = diversify(ordered(ids, rows), (r) => r.channel_id, 2, k)
    const sim = new Set(similar)
    const tags = new Map(list.map((r) => [r.video_id, sim.has(r.video_id) ? 'like what they watched' : 'from a channel or topic they like']))
    return {
      text: list.length ? `Picked for this viewer:\n${show(ctx, list, tags)}` : 'Nothing new to recommend from the profile yet.',
      ids: list.map((r) => r.video_id),
    }
  },
}

/** hydrate(listedOnly) drops channel-only videos after retrieval, so tools fetch this many times what they show. */
const OVERFETCH = 3

const STAGE: Record<string, string> = {
  B: 'history: where it comes from',
  C: 'craft: how it is made',
  S: 'film or interview: the people behind it',
  A: 'criticism: how to look at it',
}

const learning_path: Tool = {
  normalize: (a) => clean({ topic: str(a.topic ?? a.query ?? a.term ?? a.subject, 160) }),
  async run(a, ctx) {
    const topic = String(a.topic ?? '')
    if (!topic) return { text: 'ERROR: topic is required.', ids: [] }
    const first = await ctx.index.search(topic, { tiers: PATH_TIERS }, 10 * OVERFETCH, ctx.usage, { all: true })
    let ids = first.note ? [] : first.ids
    let widened = false
    if (ids.length < 5) {
      const more = await ctx.index.search(topic, {}, 10 * OVERFETCH, ctx.usage, { all: true })
      ids = [...new Set([...ids, ...(more.note ? [] : more.ids)])]
      widened = true
    }
    const rows = await hydrate(ctx.db, ids, { listedOnly: true })
    const qe = await questionEntities(ctx)
    const scores = { ...(first.scores ?? {}) }
    const g = gate(ctx, topic, qe, rerank(ids, rows, ctx.profile), { ids, scores })
    const ranked = diversify(g.on ? g.kept : rerank(ids, rows, ctx.profile), (r) => r.channel_id, 2, 8)
    const path = ranked.map((r, i) => ({ r, i })).sort((x, y) => pathStage(x.r.tier) - pathStage(y.r.tier) || x.i - y.i).map((x) => x.r)
    if (path.length < 3) {
      return {
        text: `Only ${path.length} relevant video(s) for a path on "${topic}":\n${path.length ? show(ctx, path) : '(none)'}\nGive the viewer the path from your own knowledge (what to learn first, then next), cite these where they fit, and say in one short sentence that the library is thin on it.`,
        ids: path.map((r) => r.video_id),
        relevant: path.map((r) => r.video_id),
        strength: path.length,
      }
    }
    const tags = new Map(path.map((r) => [r.video_id, STAGE[r.tier ?? ''] ?? `more: ${TIER_NAMES[r.tier ?? ''] ?? 'other'}`]))
    return {
      text: `Learning path for "${topic}" (${path.length} videos, in this order${widened ? '; widened beyond tiers B/C/S/A' : ''}):\n${show(ctx, path, tags)}\nWrite the path as numbered lines in this order: one line on why to watch each one at that point, then [v:ID].`,
      ids: path.map((r) => r.video_id),
      relevant: path.map((r) => r.video_id),
      strength: path.length,
    }
  },
}

// ---------------------------------------------------------------- whats_hot: coverage, not views
// "Hot" = which tagged topics the most distinct vetted channels covered in the last N days (ET), from our own
// labels. Never YouTube view / like counts: Developer Policies III.E.4 forbid metrics derived from them.
// Fast on the full library: the window is walked through idx_videos_recent, then each video's tags through
// idx_video_entities_video (CROSS JOIN pins that order; left alone, SQLite scans all of video_entities).
// Shorts count toward coverage (a channel that covered a topic in a Short covered it); example videos prefer long
// videos. EXPLAIN QUERY PLAN on the local copy (989k long videos + Shorts), 11-15, unchanged by counting Shorts:
//   HOT_TOPICS_SQL  CO-ROUTINE t: SEARCH v USING INDEX idx_videos_recent (published_at>?) · SEARCH ve USING INDEX
//                   idx_video_entities_video (video_id=?) · TEMP B-TREEs for GROUP BY / count(DISTINCT) / ORDER BY ·
//                   SEARCH e USING INDEX sqlite_autoindex_entities_1 (slug=?) (7-day window: 0.1 s locally)
//   HOT_PICKS_SQL   SEARCH v USING INDEX idx_videos_recent · SEARCH c … (channel_id=?) · SEARCH ve USING INDEX
//                   idx_video_entities_video (video_id=? AND slug=?) · LIST SUBQUERY json_each · TEMP B-TREEs
//   HOT_WITH_SQL    SEARCH v USING INDEX idx_videos_recent · SEARCH a/b USING INDEX idx_video_entities_video · SEARCH e
//                   (slug=?) · TEMP B-TREEs;  HOT_TOTALS_SQL  SEARCH videos USING INDEX idx_videos_recent (published_at>?)

/** Tag types that make a story (who, which house, show, season, look); items, materials and cities are too generic. */
// seasons count only on runway-shelf videos (creators tag "FW26" on everyday fall outfits; that is not show coverage)
const HOT_TYPES = `'event', 'house', 'designer', 'season', 'person', 'style', 'collab'`
const HOT_WINDOWS = [3, 7, 14]
/** At most this many example videos in the result (1–2 per topic, each channel once). */
const HOT_SHOWN = 8

const HOT_TOPICS_SQL = `SELECT t.slug, COALESCE(e.name, t.slug) AS name, COALESCE(e.type, t.type) AS type, t.chans, t.vids, t.shorts
  FROM (SELECT ve.slug, MAX(ve.type) AS type, COUNT(DISTINCT v.channel_id) AS chans, COUNT(*) AS vids, SUM(v.is_short) AS shorts
    FROM videos v CROSS JOIN video_entities ve ON ve.video_id = v.video_id
    WHERE v.published_at >= ?1 AND v.channel_only = 0 AND ve.type IN (${HOT_TYPES}) AND (ve.type <> 'season' OR v.shelf = 'runway')
    GROUP BY ve.slug HAVING chans >= 2 ORDER BY chans DESC, vids DESC LIMIT ?2) t
  LEFT JOIN entities e ON e.slug = t.slug
  ORDER BY t.chans DESC, t.vids DESC`

const HOT_SHELVES_SQL = `SELECT COALESCE(shelf, '') AS shelf, COUNT(*) AS n, COUNT(DISTINCT channel_id) AS chans, SUM(label_v IS NOT NULL) AS labeled
  FROM videos WHERE published_at >= ?1 AND channel_only = 0 AND is_short = 0 GROUP BY 1 ORDER BY n DESC`

const HOT_TOTALS_SQL = `SELECT COUNT(*) AS n, COUNT(DISTINCT channel_id) AS chans, SUM(label_v IS NOT NULL) AS labeled, SUM(is_short) AS shorts
  FROM videos WHERE published_at >= ?1 AND channel_only = 0`

/** Per topic: the newest video of each channel (a long video before a Short), channels with a long video first, then by
 *  vetting score (best 8). */
const HOT_PICKS_SQL = `SELECT slug, video_id, channel_id FROM (
    SELECT slug, video_id, channel_id, ROW_NUMBER() OVER (PARTITION BY slug ORDER BY is_short, score DESC, published_at DESC) AS rn FROM (
      SELECT ve.slug, v.video_id, v.channel_id, v.is_short, c.score, v.published_at,
        ROW_NUMBER() OVER (PARTITION BY ve.slug, v.channel_id ORDER BY v.is_short, v.published_at DESC) AS cn
      FROM videos v CROSS JOIN video_entities ve ON ve.video_id = v.video_id JOIN channels c ON c.channel_id = v.channel_id
      WHERE v.published_at >= ?1 AND v.channel_only = 0 AND ve.type IN (${HOT_TYPES}) AND (ve.type <> 'season' OR v.shelf = 'runway') AND ve.slug IN (SELECT value FROM json_each(?2)))
    WHERE cn = 1)
  WHERE rn <= 8 ORDER BY slug, rn`

/** Per topic: the 3 tags most often on the same videos (by distinct channels), so the brief can say what the coverage is about. */
const HOT_WITH_SQL = `SELECT topic, name FROM (
    SELECT a.slug AS topic, COALESCE(e.name, b.slug) AS name,
      ROW_NUMBER() OVER (PARTITION BY a.slug ORDER BY COUNT(DISTINCT v.channel_id) DESC, COUNT(*) DESC) AS rn
    FROM videos v CROSS JOIN video_entities a ON a.video_id = v.video_id
    CROSS JOIN video_entities b ON b.video_id = v.video_id AND b.slug <> a.slug
    LEFT JOIN entities e ON e.slug = b.slug
    WHERE v.published_at >= ?1 AND v.channel_only = 0 AND a.type IN (${HOT_TYPES}) AND b.type IN (${HOT_TYPES})
      AND a.slug IN (SELECT value FROM json_each(?2))
    GROUP BY a.slug, b.slug HAVING COUNT(DISTINCT v.channel_id) >= 2)
  WHERE rn <= 3 ORDER BY topic, rn`

type HotTopic = { slug: string; name: string; type: string; chans: number; vids: number; shorts: number | null }
type HotShelf = { shelf: string; n: number; chans: number; labeled: number }
type HotTotals = { n: number; chans: number; labeled: number | null; shorts: number | null }

/** 3, "7", "7d", "2w", "this week" (also in Chinese) -> the smallest window (3 | 7 | 14 days) that covers it; default 7. */
export function hotDays(v: unknown): number {
  const s = str(v, 20).toLowerCase()
  const m = /^(\d{1,3})\s*(d|day|days|天|w|wk|week|weeks|周)?$/.exec(s)
  const n = m ? Number(m[1]) * (m[2] && /^(w|wk|week|weeks|周)$/.test(m[2]) ? 7 : 1) : /today|今天|今日|day/.test(s) ? 3 : /month|月/.test(s) ? 14 : 7
  return HOT_WINDOWS.find((d) => n <= d) ?? 14
}

async function hotWindow(db: D1Database, since: string, k: number) {
  const [topics, shelves, totals] = await db.batch<Record<string, unknown>>([
    db.prepare(HOT_TOPICS_SQL).bind(since, k),
    db.prepare(HOT_SHELVES_SQL).bind(since),
    db.prepare(HOT_TOTALS_SQL).bind(since),
  ])
  return {
    topics: (topics.results ?? []) as HotTopic[],
    shelves: (shelves.results ?? []) as HotShelf[],
    totals: ((totals.results ?? [])[0] ?? { n: 0, chans: 0, labeled: 0 }) as HotTotals,
  }
}

const n0 = (x: number | null | undefined) => (x ?? 0).toLocaleString('en')

/** "FW26" -> "Fall/Winter 2026 ready-to-wear, shown Feb–Mar 2026" so a small model does not call it upcoming. */
export function seasonGloss(name: string): string {
  const m = /^(FW|AW|SS)\s?(\d{2})$/i.exec(name.trim())
  if (!m) return ''
  const y = 2000 + Number(m[2])
  return /^ss$/i.test(m[1]) ? `Spring/Summer ${y} ready-to-wear, shown Sep–Oct ${y - 1}` : `Fall/Winter ${y} ready-to-wear, shown Feb–Mar ${y}`
}

const whats_hot: Tool = {
  normalize: (a) => clean({ days: hotDays(a.days ?? a.since ?? a.window ?? a.period), k: int(a.k ?? a.limit ?? a.n, 5, 1, 8) }),
  async run(a, ctx) {
    const k = Number(a.k ?? 5)
    const asked = hotDays(a.days)
    const DAY = 86_400_000
    const today = etDay(new Date(ctx.now))
    let days = asked
    let since = etDay(new Date(ctx.now - days * DAY))
    let w = await hotWindow(ctx.db, since, k)
    // the newest days are often not labeled yet: widen a thin window (3 -> 7 -> 14) instead of answering from crumbs
    while (w.topics.length < Math.min(3, k) && days < 14) {
      days = HOT_WINDOWS.find((d) => d > days) ?? 14
      since = etDay(new Date(ctx.now - days * DAY))
      w = await hotWindow(ctx.db, since, k)
    }
    const { topics, shelves, totals } = w
    const head = [
      `What is hot, ${since} to ${today} (last ${days} days, New York time)${days !== asked ? `; widened from ${asked} days, too few labeled videos in the shorter window` : ''}.`,
      'Measured by coverage: how many distinct trusted (vetted) channels tagged each topic in their videos. Not YouTube views or likes.',
      `Window: ${n0(totals.n)} videos${totals.shorts ? ` (${n0(totals.shorts)} of them Shorts)` : ''} from ${n0(totals.chans)} channels, ${n0(totals.labeled)} labeled so far (the newest days are still being labeled).`,
    ]
    const shelfMix = shelves.filter((s) => s.shelf).map((s) => `${s.shelf.replace(/_/g, ' ')} ${s.n}`)
    if (shelfMix.length) head.push(`Home shelves this window: ${shelfMix.join(', ')}.`)
    if (!topics.length) {
      return {
        text: `${head.join('\n')}\nNo topic was covered by 2 or more channels in this window. Use search_videos with only "since": "${days}d" for the newest videos instead.`,
        ids: [],
      }
    }

    const slugs = JSON.stringify(topics.map((t) => t.slug))
    const [picks, withs] = await ctx.db.batch<Record<string, unknown>>([ctx.db.prepare(HOT_PICKS_SQL).bind(since, slugs), ctx.db.prepare(HOT_WITH_SQL).bind(since, slugs)])
    const bySlug = new Map<string, { video_id: string; channel_id: string }[]>()
    for (const p of (picks.results ?? []) as { slug: string; video_id: string; channel_id: string }[]) bySlug.set(p.slug, [...(bySlug.get(p.slug) ?? []), p])
    const withOf = new Map<string, string[]>()
    for (const x of (withs.results ?? []) as { topic: string; name: string }[]) withOf.set(x.topic, [...(withOf.get(x.topic) ?? []), oneLine(x.name)])
    // round 1: one video per topic, round 2: a second one, each channel at most once overall
    const used = new Set<string>()
    const chosen = new Map<string, string[]>(topics.map((t) => [t.slug, []]))
    let shown = 0
    for (let round = 0; round < 2; round++) {
      for (const t of topics) {
        if (shown >= HOT_SHOWN) break
        const p = (bySlug.get(t.slug) ?? []).find((x) => !used.has(x.channel_id))
        if (!p) continue
        used.add(p.channel_id)
        chosen.get(t.slug)!.push(p.video_id)
        shown++
      }
    }
    const rows = await hydrate(ctx.db, [...chosen.values()].flat(), { listedOnly: true })
    const ids: string[] = []
    const lines = topics.map((t, i) => {
      const vids = (chosen.get(t.slug) ?? []).map((id) => rows.get(id)).filter((r): r is VideoRow => !!r)
      for (const r of vids) {
        ctx.seen.set(r.video_id, r)
        ids.push(r.video_id)
      }
      const eg = vids.map((r) => `[v:${r.video_id}] ${oneLine(r.title ?? '(untitled)').slice(0, 100)} · ${oneLine(r.channel_name ?? '')}`).join('; ')
      const co = withOf.get(t.slug)
      const gloss = t.type === 'season' ? seasonGloss(t.name) : ''
      return `${i + 1}. ${oneLine(t.name)} (${t.type}${gloss ? `: ${gloss}` : ''}): ${t.chans} channels, ${t.vids} videos${t.shorts ? ` (${t.shorts} Shorts)` : ''}${co?.length ? `; often with ${co.join(', ')}` : ''}${eg ? ` — e.g. ${eg}` : ''}`
    })
    return {
      text: `${head.join('\n')}\nTopics by channel coverage:\n${lines.join('\n')}\nWrite an editor's brief: per topic, what the coverage is about (from "often with" and the titles), how many trusted channels covered it, and one example [v:ID]. End with one sentence saying it is ranked by how many trusted channels covered it, not by YouTube views.`,
      ids,
      relevant: ids,
    }
  },
}

// ---------------------------------------------------------------- web_search: live facts from the web, kept apart from videos

const WEB_OFF = 'Web search is unavailable right now. Answer from the library alone; if the question needs current facts (who holds a role now, dates, news, prices), say plainly that you could not check them today.'

/** At most this many bridge videos per answer (2 per name). */
const BRIDGE_MAX = 6

/**
 * Web -> library: look the terms up (bridge-db.ts), once each per request; hits become citable videos (ctx.seen) and go
 * to the client at once (hooks.library). Returns only what this call added.
 */
export async function runBridge(ctx: ToolCtx, terms: BridgeTerm[]): Promise<{ hits: BridgeHit[]; misses: string[] }> {
  const st = (ctx.bridge ??= { looked: new Set(), hits: [], misses: [] })
  const fresh = terms.filter((t) => !st.looked.has(t.term.toLowerCase()))
  for (const t of fresh) st.looked.add(t.term.toLowerCase())
  const room = BRIDGE_MAX - st.hits.reduce((n, h) => n + h.rows.length, 0)
  if (!fresh.length || room <= 0) return { hits: [], misses: [] }
  // videos the library search already showed may count for a term too (they are the best ones); only another term's are skipped
  const out = await lookupTerms(ctx.db, fresh, { skip: new Set(st.hits.flatMap((h) => h.rows.map((r) => r.video_id))), perTerm: 2, total: room }).catch((err) => {
    console.error('bridge', String(err).slice(0, 200))
    return { hits: [] as BridgeHit[], misses: [] as string[] }
  })
  for (const h of out.hits) for (const r of h.rows) ctx.seen.set(r.video_id, r)
  st.hits.push(...out.hits)
  for (const m of out.misses) if (!st.misses.includes(m)) st.misses.push(m)
  if (out.hits.length || out.misses.length) ctx.hooks?.library?.({ hits: st.hits, misses: st.misses })
  return out
}

const web_search: Tool = {
  normalize: (a) => clean({ query: str(a.query ?? a.q ?? a.question ?? a.text ?? a.topic, 300), url: cleanUrl(a.url ?? a.link ?? a.href) ?? '' }),
  async run(a, ctx) {
    if (!ctx.web) return { text: WEB_OFF, ids: [] }
    const r = await ctx.web.ask({ query: String(a.query ?? ''), url: a.url ? String(a.url) : undefined })
    if (!r) return { text: 'The web was already searched once for this question (the limit). Answer now with what you have.', ids: [] }
    if (!r.ok) return { text: WEB_OFF, ids: [], web: r }
    ctx.hooks?.web?.(r)
    // names the web answer relies on -> library videos (rules here; the final call's "names" are looked up afterwards)
    const b = await runBridge(ctx, bridgeTerms({ question: ctx.question, webText: r.text, titles: r.sources.map((s) => s.title) }))
    const letters = r.sources.map((s) => s.letter).filter(Boolean)
    const hitLines = b.hits.flatMap((h) => h.rows.map((row) => videoLine(row, ctx.lang, `about "${h.term}"`)))
    return {
      text: [
        `Web answer (live web search, today, New York time${letters.length ? `; sources ${letters.join(', ')}` : ''}):`,
        r.marked || r.text,
        r.sources.length ? `Sources: ${r.sources.map((s) => `[w:${s.letter}] ${s.site}${s.date ? ` (${s.date})` : ''}: ${s.title}`).join('; ')}` : '',
        hitLines.length ? `Library videos about names in this web answer (cite with [v:ID] when they help):\n${hitLines.join('\n')}` : '',
        b.misses.length ? `Not in the library yet: ${b.misses.join(', ')}.` : '',
        'These are facts from the web, not library videos. In the final answer keep the [w:X] mark right after each web fact it supports (no other web citation, no URLs, no source list: the viewer sees the sources as cards). Cite library videos only as [v:ID]. List in "names" the shows, collections and people your answer relies on.',
      ]
        .filter(Boolean)
        .join('\n'),
      ids: b.hits.flatMap((h) => h.rows.map((row) => row.video_id)),
      web: r,
    }
  },
}

export const TOOLS: Record<string, Tool> = { search_videos, get_channel, list_tier, explain_term, recommend, learning_path, whats_hot, web_search }
export const TOOL_NAMES = new Set(Object.keys(TOOLS))

// ---------------------------------------------------------------- profile (browser-local taste state)

/** Validate the client's profile: ≤16 channels, ≤16 entities, ≤20 recent ids, weights in (0, 100]. */
export function sanitizeProfile(raw: unknown): Profile | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const arr = (v: unknown) => (Array.isArray(v) ? v : [])
  const w = (v: unknown) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.min(100, n) : 1
  }
  const channels = arr(o.channels)
    .map((c): Record<string, unknown> => (c && typeof c === 'object' ? (c as Record<string, unknown>) : { id: c }))
    .filter((c) => typeof c.id === 'string' && CHANNEL_ID_RE.test(c.id))
    .slice(0, 16)
    .map((c) => ({ id: c.id as string, w: w(c.w) }))
  const entities = arr(o.entities)
    .map((e): Record<string, unknown> => (e && typeof e === 'object' ? (e as Record<string, unknown>) : { slug: e }))
    .filter((e) => typeof e.slug === 'string' && e.slug.length > 0 && e.slug.length <= 80)
    .slice(0, 16)
    .map((e) => ({ slug: e.slug as string, w: w(e.w) }))
  const recent = [...new Set(arr(o.recent).filter((id): id is string => typeof id === 'string' && VIDEO_ID_RE.test(id)))].slice(0, 20)
  return channels.length || entities.length || recent.length ? { channels, entities, recent } : null
}
