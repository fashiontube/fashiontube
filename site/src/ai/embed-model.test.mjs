// The embedding profiles (embed-model.ts): request shapes (g256 as measured on the REST API 11-15), output parsing,
// read/write selection, the floor per profile and its override, the index per profile.
// embed-model.ts has only type imports, so node runs it directly. Run: node --test src/ai/embed-model.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  approxFloorOf, DEFAULT_PROFILE, embedDocuments, embedQueries, floorSource, longIndexes, parseEmbeddings, PROFILES, profileById, profileIndex, readProfile, vectorFloor,
  writeProfile,
} from './embed-model.ts'

const unit = (n, i = 0) => Array.from({ length: n }, (_, k) => (k === i ? 1 : 0))

test('defaults: g256 is the one profile and the default for both vars (model, dims, batch, index, binding); floors on exact and approximate scores', () => {
  assert.equal(DEFAULT_PROFILE, 'g256')
  assert.deepEqual(Object.keys(PROFILES), ['g256'], 'q256 is gone (its index was deleted 11-23)')
  const g = PROFILES.g256
  assert.deepEqual([g.model, g.dims, g.batch, g.floor, g.approxFloor, g.margin, g.binding, g.index, g.pricePerM],
    ['@cf/google/embeddinggemma-2', 256, 64, 0.76, 0.54, 0.02, 'VEC_G256', 'fashiontube-videos-g256', 0.0017])
  assert.equal(readProfile({}).id, 'g256')
  assert.equal(writeProfile({}).id, 'g256')
})

test('g256 requests: Google prompts added here, 256 dims asked of the server', () => {
  const p = PROFILES.g256
  assert.deepEqual(p.documentInput(['Dior SS27', '']), { input: ['title: none | text: Dior SS27', 'title: none | text: -'], dimensions: 256 })
  assert.deepEqual(p.queryInput(['山本耀司 訪談', 'y'.repeat(600)]), { input: ['task: search result | query: 山本耀司 訪談', `task: search result | query: ${'y'.repeat(500)}`], dimensions: 256 })
  // lone surrogates out (the model answers 3043 to them)
  assert.deepEqual(p.documentInput(['bad \uD83D end']).input, ['title: none | text: bad  end'])
})

test('parsing: plain arrays cut to 256 and re-normalized; gemma-2 OpenAI rows placed by index; tokens; bad replies throw', () => {
  const q = parseEmbeddings({ data: [unit(1024, 3), [3, 4, ...new Array(1022).fill(0)]], shape: [2, 1024], usage: { prompt_tokens: 7 } }, 2)
  assert.equal(q.vectors[0].length, 256)
  assert.equal(q.vectors[0][3], 1)
  assert.deepEqual(q.vectors[1].slice(0, 2), [0.6, 0.8])
  assert.equal(q.tokens, 7)
  // the shape measured 11-15: {id, object, created, model, data: [{index, object, embedding}], usage: {prompt_tokens, total_tokens}}
  const reply = { id: 'x', object: 'list', created: 1, model: '@cf/google/embeddinggemma-2',
    data: [{ index: 1, object: 'embedding', embedding: unit(256, 9) }, { index: 0, object: 'embedding', embedding: unit(256, 5) }],
    usage: { prompt_tokens: 31, total_tokens: 31 } }
  const g = PROFILES.g256.parse(reply, 2)
  assert.deepEqual([g.vectors[0][5], g.vectors[1][9], g.tokens], [1, 1, 31])
  // a server that ignored `dimensions` (768 back): still cut to 256 and normalized
  assert.equal(PROFILES.g256.parse({ data: [{ index: 0, embedding: [...new Array(255).fill(0), 2, ...new Array(512).fill(1)] }] }, 1).vectors[0][255], 1)
  assert.throws(() => PROFILES.g256.parse({ data: [{ index: 0, embedding: unit(256) }] }, 2), /expected 2 vectors/)
  assert.throws(() => PROFILES.g256.parse({ data: [{ index: 0, embedding: unit(256) }, { index: 0, embedding: unit(256) }] }, 2), /bad index/)
  assert.throws(() => parseEmbeddings({ data: [{ index: 0 }] }, 1), /not an array/)
  assert.throws(() => PROFILES.g256.parse({ data: [{ index: 0, embedding: new Array(256).fill(0) }] }, 1), /zero vector/)
})

test('calls: the profile sends its own model and input; its batch limit', async () => {
  const sent = []
  const ai = { run: async (model, input) => {
    sent.push([model, input])
    const n = input.input.length
    return { data: Array.from({ length: n }, (_, i) => ({ index: i, embedding: unit(256, i) })), usage: { prompt_tokens: n } }
  } }
  await embedQueries(ai, PROFILES.g256, ['a'])
  await embedDocuments(ai, PROFILES.g256, new Array(64).fill('d'))
  assert.deepEqual(sent.map(([m, i]) => [m, Object.keys(i).join(',')]), [
    ['@cf/google/embeddinggemma-2', 'input,dimensions'],
    ['@cf/google/embeddinggemma-2', 'input,dimensions'],
  ])
  await assert.rejects(() => embedDocuments(ai, PROFILES.g256, new Array(65).fill('d')), /at most 64/)
  assert.deepEqual(await embedQueries(ai, PROFILES.g256, []), { vectors: [], tokens: 0 })
})

test('selection: AI_EMBED_READ / AI_EMBED_WRITE pick a profile; unset, empty, unknown or the deleted q256 = g256 (never keyword-only by accident)', () => {
  assert.equal(readProfile({ AI_EMBED_READ: 'g256' }).id, 'g256')
  assert.equal(readProfile({ AI_EMBED_READ: ' G256 ' }).id, 'g256')
  for (const v of ['', 'g512', 'toString', 'q256', undefined]) {
    assert.equal(readProfile({ AI_EMBED_READ: v }).id, 'g256', String(v))
    assert.equal(writeProfile({ AI_EMBED_WRITE: v }).id, 'g256', String(v))
  }
  assert.equal(profileById('nope'), null)
  assert.equal(profileById('q256'), null)
})

test('floor: the read profile\'s own; SEARCH_VECTOR_MIN_SCORE overrides it for the read profile; the approximate floor moves with it', () => {
  assert.equal(vectorFloor({}), 0.76)
  assert.equal(vectorFloor({ AI_EMBED_READ: 'g256' }), 0.76)
  assert.deepEqual([approxFloorOf({}), approxFloorOf({}, PROFILES.g256)], [0.54, 0.54])
  assert.equal(approxFloorOf({ AI_EMBED_READ: 'g256', SEARCH_VECTOR_MIN_SCORE: '0.75' }), 0.53) // 0.54 + (0.75 − 0.76)
  assert.equal(vectorFloor({ SEARCH_VECTOR_MIN_SCORE: '0.7' }), 0.7)
  assert.equal(floorSource({ SEARCH_VECTOR_MIN_SCORE: '0.7' }), 'SEARCH_VECTOR_MIN_SCORE')
  assert.equal(floorSource({}), 'profile')
  assert.equal(vectorFloor({ SEARCH_VECTOR_MIN_SCORE: 'abc' }), 0.76)
  assert.equal(vectorFloor({ SEARCH_VECTOR_MIN_SCORE: '0' }), 0)
  // the override belongs to the read profile only: a profile that is not read (a future one during a switch) keeps its own
  const other = { ...PROFILES.g256, id: 'next', floor: 0.5, approxFloor: 0.4 }
  assert.equal(vectorFloor({ SEARCH_VECTOR_MIN_SCORE: '0.7' }, other), 0.5)
  assert.equal(floorSource({ SEARCH_VECTOR_MIN_SCORE: '0.7' }, other), 'profile')
})

test('indexes: one binding per profile; removal reaches every bound long-video index once; the old VEC binding is not read', () => {
  const VEC = { name: 'q' }
  const VEC_G256 = { name: 'g' }
  assert.equal(profileIndex({ VEC, VEC_G256 }, PROFILES.g256), VEC_G256)
  assert.equal(profileIndex({ VEC }, PROFILES.g256), undefined)
  assert.deepEqual(longIndexes({ VEC, VEC_G256 }), [VEC_G256])
  assert.deepEqual(longIndexes({ VEC }), [])
  assert.deepEqual(longIndexes({}), [])
})
