// The embedding contract, in one place for the indexing job (embed.ts) and every query embedding (qvec.ts, vector.ts,
// /guides): which Workers AI model, how documents and queries are sent to it, how its output becomes the stored vector,
// which Vectorize index holds those vectors and where their relevance floor sits. Each model setting is a PROFILE; two
// vars pick them (wrangler.jsonc):
//   AI_EMBED_WRITE  the profile the embedding job writes with, into that profile's index
//   AI_EMBED_READ   the profile every query uses: /search, /api/search/semantic, the agent's retrieval, /guides,
//                   /api/related2, the Shorts index (g256 only, shorts-index.ts) and the admin debug routes
//                   (POST /admin/search-debug may name another profile with &profile=)
// Both default to g256 (unset, empty or unknown = g256), the one profile today. Until 2026-11-26 the default was q256,
// whose index was deleted on 11-23, so an unset or mistyped AI_EMBED_READ silently meant keyword-only search.
// Vectors of two profiles are never comparable: each profile has its own index (binding) and its own query-vector cache
// key (model, dims and query prompt, qvec.ts), so no vector crosses from one to the other. Switching models = write the
// new profile's index while the old one still serves reads, then flip AI_EMBED_READ (README, AI > Switching the
// embedding model). Rolling back = flip it back while the old index exists. The profile mechanism stays for that next
// switch: a new model is a new profile (id, binding, index) next to g256, then DEFAULT_PROFILE moves once it serves.
// The two calls themselves (embedDocuments / embedQueries; vector.ts re-exports them) live here, not in vector.ts, so
// qvec.ts (imported by vector.ts) can use them without an import cycle.
// Only type imports and erasable TypeScript, so node runs it directly (tests, scripts/embed-bench.mjs).
//
// The profile before g256, q256 (@cf/qwen/qwen3-embedding-0.6b cut to 256 dims, binding VEC, index fashiontube-videos-q256),
// served until the 11-15 switch and was unbound and deleted on 11-23; its measurements are in
// docs/embed-bench-2026-11-15.md (the bench script keeps its request form).
// g256  @cf/google/embeddinggemma-2 (chosen 11-15: docs/embed-bench-2026-11-15.md; contract checked on the REST API)
//   input   {input: string[], dimensions: 256}; dimensions 128/256/512/768 (Matryoshka, trained): the server's 256 equals
//           the first 256 of its 768 re-normalized (cosine 1.0000). No documented batch limit (32, 64, 100 and 200 work).
//           Google's prompts, added here: "task: search result | query: <q>" for queries, "title: none | text: <doc>"
//           for documents (the videos).
//   output  OpenAI style {data: [{object: "embedding", embedding: number[], index}], usage: {prompt_tokens}}; unit length.
//   index   fashiontube-videos-g256 (256 dims, cosine), binding VEC_G256. Floors: 0.76 on exact cosine (0.73 was the bench estimate;
//           scores sit higher and closer together than qwen3's), ~0.54 on Vectorize's approximate scores (production
//           11-15: real queries top out at 0.59-0.65 approximate where their exact cosine is 0.80-0.84). Calibrate both
//           with POST /admin/search-debug?profile=g256.
// Two floors because Vectorize scores approximately by default (compressed vectors; on g256 about 0.2 under the true
// cosine) and exactly only with returnValues (vec-score.ts): every read scores exactly and falls back
// to the approximate order with approxFloor when the exact stage is late or fails.
//   price   $0.0017 per M input tokens (~124 tokens per video, prefix included).
// Changing a profile's model, dims or prompts makes its index wrong: add a new profile (and index) instead.
import type { AiBinding } from './types'

export type ProfileId = 'g256'
/** The Vectorize binding each profile's long-video index sits on (wrangler.jsonc "vectorize"). */
export type IndexBinding = 'VEC_G256'

export type Embedded = { vectors: number[][]; tokens: number | null }

export type EmbedProfile = {
  readonly id: ProfileId
  readonly model: string
  /** What the model returns before the cut (or without a dimensions parameter). */
  readonly modelDims: number
  /** What Vectorize stores. Must equal the index's --dimensions. */
  readonly dims: number
  /** Texts per model call. */
  readonly batch: number
  /** Relevance floor on EXACT cosine scores (vec-score.ts); SEARCH_VECTOR_MIN_SCORE, when set, overrides it. */
  readonly floor: number
  /** The same floor on Vectorize's APPROXIMATE scores (the fallback when the exact stage is late or fails). */
  readonly approxFloor: number
  /** A score this much over the floor reads as clearly about the question (the agent's Shorts gate; /guides orders by
   *  twice it). On the exact scale, scaled to the profile's score spread. */
  readonly margin: number
  /** $ per M input tokens. */
  readonly pricePerM: number
  readonly binding: IndexBinding
  /** The Vectorize index the binding points at (status and docs; the binding decides). */
  readonly index: string
  /** The query side's instruction or prefix: part of the query-vector cache key (qvec.ts). */
  readonly queryPrompt: string
  /** Model input for documents (the videos). */
  documentInput(texts: string[]): Record<string, unknown>
  /** Model input for search queries. */
  queryInput(queries: string[]): Record<string, unknown>
  /** Model output -> n stored vectors (dims long, unit length) and the billed input tokens when reported. */
  parse(out: unknown, n: number): Embedded
}

/** Query text sent to the model is cut to this many characters. */
export const QUERY_MAX_CHARS = 500
/** Stored dims of every profile so far (256). */
export const EMBED_DIMS = 256

/** g256 prompts (Google's EmbeddingGemma prompts for retrieval). */
export const GEMMA_QUERY_PREFIX = 'task: search result | query: '
export const GEMMA_DOC_PREFIX = 'title: none | text: '

/** First `dims` components, scaled back to unit length. Throws on a short, non-numeric or zero vector. */
export function truncateNormalize(v: ArrayLike<number>, dims = EMBED_DIMS): number[] {
  if (!v || v.length < dims) throw new Error(`embedding: expected at least ${dims} numbers, got ${v?.length ?? 0}`)
  const out = new Array<number>(dims)
  let sum = 0
  for (let i = 0; i < dims; i++) {
    const x = v[i]
    if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error(`embedding: component ${i} is not a finite number`)
    out[i] = x
    sum += x * x
  }
  const norm = Math.sqrt(sum)
  if (!(norm > 0)) throw new Error('embedding: zero vector')
  for (let i = 0; i < dims; i++) out[i] /= norm
  return out
}

/** The model rejects empty strings; a document is never empty in practice (title or channel), but stay safe. */
/** Unpaired surrogates out (same rule as embed-text.ts wellFormed): the model answers 3043 to them. Last gate for documents and queries. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
const nonEmpty = (t: string) => {
  const s = (t ?? '').replace(LONE_SURROGATE, '')
  return s.trim() ? s : '-'
}
const queryText = (q: string) => nonEmpty(q.slice(0, QUERY_MAX_CHARS))

/**
 * Model output -> n vectors cut to `dims` and normalized, plus the billed input tokens when reported. Rows are plain
 * arrays ({data: number[][]} or {response: …}, as qwen3 and bge-m3 answer) or OpenAI-style objects ({data: [{embedding,
 * index}]}, gemma-2; placed by their index).
 */
export function parseEmbeddings(out: unknown, n: number, dims = EMBED_DIMS): Embedded {
  const o = out as { data?: unknown; response?: unknown; usage?: { prompt_tokens?: unknown } } | null
  const rows = Array.isArray(o?.data) ? o!.data : Array.isArray(o?.response) ? o!.response : null
  if (!rows || rows.length !== n) throw new Error(`embedding: expected ${n} vectors, got ${Array.isArray(rows) ? rows.length : 'none'}`)
  const vectors: number[][] = new Array(n)
  rows.forEach((r, i) => {
    if (Array.isArray(r)) return void (vectors[i] = truncateNormalize(r as number[], dims))
    const e = r && typeof r === 'object' ? (r as { embedding?: unknown; index?: unknown }) : null
    if (!e || !Array.isArray(e.embedding)) throw new Error(`embedding ${i}: not an array`)
    const at = Number.isInteger(e.index) ? (e.index as number) : i
    if (at < 0 || at >= n || vectors[at]) throw new Error(`embedding ${i}: bad index ${String(e.index)}`)
    vectors[at] = truncateNormalize(e.embedding as number[], dims)
  })
  const t = Number(o?.usage?.prompt_tokens)
  return { vectors, tokens: Number.isFinite(t) && t >= 0 ? t : null }
}

export const PROFILES: Readonly<Record<ProfileId, EmbedProfile>> = {
  g256: {
    id: 'g256',
    model: '@cf/google/embeddinggemma-2',
    modelDims: 768,
    dims: 256,
    batch: 64, // no documented limit; 64 per call measured 11-15 (32 / 100 / 200 work too)
    floor: 0.76, // production A/B 11-15 (scripts/vector-ab.mjs, exact scores): off-topic queries peak at 0.665-0.753, related hits p10 0.775
    approxFloor: 0.54,
    // exact cosine: qwen3 @256 exact matches scored +0.09 over its floor (median), gemma-2 @256 +0.04: the margin scaled with it
    margin: 0.02,
    pricePerM: 0.0017,
    binding: 'VEC_G256',
    index: 'fashiontube-videos-g256',
    queryPrompt: GEMMA_QUERY_PREFIX,
    documentInput: (texts) => ({ input: texts.map((t) => GEMMA_DOC_PREFIX + nonEmpty(t)), dimensions: 256 }),
    queryInput: (queries) => ({ input: queries.map((q) => GEMMA_QUERY_PREFIX + queryText(q)), dimensions: 256 }),
    parse: (out, n) => parseEmbeddings(out, n, 256),
  },
}

/** Today's profile (and the fallback for an unset, empty or unknown var). */
export const DEFAULT_PROFILE: ProfileId = 'g256'

/** The profile named by a var value, or null when the value names none. */
export function profileById(id: string | null | undefined): EmbedProfile | null {
  const k = (id ?? '').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(PROFILES, k) ? PROFILES[k as ProfileId] : null
}

export type ProfileVars = { AI_EMBED_READ?: string; AI_EMBED_WRITE?: string }
/** The profile every query uses (AI_EMBED_READ; default g256). */
export const readProfile = (env: ProfileVars): EmbedProfile => profileById(env.AI_EMBED_READ) ?? PROFILES[DEFAULT_PROFILE]
/** The profile the embedding job writes with (AI_EMBED_WRITE; default g256). */
export const writeProfile = (env: ProfileVars): EmbedProfile => profileById(env.AI_EMBED_WRITE) ?? PROFILES[DEFAULT_PROFILE]

/** The relevance floor for profile p's scores: SEARCH_VECTOR_MIN_SCORE when set (a number ≥ 0) and p is the read
 *  profile, else p's own floor. The override belongs to whatever is being read: clear or re-measure it when
 *  AI_EMBED_READ changes (another model's floor can be far off: qwen3's was 0.56, gemma-2's is 0.76). */
export const vectorFloor = (env: FloorVars, p: EmbedProfile = readProfile(env)): number => floorOverride(env, p) ?? p.floor
/** The floor on approximate scores that goes with vectorFloor(): approxFloor moved by as much as the override moved the
 *  exact floor. vec-score.ts lifts approximate scores by floor − approxFloor instead, so callers compare one floor. */
export const approxFloorOf = (env: FloorVars, p: EmbedProfile = readProfile(env)): number => Math.round((p.approxFloor + vectorFloor(env, p) - p.floor) * 1e4) / 1e4
/** Where vectorFloor() takes its value from (status and debug routes). */
export const floorSource = (env: FloorVars, p: EmbedProfile = readProfile(env)): 'SEARCH_VECTOR_MIN_SCORE' | 'profile' =>
  floorOverride(env, p) == null ? 'profile' : 'SEARCH_VECTOR_MIN_SCORE'
type FloorVars = ProfileVars & { SEARCH_VECTOR_MIN_SCORE?: string }
function floorOverride(env: FloorVars, p: EmbedProfile): number | null {
  const v = env.SEARCH_VECTOR_MIN_SCORE
  if (p.id !== readProfile(env).id || v == null || v.trim() === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}

export type IndexBindings = { [K in IndexBinding]?: Vectorize }
/** The Vectorize index of a profile, or undefined when its binding is missing. */
export const profileIndex = (env: IndexBindings, p: EmbedProfile): Vectorize | undefined => env[p.binding]
/** Every bound long-video index, once each (a removed video leaves all of them). */
export function longIndexes(env: IndexBindings): Vectorize[] {
  const out: Vectorize[] = []
  for (const p of Object.values(PROFILES)) {
    const ix = env[p.binding]
    if (ix && !out.includes(ix)) out.push(ix)
  }
  return out
}

/** Embed up to p.batch videos' texts as DOCUMENTS with profile p. Vectors are p.dims long and normalized. */
export async function embedDocuments(ai: AiBinding, p: EmbedProfile, texts: string[]): Promise<Embedded> {
  if (!texts.length) return { vectors: [], tokens: 0 }
  if (texts.length > p.batch) throw new Error(`embedDocuments: at most ${p.batch} per call (${p.id})`)
  return p.parse(await ai.run(p.model, p.documentInput(texts)), texts.length)
}

/** Embed search QUERIES with profile p (g256: the query prompt is added here). Same cut + normalize. */
export async function embedQueries(ai: AiBinding, p: EmbedProfile, queries: string[]): Promise<Embedded> {
  if (!queries.length) return { vectors: [], tokens: 0 }
  if (queries.length > p.batch) throw new Error(`embedQueries: at most ${p.batch} per call (${p.id})`)
  return p.parse(await ai.run(p.model, p.queryInput(queries)), queries.length)
}
