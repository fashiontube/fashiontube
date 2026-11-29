// Retrieval behind one small interface, so the agent and /api/related2 do not care what is bound:
//   VectorizeIndex  the READ profile's index (AI_EMBED_READ, embed-model.ts: g256 = env.VEC_G256, fashiontube-videos-g256,
//                   embeddinggemma-2 at 256 dims; cosine) + env.AI for query embeddings with the same profile. search() is HYBRID: vector
//                   topK and FTS5 keywords, fused by RRF (rank.ts fuseHybrid), so exact names (Margiela, SS25) and
//                   meaning ("clothes that look unfinished") both land, and videos not embedded yet are still found by
//                   keywords during a backfill.
//                   The query vector comes from qvec.ts (edge cache shared with /search, daily cap SEARCH_VECTOR_DAILY_MAX)
//                   within a time budget (AI_AGENT_EMBED_TIMEOUT_MS, default 1500; `until` in the search mode stretches it
//                   while the web call runs anyway): the keyword side never waits for a slow embedding, and a late one
//                   still lands in the cache. Every Vectorize read is scored by EXACT cosine (vec-score.ts: Vectorize's
//                   default scores are approximate, about 0.2 low on g256), with its own budget (AI_VECTOR_EXACT_MS)
//                   and the approximate order as the fallback, lifted onto the exact scale so one floor applies. Vector
//                   hits under the read profile's floor (exact: g256 0.76; SEARCH_VECTOR_MIN_SCORE
//                   overrides) are left out; the scores of the rest go back with the ids (the agent's relevance gate,
//                   answer.ts), and vector.stage says which scoring ordered them.
//                   similar() reads the seeds' stored vectors from the same index: a seed that is only in the other
//                   profile's index (a new video during a backfill) is skipped, and with none found it returns []. It
//                   stays on Vectorize's approximate scores: it ranks stored vectors against their own mean, takes no
//                   floor, and only the order matters (related2, recommend).
//   FtsIndex        dev fallback and kill switch (AI_VECTOR=off), and the read profile's index not bound: keywords only;
//                   similar() = channel + shared-entity overlap (lib/db related()).
// Selection: the read profile's index and AI bound, AI_VECTOR != off, and not the mock (AI_PROVIDER=mock, or auto on
// localhost). getIndex(…, profile) builds another profile's index (POST /admin/search-debug?profile=).
// Vectorize metadata per vector: {channel_id, tier, published_at: YYYYMMDD, lang}. Filters need metadata
// indexes on those properties, created BEFORE the first upsert (README, AI > Vectorize).
// The /search page uses the same pieces with a cache, a daily cap and a timeout (src/ai/search.ts).
import * as q from '../lib/db'
import { embedDocuments, embedQueries, profileIndex, readProfile, vectorFloor, type EmbedProfile } from './embed-model'
import { isLocalHost } from './provider'
import { normQuery, queryVectorWithin } from './qvec'
import { DEFAULT_EXACT_MS, scoredQuery, type ScoredResult } from './vec-score'
import { fuseHybrid, interleave, meanVector } from './rank'
import { ftsSearch, hydrate, type Filters, type SearchMode, type SearchOut } from './retrieve'
import { numVar, type AiBinding, type AiBindings } from './types'

// The embedding calls live in embed-model.ts (no import cycle with qvec.ts); re-exported for router.ts and /lab.
export { embedDocuments, embedQueries, vectorFloor }

export type Usage = { embedTokens: number }

export interface VectorIndex {
  readonly kind: 'vectorize' | 'fts'
  /** Ranked ids for a text query (best first), within the filters. */
  search(query: string, f: Filters, k: number, usage?: Usage, mode?: SearchMode): Promise<SearchOut>
  /** Ranked ids similar to the given videos (they are excluded); [] when none of them is indexed yet. */
  similar(ids: string[], f: Filters, k: number): Promise<string[]>
  /** Write vectors (embedding job). The FTS fallback cannot store vectors and throws. */
  upsert(vectors: VectorizeVector[]): Promise<void>
}

/** The agent's wait for a query embedding (AI_AGENT_EMBED_TIMEOUT_MS): Workers AI qwen3-embedding took 3-13 s per call
 *  on 11-15 (normally 0.2-0.9 s); past this the keyword side answers alone. */
export const DEFAULT_AGENT_EMBED_TIMEOUT_MS = 1500
const DEFAULT_QVEC_DAILY_MAX = 5000 // SEARCH_VECTOR_DAILY_MAX default (search.ts): the agent shares /search's cache and cap

/** How the agent gets query vectors: qvec.ts context, budget, cap, and where late work is kept alive. */
export type QvecOpts = { env: AiBindings; hostname: string; timeoutMs: number; max: number; floor: number; waitUntil?(p: Promise<unknown>): void }

function vecFilter(f: Filters): VectorizeVectorMetadataFilter | undefined {
  const flt: VectorizeVectorMetadataFilter = {}
  if (f.tiers?.length === 1) flt.tier = f.tiers[0]
  else if (f.tiers?.length) flt.tier = { $in: f.tiers }
  if (f.channelId) flt.channel_id = f.channelId
  if (f.since) flt.published_at = { $gte: f.since }
  return Object.keys(flt).length ? flt : undefined
}

const TOPK_MAX = 100 // Vectorize: topK <= 100 with returnValues false and returnMetadata "none"

export class VectorizeIndex implements VectorIndex {
  readonly kind = 'vectorize' as const
  /** The last query vector this index got, by normalized text (the agent reuses it for the Shorts index). */
  readonly vectors = new Map<string, number[]>()
  /** profile: the embedding profile this index's vectors were written with; queries are embedded with it too.
   *  exactMs: the budget of the exact-scoring stage (AI_VECTOR_EXACT_MS, vec-score.ts). */
  constructor(
    private vec: Vectorize,
    private ai: AiBinding,
    private db: D1Database,
    readonly profile: EmbedProfile,
    private qv?: QvecOpts,
    readonly exactMs = DEFAULT_EXACT_MS,
  ) {}

  /** Ranked ids nearest to a query vector (profile.dims long, embedded with this index's profile), within the filters. */
  async queryIds(v: number[], f: Filters, n: number): Promise<string[]> {
    return (await this.queryScored(v, f, n)).map((m) => m.id)
  }

  /** Same, with the cosine similarity of each match (best first): exact, or the approximate fallback lifted onto the
   *  exact scale (vec-score.ts), so callers compare the profile's exact floor either way. */
  async queryScored(v: number[], f: Filters, n: number): Promise<{ id: string; score: number }[]> {
    return (await this.queryDetail(v, f, n)).matches
  }

  /** Same, with the stage that ordered them and per-stage timings; keep = the raw lists too (admin debug). */
  queryDetail(v: number[], f: Filters, n: number, o: { keep?: boolean; exactMs?: number } = {}): Promise<ScoredResult> {
    const filter = vecFilter(f)
    return scoredQuery(this.vec, v, { n: Math.min(TOPK_MAX, n), profile: this.profile, exactMs: o.exactMs ?? this.exactMs, keep: o.keep, ...(filter ? { filter } : {}) })
  }

  /** The query vector within the budget (qvec.ts: cached, capped, timed), then Vectorize; hits under the floor dropped. */
  private async vectorSide(query: string, f: Filters, n: number, usage?: Usage, until?: Promise<unknown>): Promise<{ matches: { id: string; score: number }[]; state: string; ms: number; cached?: boolean; stage?: string }> {
    const t0 = Date.now()
    if (!this.qv) {
      // no budget given (callers outside the agent): embed directly, as before
      const { vectors, tokens } = await embedQueries(this.ai, this.profile, [query])
      if (usage) usage.embedTokens += tokens ?? 25
      this.vectors.set(normQuery(query), vectors[0])
      const r = await this.queryDetail(vectors[0], f, n)
      return { matches: r.matches, state: r.matches.length ? 'ok' : 'empty', ms: Date.now() - t0, stage: r.stage } // no floor here either, as before
    }
    const qv = await queryVectorWithin({ env: this.qv.env, hostname: this.qv.hostname, profile: this.profile }, query, { max: this.qv.max, timeoutMs: this.qv.timeoutMs, until, waitUntil: this.qv.waitUntil })
    if (usage && qv.tokens) usage.embedTokens += qv.tokens
    if (!qv.v) return { matches: [], state: qv.state, ms: qv.ms }
    this.vectors.set(normQuery(query), qv.v)
    const r = await this.queryDetail(qv.v, f, n)
    const kept = r.matches.filter((m) => m.score >= this.qv!.floor)
    return { matches: kept, state: kept.length ? 'ok' : 'empty', ms: Date.now() - t0, cached: qv.cached, stage: r.stage }
  }

  async search(query: string, f: Filters, k: number, usage?: Usage, mode: SearchMode = {}): Promise<SearchOut> {
    const n = Math.max(k * 3, 24)
    type Side = { matches: { id: string; score: number }[]; state: string; ms: number; cached?: boolean; stage?: string }
    const [vec, fts] = await Promise.all([
      mode.shorts
        ? Promise.resolve<Side>({ matches: [], state: 'off', ms: 0 }) // Shorts have their own index (shorts-index.ts)
        : this.vectorSide(query, f, n, usage, mode.until).catch((err): Side => {
            console.error('vectorize search', String(err).slice(0, 200))
            return { matches: [], state: 'error', ms: 0 }
          }),
      ftsSearch(this.db, query, f, n, mode).catch((err) => {
        console.error('fts search', String(err).slice(0, 200))
        return { ids: [] } as SearchOut
      }),
    ])
    const vector = { state: vec.state, ms: vec.ms, ...(vec.cached != null ? { cached: vec.cached } : {}), ...(vec.stage ? { stage: vec.stage } : {}) }
    // no index, empty index, a late, capped or failed embedding: keywords only, as before
    if (!vec.matches.length) return { ...fts, vector }
    // keyword hits that only matched the filters are weak evidence: weight them down
    return {
      ids: fuseHybrid(
        vec.matches.map((m) => m.id),
        fts.ids,
        fts.note ? 0.3 : 0.8,
      ),
      scores: Object.fromEntries(vec.matches.map((m) => [m.id, m.score])),
      vector,
    }
  }

  /** Approximate on purpose (header): the order of stored vectors around their mean; no floor. */
  async similar(ids: string[], f: Filters, k: number): Promise<string[]> {
    const seeds = [...new Set(ids)].slice(0, 10)
    if (!seeds.length) return []
    // only the seeds this index holds (getByIds leaves missing ids out); none = [] and the caller falls back
    const got = (await this.vec.getByIds(seeds)).filter((x) => x?.values && x.values.length === this.profile.dims)
    const v = meanVector(got.map((x) => x.values as ArrayLike<number>))
    if (!v.length) return []
    const res = await this.vec.query(v, { topK: Math.min(TOPK_MAX, k + seeds.length + 4), returnValues: false, returnMetadata: 'none', filter: vecFilter(f) })
    const skip = new Set(seeds)
    return res.matches.map((m) => m.id).filter((id) => !skip.has(id))
  }

  async upsert(vectors: VectorizeVector[]): Promise<void> {
    for (let i = 0; i < vectors.length; i += 500) await this.vec.upsert(vectors.slice(i, i + 500))
  }
}

export class FtsIndex implements VectorIndex {
  readonly kind = 'fts' as const
  constructor(private db: D1Database) {}

  async search(query: string, f: Filters, k: number, _usage?: Usage, mode: SearchMode = {}): Promise<SearchOut> {
    return { ...(await ftsSearch(this.db, query, f, Math.max(k * 3, 24), mode)), vector: { state: 'off', ms: 0 } }
  }

  /** Same channel + shared rarest entities (lib/db related()), interleaved across up to 3 seeds. */
  async similar(ids: string[], _f: Filters, k: number): Promise<string[]> {
    const seeds = [...new Set(ids)].slice(0, 3)
    const rows = await hydrate(this.db, seeds)
    const lists = await Promise.all(
      seeds
        .map((id) => rows.get(id))
        .filter((r) => !!r)
        .map((r) => q.related(this.db, r!.video_id, r!.channel_id, k).then((cards) => cards.map((c) => c.video_id))),
    )
    const skip = new Set(seeds)
    return lists.reduce((acc, l) => interleave(acc, l), [] as string[]).filter((id) => !skip.has(id))
  }

  async upsert(): Promise<void> {
    throw new Error('vector index not configured (no binding for the write profile)')
  }
}

/** True when the AI layer runs on the mock (no real model or embedding calls). */
export function isMockMode(env: AiBindings, hostname: string): boolean {
  const mode = (env.AI_PROVIDER || 'auto').trim().toLowerCase()
  return mode === 'mock' || (mode === 'auto' && isLocalHost(hostname))
}

/**
 * The index for this request: the read profile's (AI_EMBED_READ), or `profile` when given (admin debug). `agent` (the
 * agent's retrieval) = query vectors through qvec.ts with a time budget (AI_AGENT_EMBED_TIMEOUT_MS), the shared daily
 * cap (SEARCH_VECTOR_DAILY_MAX) and the profile's floor (vectorFloor); without it, other callers keep the direct
 * embedding call. The profile's index not bound = the FTS fallback.
 */
export function getIndex(env: AiBindings, hostname = '', agent?: { waitUntil?(p: Promise<unknown>): void }, profile: EmbedProfile = readProfile(env)): VectorIndex {
  const off = (env.AI_VECTOR || 'auto').trim().toLowerCase() === 'off'
  const vec = profileIndex(env, profile)
  if (!off && vec && env.AI && !isMockMode(env, hostname)) {
    const qv: QvecOpts | undefined = agent
      ? {
          env,
          hostname,
          timeoutMs: numVar(env.AI_AGENT_EMBED_TIMEOUT_MS, DEFAULT_AGENT_EMBED_TIMEOUT_MS),
          max: numVar(env.SEARCH_VECTOR_DAILY_MAX, DEFAULT_QVEC_DAILY_MAX),
          floor: vectorFloor(env, profile),
          waitUntil: agent.waitUntil,
        }
      : undefined
    return new VectorizeIndex(vec, env.AI, env.DB, profile, qv, numVar(env.AI_VECTOR_EXACT_MS, DEFAULT_EXACT_MS))
  }
  return new FtsIndex(env.DB)
}
