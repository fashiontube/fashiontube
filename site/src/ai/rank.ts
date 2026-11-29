// Ranking helpers for retrieval: reciprocal-rank fusion, mean vectors, per-channel diversity.
// No imports and only erasable TypeScript, so node runs the tests directly (src/ai/agent.test.mjs).

/** Reciprocal-rank fusion of ranked id lists (best first): score = Σ w / (k + rank). */
export function rrf(lists: string[][], k = 60, weights?: number[]): Map<string, number> {
  const score = new Map<string, number>()
  lists.forEach((list, li) => {
    const w = weights?.[li] ?? 1
    const seen = new Set<string>()
    list.forEach((id, rank) => {
      if (seen.has(id)) return
      seen.add(id)
      score.set(id, (score.get(id) ?? 0) + w / (k + rank + 1))
    })
  })
  return score
}

/** Ids by descending score (ties keep first-seen order). */
export const byScore = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)

/** Hybrid retrieval merge (agent search_videos and the /search page): RRF k = 60, vector list weight 1, keyword list
 *  weight ftsWeight (0.8; the agent uses 0.3 when its keywords matched nothing and only filters were applied). */
export const fuseHybrid = (vec: string[], fts: string[], ftsWeight = 0.8) => byScore(rrf([vec, fts], 60, [1, ftsWeight]))

/** L2-normalized mean of vectors (for "more like these"); [] for no input. */
export function meanVector(vs: ArrayLike<number>[]): number[] {
  const valid = vs.filter((v) => v && v.length)
  if (!valid.length) return []
  const n = valid[0].length
  const out = new Array<number>(n).fill(0)
  for (const v of valid) {
    if (v.length !== n) continue
    let norm = 0
    for (let i = 0; i < n; i++) norm += v[i] * v[i]
    norm = Math.sqrt(norm) || 1
    for (let i = 0; i < n; i++) out[i] += v[i] / norm
  }
  let norm = 0
  for (let i = 0; i < n; i++) norm += out[i] * out[i]
  norm = Math.sqrt(norm) || 1
  return out.map((x) => x / norm)
}

/**
 * Keep order, but at most `perKey` items per key (e.g. channel) in the first pass; if that leaves fewer
 * than `limit`, the held-back items fill the remaining slots in their original order.
 */
export function diversify<T>(items: T[], key: (x: T) => string, perKey: number, limit: number): T[] {
  const count = new Map<string, number>()
  const out: T[] = []
  const held: T[] = []
  for (const it of items) {
    const k = key(it)
    const n = count.get(k) ?? 0
    if (n < perKey) {
      out.push(it)
      count.set(k, n + 1)
    } else held.push(it)
    if (out.length >= limit) return out
  }
  for (const it of held) {
    if (out.length >= limit) break
    out.push(it)
  }
  return out
}

/** a1 b1 a2 b2 … without duplicates. */
export function interleave(a: string[], b: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    for (const id of [a[i], b[i]]) {
      if (id && !seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
  }
  return out
}

/** Learning order for paths: history -> craft -> films & interviews -> criticism, then everything else. */
export const PATH_TIERS = ['B', 'C', 'S', 'A']
export const pathStage = (tier: string | null | undefined) => {
  const i = PATH_TIERS.indexOf(tier ?? '')
  return i < 0 ? PATH_TIERS.length : i
}
