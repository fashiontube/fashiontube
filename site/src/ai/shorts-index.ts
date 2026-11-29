// Vectors for Shorts live in their own Vectorize index (binding VEC_SHORTS, index fashiontube-shorts-g256: 256 dims,
// cosine), so the long-video indexes, their metadata filters and their relevance floors stay untouched.
// Shorts were never embedded before the switch to gemma-2, so their index exists for ONE profile, SHORTS_PROFILE (g256,
// embed-model.ts): the embedding job writes Shorts only while AI_EMBED_WRITE is g256 (shortsWriteOn), and queries read
// them only while AI_EMBED_READ is g256 (shortsQueryOn), since a query vector of another profile means nothing there.
// Their floor is that profile's (callers pass the read profile's floor). Reads score exactly like the long-video indexes
// (vec-score.ts: Vectorize's approximate scores refined with returnValues; the approximate order with the profile's
// approximate floor when that is late). Unbound (today, and always in `wrangler dev`),
// AI_VECTOR=off or another profile = no Shorts vectors: queryShorts() returns [] and callers keep their keyword results.
// Metadata per vector: {channel_id, tier, published_at: YYYYMMDD, lang}, as in the long-video indexes; filters need
// metadata indexes on those properties, created BEFORE the first upsert (README, AI > Vectorize).
import { PROFILES, readProfile, writeProfile, type ProfileId } from './embed-model'
import { numVar, type AiBindings } from './types'
import { DEFAULT_EXACT_MS, scoredQuery } from './vec-score'

const TOPK_MAX = 100 // Vectorize: topK <= 100 with returnValues false and returnMetadata "none"

/** The one profile the Shorts index holds. */
export const SHORTS_PROFILE: ProfileId = 'g256'

/** True when the Shorts index is bound and vectors are not switched off. */
export const shortsIndexOn = (env: AiBindings): boolean => !!env.VEC_SHORTS && (env.AI_VECTOR || 'auto').trim().toLowerCase() !== 'off'
/** Shorts vectors can be queried: the index is on and queries are embedded with its profile (AI_EMBED_READ). */
export const shortsQueryOn = (env: AiBindings): boolean => shortsIndexOn(env) && readProfile(env).id === SHORTS_PROFILE
/** Shorts vectors can be written: the index is on and the job writes with its profile (AI_EMBED_WRITE). */
export const shortsWriteOn = (env: AiBindings): boolean => shortsIndexOn(env) && writeProfile(env).id === SHORTS_PROFILE

export type ShortsFilter = { since?: number; channelId?: string; tiers?: string[] }

/** Shorts nearest to a query vector of the read profile, best first, with exact cosine similarity (or the lifted
 *  approximate fallback, vec-score.ts). [] unless shortsQueryOn. */
export async function queryShorts(env: AiBindings, v: number[], n: number, f: ShortsFilter = {}): Promise<{ id: string; score: number }[]> {
  if (!shortsQueryOn(env)) return []
  const filter: VectorizeVectorMetadataFilter = {}
  if (f.tiers?.length === 1) filter.tier = f.tiers[0]
  else if (f.tiers?.length) filter.tier = { $in: f.tiers }
  if (f.channelId) filter.channel_id = f.channelId
  if (f.since) filter.published_at = { $gte: f.since }
  const r = await scoredQuery(env.VEC_SHORTS!, v, {
    n: Math.min(TOPK_MAX, n),
    profile: PROFILES[SHORTS_PROFILE],
    exactMs: numVar(env.AI_VECTOR_EXACT_MS, DEFAULT_EXACT_MS),
    ...(Object.keys(filter).length ? { filter } : {}),
  })
  return r.matches
}

/** Write Shorts vectors (the embedding job, write profile = SHORTS_PROFILE). Throws when the index is not bound or the
 *  write profile is another one (its vectors would not be comparable with the index's). */
export async function upsertShorts(env: AiBindings, vectors: VectorizeVector[]): Promise<void> {
  if (!env.VEC_SHORTS) throw new Error('shorts vector index not configured (no VEC_SHORTS binding)')
  if (writeProfile(env).id !== SHORTS_PROFILE) throw new Error(`shorts vector index holds ${SHORTS_PROFILE} vectors (AI_EMBED_WRITE is ${writeProfile(env).id})`)
  for (let i = 0; i < vectors.length; i += 500) await env.VEC_SHORTS.upsert(vectors.slice(i, i + 500))
}
