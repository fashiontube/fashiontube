// The agent's vector path with fakes (Vectorize is not available in `wrangler dev`): the query embedding under a time
// budget (qvec.ts queryVectorWithin: ok, late, capped, stretched by `until`), the hybrid search (vector.ts
// VectorizeIndex: the floor, the scores handed back, keyword hits alone when the vector is late), and the embedding
// profiles on the read side: the index and model AI_EMBED_READ picks (getIndex; unset or unknown = g256, the one profile),
// query-vector cache keys kept apart per profile, similar() with seeds in one index only, the Shorts index read only with
// g256.
// vector.ts and qvec.ts import the Worker code base (extensionless imports), so they are bundled with esbuild (a
// wrangler dependency) into memory first. Run: node --test src/ai/vector.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const out = await build({
  stdin: {
    contents: [
      "export { FtsIndex, getIndex, VectorizeIndex } from './vector.ts'",
      "export { queryVector, queryVectorWithin, qvecKeyText } from './qvec.ts'",
      "export { queryShorts, shortsQueryOn } from './shorts-index.ts'",
      "export { PROFILES } from './embed-model.ts'",
    ].join('\n'),
    resolveDir: here,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  logLevel: 'silent',
  loader: { '.json': 'json' },
})
const { FtsIndex, getIndex, VectorizeIndex, queryVector, queryVectorWithin, qvecKeyText, queryShorts, shortsQueryOn, PROFILES } = await import(
  `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`
)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const unit = (i) => Array.from({ length: 1024 }, (_, k) => (k === i ? 1 : 0))
/** Workers AI fake: the embedding comes back after `ms`. */
const fakeAi = (ms, calls = { n: 0 }) => ({
  async run() {
    calls.n++
    await sleep(ms)
    return { data: [unit(0)], usage: { prompt_tokens: 9 } }
  },
})
const fakeKv = (init = {}) => {
  const m = new Map(Object.entries(init))
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v), m }
}
const env = (o = {}) => ({ AI: fakeAi(o.aiMs ?? 10, o.calls), RL: fakeKv(o.kv) })

test('qvec: the vector within the budget; late, capped and stretched by `until`', async () => {
  const ok = await queryVectorWithin({ env: env({ aiMs: 20 }), hostname: 'x' }, 'Margiela tabi', { max: 10, timeoutMs: 300 })
  assert.equal(ok.state, 'ok')
  assert.equal(ok.v.length, 256)
  assert.equal(ok.tokens, 9)

  const t0 = Date.now()
  const late = await queryVectorWithin({ env: env({ aiMs: 400 }), hostname: 'x' }, 'Margiela tabi', { max: 10, timeoutMs: 80 })
  assert.equal(late.state, 'timeout')
  assert.ok(Date.now() - t0 < 300, 'the caller never waits for a slow embedding')

  // the web call runs anyway: the embedding may use that time (wait = max(budget, until), never past UNTIL_MAX_MS)
  const stretched = await queryVectorWithin({ env: env({ aiMs: 200 }), hostname: 'x' }, 'Margiela tabi', { max: 10, timeoutMs: 80, until: sleep(300) })
  assert.equal(stretched.state, 'ok')

  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  const calls = { n: 0 }
  const capped = await queryVectorWithin({ env: env({ kv: { [`searchvec:${day}:n`]: '5' }, calls }), hostname: 'x' }, 'Margiela tabi', { max: 5, timeoutMs: 300 })
  assert.equal(capped.state, 'cap')
  assert.equal(calls.n, 0, 'no model call past the daily cap')
})

/** D1 fake: every FTS query returns the same keyword hits. */
const fakeDb = (ids) => ({
  prepare: () => ({ bind: () => ({ all: async () => ({ results: ids.map((video_id) => ({ video_id })) }) }) }),
})
const fakeVec = (matches) => ({ query: async () => ({ matches }) })
const qv = (o) => ({ env: env(o), hostname: 'x', timeoutMs: o.timeoutMs ?? 300, max: 100, floor: 0.55 })

test('vector search: hits under the floor dropped, scores handed back; keywords alone when the embedding is late', async () => {
  const vec = fakeVec([
    { id: 'aaaaaaaaaaa', score: 0.71 },
    { id: 'bbbbbbbbbbb', score: 0.6 },
    { id: 'ccccccccccc', score: 0.5 }, // look-alike noise under 0.55
  ])
  const o = { aiMs: 10 }
  const idx = new VectorizeIndex(vec, fakeAi(10), fakeDb(['kkkkkkkkkkk', 'bbbbbbbbbbb']), PROFILES.g256, qv(o))
  const usage = { embedTokens: 0 }
  const r = await idx.search('margiela tabi boots', {}, 8, usage, { all: true })
  assert.equal(r.vector.state, 'ok')
  assert.deepEqual(Object.keys(r.scores).sort(), ['aaaaaaaaaaa', 'bbbbbbbbbbb'])
  assert.ok(!r.ids.includes('ccccccccccc'))
  assert.equal(r.ids[0], 'bbbbbbbbbbb') // in both lists: fused to the top
  assert.ok(r.ids.includes('kkkkkkkkkkk'))
  assert.equal(usage.embedTokens, 9)

  const slow = new VectorizeIndex(vec, fakeAi(10), fakeDb(['kkkkkkkkkkk']), PROFILES.g256, qv({ aiMs: 500, timeoutMs: 60 }))
  const t0 = Date.now()
  const k = await slow.search('margiela tabi boots', {}, 8, { embedTokens: 0 }, { all: true })
  assert.ok(Date.now() - t0 < 300)
  assert.equal(k.vector.state, 'timeout')
  assert.deepEqual(k.ids, ['kkkkkkkkkkk'])
  assert.equal(k.scores, undefined)
})

// ---------------------------------------------------------------- embedding profiles on the read side

/** Workers AI fake, recording [model, input]: gemma-2 (`input`) -> OpenAI rows (256); any other model -> number[][] (1024). */
const profileAi = (calls = []) => ({
  calls,
  async run(model, input) {
    calls.push([model, input])
    if (input.input) return { data: input.input.map((_, i) => ({ index: i, object: 'embedding', embedding: unit(1).slice(0, 256) })), usage: { prompt_tokens: 8 } }
    return { data: (input.queries ?? input.documents).map(() => unit(0)), usage: { prompt_tokens: 9 } }
  },
})
/** caches.default fake: a Map by request URL. */
function fakeCaches() {
  const m = new Map()
  globalThis.caches = { default: { match: async (r) => (m.has(r.url) ? new Response(m.get(r.url)) : undefined), put: async (r, res) => void m.set(r.url, await res.text()) } }
  return m
}
const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('')

test('query-vector cache: one key per profile (model, dims, query prompt); the read profile unset = g256', async () => {
  const store = fakeCaches()
  try {
    const calls = []
    const e = { AI: profileAi(calls), RL: fakeKv() }
    const g1 = await queryVector({ env: e, hostname: 'x' }, 'margiela tabi', 10) // read profile unset = g256
    await g1.writes
    // a profile of another model (the next switch) gets its own entry: never served g256's vector
    const next = { ...PROFILES.g256, id: 'next', model: '@cf/example/next-embedding', queryPrompt: 'next: ', queryInput: (q) => ({ queries: q }), parse: PROFILES.g256.parse }
    const n1 = await queryVector({ env: e, hostname: 'x', profile: next }, 'margiela tabi', 10)
    await n1.writes
    assert.deepEqual([g1.cached, n1.cached, calls.length], [false, false, 2], 'the other profile\'s vector is never served from the g256 entry')
    assert.deepEqual(calls.map(([m]) => m), ['@cf/google/embeddinggemma-2', '@cf/example/next-embedding'])
    assert.deepEqual(calls[0][1], { input: ['task: search result | query: margiela tabi'], dimensions: 256 })
    const key = `https://x/__qvec/${await sha(`@cf/google/embeddinggemma-2|256|task: search result | query: |margiela tabi`)}`
    assert.ok(store.has(key), 'g256 entries keyed by model, dims and query prompt')
    assert.equal(store.size, 2)
    assert.notEqual(qvecKeyText(next, 'a'), qvecKeyText(PROFILES.g256, 'a'))
    // cached now; an unset, a mistyped or the deleted profile's name all read g256 (never keyword-only by accident)
    for (const AI_EMBED_READ of [undefined, 'g256', 'q256', 'G265']) {
      const g2 = await queryVector({ env: { ...e, AI_EMBED_READ }, hostname: 'x' }, 'margiela tabi', 10)
      assert.deepEqual([g2.cached, calls.length, g2.v[1]], [true, 2, 1], String(AI_EMBED_READ))
    }
  } finally {
    delete globalThis.caches
  }
})

/** Vectorize fake that records which index was asked. */
const namedVec = (name, log, stored = {}) => ({
  name,
  query: async () => (log.push(name), { matches: [{ id: `${name}hit000000`.slice(0, 11), score: 0.9 }] }),
  getByIds: async (ids) => ids.filter((id) => stored[id]).map((id) => ({ id, values: stored[id] })),
})

test('getIndex: AI_EMBED_READ picks the index and the query model; the read index missing = keywords only', async () => {
  const log = []
  const calls = []
  // VEC (the deleted q256 index's binding) is bound here only to show it is never read
  const base = { AI: profileAi(calls), RL: fakeKv(), DB: fakeDb([]), VEC: namedVec('q', log), VEC_G256: namedVec('g', log) }
  for (const vars of [{}, { AI_EMBED_READ: 'g256' }, { AI_EMBED_READ: 'q256' }, { AI_EMBED_READ: 'typo' }]) {
    const g = getIndex({ ...base, ...vars }, 'fashiontube.org')
    assert.ok(g instanceof VectorizeIndex, JSON.stringify(vars))
    assert.equal(g.profile.id, 'g256')
  }
  const g = getIndex(base, 'fashiontube.org')
  await g.search('margiela tabi', {}, 8, { embedTokens: 0 })
  assert.deepEqual(log, ['g', 'g']) // each read: the approximate query and the exact one (vec-score.ts)
  assert.deepEqual(calls.map(([m]) => m), ['@cf/google/embeddinggemma-2'])
  // the read profile's index not bound: keyword retrieval, not another index
  assert.ok(getIndex({ ...base, VEC_G256: undefined }, 'fashiontube.org') instanceof FtsIndex)
  // an explicit profile (admin search-debug) whatever the read var says
  assert.equal(getIndex(base, 'fashiontube.org', undefined, PROFILES.g256).profile.id, 'g256')
  // the agent's options carry the read profile's floor
  const a = getIndex({ ...base, AI_EMBED_READ: 'g256' }, 'fashiontube.org', {})
  const hits = await a.search('margiela tabi', {}, 8, { embedTokens: 0 })
  assert.deepEqual(Object.values(hits.scores), [0.9]) // 0.9 clears 0.73
})

test('similar: seeds only the read index holds; none of them there = [] (recommend then picks by taste alone)', async () => {
  const log = []
  const v = unit(2).slice(0, 256)
  const vec = namedVec('q', log, { aaaaaaaaaaa: v })
  const idx = new VectorizeIndex(vec, profileAi(), fakeDb([]), PROFILES.g256)
  assert.deepEqual(await idx.similar(['zzzzzzzzzzz'], {}, 12), []) // a new video embedded only into the other index
  assert.equal(log.length, 0)
  assert.deepEqual(await idx.similar(['zzzzzzzzzzz', 'aaaaaaaaaaa'], {}, 12), ['qhit000000'])
})

test('Shorts index: queried while the read profile is g256 (its vectors are g256: the default); never with AI_VECTOR off or unbound', async () => {
  const asked = []
  const VEC_SHORTS = { query: async (v, o) => (asked.push(o.topK), { matches: [{ id: 'S1sssssssss', score: 0.8 }] }) }
  const v = unit(0).slice(0, 256)
  assert.deepEqual(await queryShorts({}, v, 24), [])
  assert.deepEqual(await queryShorts({ VEC_SHORTS, AI_EMBED_READ: 'g256', AI_VECTOR: 'off' }, v, 24), [])
  assert.equal(asked.length, 0)
  assert.equal(shortsQueryOn({ VEC_SHORTS }), true, 'unset = g256')
  assert.deepEqual(await queryShorts({ VEC_SHORTS, AI_EMBED_READ: 'g256' }, v, 24), [{ id: 'S1sssssssss', score: 0.8 }])
  assert.deepEqual(asked, [24, 50]) // approximate topK n, exact topK 50 (vec-score.ts)
})

test('agent search: exact cosine decides the floor; a late exact stage falls back to the approximate order and floor', async () => {
  const at = (c) => [c, Math.sqrt(1 - c * c), ...new Array(254).fill(0)]
  // Vectorize's approximate scores sit ~0.2 under the true cosine on g256 (production 11-15)
  const docs = { aaaaaaaaaaa: [0.82, 0.62], bbbbbbbbbbb: [0.7, 0.5] } // [true cosine, approximate score]
  const vec = (exactMs = 0) => ({
    query: async (v, q) => {
      if (q.returnValues) {
        await sleep(exactMs)
        return { matches: Object.entries(docs).map(([id, [c]]) => ({ id, score: c, values: at(c) })) }
      }
      return { matches: Object.entries(docs).map(([id, [, a]]) => ({ id, score: a })) }
    },
  })
  const ai = { run: async () => ({ data: [{ index: 0, embedding: at(1) }] }) }
  const o = { env: env({}), hostname: 'x', timeoutMs: 300, max: 100, floor: 0.73 }
  o.env.AI = ai
  const exact = await new VectorizeIndex(vec(), ai, fakeDb([]), PROFILES.g256, o, 1000).search('margiela tabi', {}, 8, { embedTokens: 0 })
  assert.equal(exact.vector.stage, 'exact')
  assert.deepEqual(Object.keys(exact.scores), ['aaaaaaaaaaa']) // 0.82 ≥ 0.73; the approximate 0.62 alone would have dropped it
  const late = await new VectorizeIndex(vec(300), ai, fakeDb([]), PROFILES.g256, o, 40).search('margiela tabi', {}, 8, { embedTokens: 0 })
  assert.equal(late.vector.stage, 'approx')
  // 0.62 + (0.76 − 0.54) = 0.84 kept; 0.5 + 0.22 = 0.72 dropped (0.5 < the approximate floor 0.54)
  assert.deepEqual(Object.keys(late.scores), ['aaaaaaaaaaa'])
  assert.ok(Math.abs(late.scores.aaaaaaaaaaa - 0.84) < 1e-9)
})
