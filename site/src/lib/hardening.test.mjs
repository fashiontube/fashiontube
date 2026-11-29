// Launch review 2026-11-21: bounded reads and the edge cache in front of them.
//   - For You reads a bounded slice of a large name's links, a whole small one (db.forYou),
//   - /api/foryou is kept at the edge by its normalized arguments,
// D1 is faked with node:sqlite (migrations/ applied to an in-memory database), KV with a Map, the edge cache
// (caches.default) with a Map; the Worker is bundled with esbuild first, as src/lib/home-page.test.mjs does.
// Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { fakeD1 as usersD1 } from '../account/test-world.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const out = await build({
  stdin: {
    contents: [
      "export { default as app, refreshHome } from '../index.tsx'",
      "export * as q from './db.ts'",
      "export * as ek from './edge-key.ts'",
      "export * as rate from './rate.ts'",
      "export * as guard from '../ai/guard.ts'",
      "export * as bh from './behavior.ts'",
      "export * as auth from '../account/auth.ts'",
      "export * as homePick from './home-pick.ts'",
      "export { langMiddleware } from '../middleware/lang.ts'",
      "export { Hono } from 'hono'",
      "export { ftsRowid } from '../ingest/label.ts'",
    ].join('\n'),
    resolveDir: here,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  jsx: 'automatic',
  jsxImportSource: 'hono/jsx',
  logLevel: 'silent',
  loader: { '.json': 'json' },
})
const M = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)
const { q, ek } = M

// ---------------------------------------------------------------- the edge cache, faked
const edgeStore = new Map()
globalThis.caches = {
  default: {
    async match(req) {
      const e = edgeStore.get(typeof req === 'string' ? req : req.url)
      return e ? new Response(e.body, { status: e.status, headers: e.headers }) : undefined
    },
    async put(req, res) {
      edgeStore.set(typeof req === 'string' ? req : req.url, { body: await res.arrayBuffer(), status: res.status, headers: [...res.headers] })
    },
  },
}

const HOUR = 3_600_000
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const CH = (i) => `UC${String(i).padStart(22, '0')}`
/** 11-character ids spread over the id alphabet (the primary key order of video_entities). */
const ALPHA = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz'
const VID = (i) => `${ALPHA[(i * 7) % 64]}${ALPHA[(i * 13) % 64]}${String(i).padStart(9, '0')}`

/** 3 channels; 1,200 long videos, one an hour back from now; "big" tags all of them, "small" 30 of them. */
function seed(db) {
  db.exec(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score) VALUES ('${CH(0)}', '@a', 'A', 'K', 0, 80), ('${CH(1)}', '@b', 'B', 'P', 0, 70), ('${CH(2)}', '@c', 'C', 'D', 1, 60)`)
  const v = db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, content_type, is_short, channel_only, live_status)
    VALUES (?,?,?,?,600,'K',0,'runway',0,0,'none')`)
  const link = db.prepare(`INSERT INTO video_entities (slug, video_id) VALUES (?, ?)`)
  for (let i = 0; i < 1200; i++) {
    v.run(VID(i), CH(i % 3), `Video ${i}`, iso(Date.now() - i * HOUR))
    link.run('big', VID(i))
    if (i % 40 === 0) link.run('small', VID(i))
  }
  db.exec(`INSERT INTO entities (slug, type, name, count) VALUES ('big', 'item', 'Big', 1200), ('small', 'house', 'Small', 30)`)
}

function world() {
  const db = new DatabaseSync(':memory:')
  const dir = join(here, '..', '..', 'migrations')
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) db.exec(readFileSync(join(dir, f), 'utf8'))
  seed(db)
  const counts = { statements: 0 }
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => (counts.statements++, { results: db.prepare(sql).all(...args).map((r) => ({ ...r })), success: true }),
    first: async (col) => {
      counts.statements++
      const r = db.prepare(sql).get(...args)
      return r ? (col ? r[col] : { ...r }) : null
    },
    run: async () => (counts.statements++, db.prepare(sql).run(...args), { success: true }),
  })
  const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) }
  const kv = new Map()
  const RL = {
    get: async (k, type) => (kv.has(k) ? (type === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
    put: async (k, val) => void kv.set(k, val),
    keys: () => [...kv.keys()],
  }
  const ASSETS = { fetch: async () => new Response('', { status: 404 }) }
  return { env: { DB, RL, ASSETS, AI_PROVIDER: 'mock' }, db, counts }
}

async function get(env, path, init = {}) {
  const pending = []
  const ctx = { waitUntil: (p) => void pending.push(p), passThroughOnException() {} }
  const res = await M.app.fetch(new Request(`https://fashiontube.org${path}`, init), env, ctx)
  await Promise.all(pending)
  return res
}
/** A streamed answer: its body is read while the work behind it runs (that work writes into it). */
async function stream(env, path, init = {}) {
  const pending = []
  const ctx = { waitUntil: (p) => void pending.push(p), passThroughOnException() {} }
  const res = await M.app.fetch(new Request(`https://fashiontube.org${path}`, init), env, ctx)
  const text = await res.text()
  await Promise.all(pending)
  return { res, text }
}

// ---------------------------------------------------------------- A: For You

test('A: a large name is read as a bounded slice of its links; a small one whole, newest first', async () => {
  const { db, env } = world()
  const run = async (slug, start) => (await q.forYouNameStmt(env.DB, slug, start).all()).results
  const small = await run('small', 'M')
  const newestSmall = db.prepare(`SELECT v.video_id FROM video_entities ve JOIN videos v ON v.video_id = ve.video_id WHERE ve.slug = 'small' ORDER BY v.published_at DESC LIMIT 24`).all().map((r) => r.video_id)
  assert.deepEqual(small.map((r) => r.video_id), newestSmall, 'a small name: every link read, wrapping around the start')
  const big = await run('big', 'M')
  assert.equal(big.length, 24)
  // the slice: at most FORYOU_LINKS links in key order from the start, then from the beginning
  const links = db.prepare(`SELECT video_id FROM video_entities WHERE slug = 'big' ORDER BY video_id`).all().map((r) => r.video_id)
  const from = links.filter((id) => id >= 'M')
  const slice = new Set([...from, ...links.filter((id) => id < 'M')].slice(0, q.FORYOU_LINKS))
  assert.equal(q.FORYOU_LINKS, 500)
  assert.ok(big.every((r) => slice.has(r.video_id)), 'only links inside the slice')
  const inSliceNewest = db
    .prepare(`SELECT video_id FROM videos WHERE video_id IN (SELECT value FROM json_each(?)) ORDER BY published_at DESC LIMIT 24`)
    .all(JSON.stringify([...slice]))
    .map((r) => r.video_id)
  assert.deepEqual(big.map((r) => r.video_id), inSliceNewest, 'the newest videos of the slice')
  // the start moves with the day and the name, and stays put within a day
  assert.equal(q.forYouSliceStart('big', '2026-11-21'), q.forYouSliceStart('big', '2026-11-21'))
  const starts = new Set(['2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25'].map((d) => q.forYouSliceStart('big', d)))
  assert.ok(starts.size > 1)
})

test('A: /api/foryou answers from the edge the second time, also when the same arguments are written differently', async () => {
  edgeStore.clear()
  const { env, counts } = world()
  const first = await get(env, `/api/foryou?channels=${CH(0)}:2.00&entities=big:1.00,small:2`)
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('x-cache'), 'MISS')
  const body = await first.json()
  assert.ok(body.videos.length > 0)
  const after = counts.statements
  const again = await get(env, `/api/foryou?entities=big:1,small:2&channels=${CH(0)}:2&utm_source=x`)
  assert.equal(again.headers.get('x-cache'), 'HIT')
  assert.deepEqual(await again.json(), body)
  assert.equal(counts.statements, after, 'no D1 work for the second call')
  // card markup is per language: another language is another entry
  const html = await get(env, `/api/foryou?channels=${CH(0)}:2&entities=big:1,small:2&format=html`, { headers: { cookie: 'lang=en' } })
  assert.equal(html.headers.get('x-cache'), 'MISS')
  assert.equal((await get(env, `/api/foryou?channels=${CH(0)}:2&entities=big:1,small:2&format=html`, { headers: { cookie: 'lang=en' } })).headers.get('x-cache'), 'HIT')
  assert.equal((await get(env, `/api/foryou?channels=${CH(0)}:2&entities=big:1,small:2&format=html`, { headers: { cookie: 'lang=fr' } })).headers.get('x-cache'), 'MISS')
})

// ---------------------------------------------------------------- B1, B2: the page cache's key, HEAD

test('B1: a page with tracking or made-up parameters is the same cache entry as without them', async () => {
  edgeStore.clear()
  const { env, counts } = world()
  const first = await get(env, '/t/K?fbclid=abc123&utm_source=ig')
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('x-cache'), 'MISS')
  const html = await first.text()
  assert.ok(!html.includes('fbclid') && !html.includes('utm_source'), 'the kept copy carries none of the tracking parameters')
  const n = counts.statements
  for (const path of ['/t/K', '/t/K?x=1', '/t/K?ref=hn&gclid=1', '/t/K?page=1', '/t/K?view=videos']) {
    const res = await get(env, path)
    assert.equal(res.headers.get('x-cache'), 'HIT', path)
    assert.equal(await res.text(), html, path)
  }
  assert.equal(counts.statements, n, 'no D1 work for any of them')
  // a parameter the page reads is its own entry
  assert.equal((await get(env, '/t/K?view=channels')).headers.get('x-cache'), 'MISS')
  assert.equal((await get(env, '/t/K?view=channels&utm_medium=x')).headers.get('x-cache'), 'HIT')
  // keys: the route's parameters only, in a fixed order, normalized
  assert.equal(ek.keptSearch('/search', new URLSearchParams('utm_source=x&page=2&q=%20dior%20&tier=k&sort=old&date=week')), '?q=dior&tier=K&date=week&page=2')
  assert.equal(ek.keptSearch('/v/abcdefghijk', new URLSearchParams('t=30&fbclid=1')), '')
  assert.equal(ek.keptSearch('/shorts/abcdefghijk', new URLSearchParams(`c=${CH(1)}&si=x`)), `?c=${CH(1)}`)
})

test('B2: HEAD is answered from the edge copy like GET, without a body', async () => {
  edgeStore.clear()
  const { env, counts } = world()
  const head = await get(env, '/t/P', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('x-cache'), 'MISS')
  assert.equal((await head.arrayBuffer()).byteLength, 0)
  const n = counts.statements
  const again = await get(env, '/t/P', { method: 'HEAD' })
  assert.equal(again.headers.get('x-cache'), 'HIT')
  assert.equal((await again.arrayBuffer()).byteLength, 0)
  const page = await get(env, '/t/P')
  assert.equal(page.headers.get('x-cache'), 'HIT', 'the copy a HEAD made serves GET')
  assert.ok((await page.text()).startsWith('<!doctype html>'))
  assert.equal(counts.statements, n)
})

// ---------------------------------------------------------------- B3, B4: entity types, page depth

test('B3: an invented or foreign ?type= on an entity page makes no new KV entry and no new edge copy', async () => {
  edgeStore.clear()
  const { env, counts } = world()
  const plain = await get(env, '/e/big')
  assert.equal(plain.status, 200)
  const n = counts.statements
  // not a kind of name at all: the same edge copy
  for (const path of ['/e/big?type=zzzz', '/e/big?type=aa_bb_cc', '/e/big?fmt=nonsense']) assert.equal((await get(env, path)).headers.get('x-cache'), 'HIT', path)
  assert.equal(counts.statements, n)
  // a kind of name this one does not have: rendered as the plain page, from the same KV data (no heavy read)
  const other = await get(env, '/e/big?type=technique')
  assert.equal(other.status, 200)
  const stored = [...(await Promise.resolve(env.RL.keys()))]
  assert.deepEqual(stored.filter((k) => k.startsWith('ep:')), ['ep:v2:big:'], 'one KV entry: the plain page\'s')
  // the type it has is read
  assert.equal(ek.entityTypeParam('item', ['item']), 'item')
  assert.equal(ek.entityTypeParam('house', ['item']), undefined)
  assert.equal(ek.entityTypeParam('zzzz'), undefined)
  assert.equal(ek.formatParam('runway'), 'runway')
  assert.equal(ek.formatParam('x-y'), undefined)
})

test('B4: a page number past the deepest page is the deepest page, which offers no "next"', async () => {
  edgeStore.clear()
  const { env } = world()
  assert.equal(ek.MAX_PAGE, 50)
  assert.equal(ek.keptSearch('/t/K', new URLSearchParams('page=500')), '?page=50')
  assert.equal(ek.keptSearch('/s/runway', new URLSearchParams('page=99999')), '?page=50')
  assert.equal(ek.keptSearch('/e/big', new URLSearchParams('page=201')), '?page=50')
  assert.equal(ek.keptSearch('/search', new URLSearchParams('q=a&page=51')), '?q=a&page=50')
  assert.equal(ek.keptSearch('/c/@a', new URLSearchParams('page=1000')), '?page=100')
  assert.equal(ek.keptSearch('/t/K', new URLSearchParams('page=abc')), '')
  const deep = await get(env, '/t/K?page=50')
  assert.equal(deep.headers.get('x-cache'), 'MISS')
  assert.equal((await get(env, '/t/K?page=500')).headers.get('x-cache'), 'HIT', 'page 500 is page 50')
  // the 1,200 videos fill 50 pages of 24 exactly: page 50 is full but offers no next
  const html = await (await get(env, '/t/K?page=50')).text()
  assert.ok(!html.includes('rel="next"'))
  assert.ok(html.includes('rel="prev"'))
  assert.ok((await (await get(env, '/t/K?page=2')).text()).includes('rel="next"'))
})

// ---------------------------------------------------------------- B5: a board passes the browser check

test('B5: POST /api/lab for a season board needs the Turnstile token like every uncached answer (no free answer counted)', async () => {
  const { env } = world()
  const post = (e, body) => get(e, '/api/lab', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const board = { q: 'Small shows season by season 2023-2026', lang: 'en', shape: 'board' }
  const checked = { ...env, TURNSTILE_SECRET: 'x', TURNSTILE_SITE_KEY: 'site-key' }
  const refused = await post(checked, board)
  assert.equal(refused.status, 403)
  assert.equal((await refused.json()).error, 'turnstile_required')
  // verification off (local development): the board streams, and nothing was counted against the free answers
  const ok = await stream(env, '/api/lab', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(board) })
  assert.equal(ok.res.status, 200)
  const lines = ok.text.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
  const shape = lines.find((l) => l.t === 'shape')
  assert.equal(shape?.shape, 'board')
  assert.ok(![...(await Promise.resolve(env.RL.keys()))].some((k) => k.startsWith('ai:')), 'no quota counter written')
})

// ---------------------------------------------------------------- B6: per-visitor limits on what misses the cache

/** The Workers Rate Limiting binding, faked: one window, `units` per key (what wrangler.jsonc configures). */
function fakeRate(units = M.rate.RATE_UNITS) {
  const counts = new Map()
  return {
    counts,
    async limit({ key, delta = 1 }) {
      const n = (counts.get(key) ?? 0) + delta
      if (n > units) return { success: false }
      counts.set(key, n)
      return { success: true }
    },
  }
}
const from = (ip, extra = {}) => ({ ...extra, headers: { 'cf-connecting-ip': ip, ...(extra.headers ?? {}) } })

test('B6: classes, weights and what is never limited', () => {
  const { rateClasses, deltaFor, rateLimitOf } = M.rate
  const sp = (s) => new URLSearchParams(s)
  assert.deepEqual(rateClasses('GET', '/search', sp('q=dior'), []), ['search', 'pages'])
  assert.deepEqual(rateClasses('GET', '/search', sp(''), []), ['pages'])
  assert.deepEqual(rateClasses('GET', '/api/search/semantic', sp('q=x'), []), ['search', 'pages'])
  assert.deepEqual(rateClasses('GET', '/api/foryou', sp(''), []), ['heavy', 'pages'])
  assert.deepEqual(rateClasses('POST', '/api/lab', sp(''), []), ['heavy', 'pages'])
  assert.deepEqual(rateClasses('GET', '/e/chanel', sp('sort=new'), [['sort', 'new']]), ['heavy', 'pages'])
  assert.deepEqual(rateClasses('GET', '/e/chanel', sp('fbclid=1'), []), ['pages'])
  assert.deepEqual(rateClasses('GET', '/v/abcdefghijk', sp(''), []), ['pages'])
  for (const [m, path] of [['POST', '/mcp'], ['POST', '/mcp/'], ['GET', '/api/v1/search'], ['GET', '/api/v1/videos/abcdefghijk'], ['POST', '/api/b'], ['GET', '/api/me'],
    ['POST', '/api/auth/start'], ['POST', '/admin/ingest'], ['OPTIONS', '/api/foryou'],
  ])
    assert.deepEqual(rateClasses(m, path, sp(''), []), [], `${m} ${path}`)
  assert.equal(deltaFor(60), 100)
  assert.equal(Math.floor(M.rate.RATE_UNITS / deltaFor(180)) >= 180, true, 'never lower than asked')
  assert.equal(deltaFor(0), 0)
  assert.equal(rateLimitOf({}, 'pages'), 180)
  assert.equal(rateLimitOf({ RATE_SEARCH_PER_MIN: '0' }, 'search'), 0)
  assert.equal(rateLimitOf({ RATE_HEAVY_PER_MIN: '120' }, 'heavy'), 120)
  assert.equal(rateLimitOf({}, 'beacon'), 30, 'the beacon class (counted in its own route, never by rateClasses)')
  assert.equal(deltaFor(rateLimitOf({}, 'beacon')), 200)
})

test('B6: a script over the limit gets 429 with Retry-After; cached pages and other visitors are untouched', async () => {
  edgeStore.clear()
  const { env } = world()
  const RATE = fakeRate()
  const e = { ...env, RATE }
  // 60 different For You requests a minute pass, the 61st is refused (JSON, in the visitor's language, not stored)
  for (let i = 0; i < 60; i++) assert.equal((await get(e, `/api/foryou?entities=big:${i + 1}`, from('203.0.113.9'))).status, 200, `request ${i + 1}`)
  const refused = await get(e, '/api/foryou?entities=big:99', from('203.0.113.9', { headers: { cookie: 'lang=fr' } }))
  assert.equal(refused.status, 429)
  assert.equal(refused.headers.get('retry-after'), '60')
  assert.match(refused.headers.get('cache-control') ?? '', /no-store/)
  const body = await refused.json()
  assert.equal(body.error, 'rate_limited')
  assert.equal(body.scope, 'heavy')
  assert.match(body.message, /minute/, 'French text from the sign-in form: "… dans 1 minute."')
  // the answer already kept at the edge still comes (a hit never counts)
  assert.equal((await get(e, '/api/foryou?entities=big:1', from('203.0.113.9'))).headers.get('x-cache'), 'HIT')
  // another visitor is not affected
  assert.equal((await get(e, '/api/foryou?entities=big:99', from('198.51.100.7'))).status, 200)
  // IPv6: one /64 is one visitor
  const v6 = fakeRate()
  const e6 = { ...env, RATE: v6 }
  for (let i = 0; i < 60; i++) await get(e6, `/api/foryou?entities=small:${i + 1}`, from(`2001:db8:1:2::${(i % 9) + 1}`))
  assert.equal((await get(e6, '/api/foryou?entities=small:77', from('2001:db8:1:2:ffff::1'))).status, 429)
})

test('B6: pages: a cached page never counts; past the limit a page answers 429 in the visitor\'s language, or its kept copy', async () => {
  edgeStore.clear()
  const { env } = world()
  const RATE = fakeRate()
  const e = { ...env, RATE }
  await get(e, '/t/K', from('203.0.113.20'))
  for (let i = 0; i < 300; i++) assert.equal((await get(e, '/t/K?utm_source=x', from('203.0.113.20'))).status, 200)
  assert.ok((RATE.counts.get('pages:203.0.113.20') ?? 0) <= M.rate.deltaFor(180), 'only the first request (a miss) counted')
  // 179 more misses fit, then the visitor is over
  for (let i = 2; i <= 50; i++) await get(e, `/t/K?page=${i}`, from('203.0.113.20'))
  for (let i = 2; i <= 50; i++) await get(e, `/s/runway?page=${i}`, from('203.0.113.20'))
  for (let i = 2; i <= 50; i++) await get(e, `/t/P?page=${i}`, from('203.0.113.20'))
  for (let i = 2; i <= 34; i++) await get(e, `/t/D?page=${i}`, from('203.0.113.20'))
  const page = await get(e, '/t/D?page=40', from('203.0.113.20', { headers: { cookie: 'lang=de' } }))
  assert.equal(page.status, 429)
  assert.equal(page.headers.get('retry-after'), '60')
  const html = await page.text()
  assert.match(html, /^<!doctype html><html lang="de"/)
  assert.match(html, /Minute/)
  assert.match(html, /noindex/)
  assert.ok(!edgeStore.has([...edgeStore.keys()].find((k) => k.includes('/t/D?page=40')) ?? '-'), 'a 429 is never stored')
})

// ---------------------------------------------------------------- C1, C2: the free money fence holds under a burst

/** A D1 database from node:sqlite with the given migrations directory applied (statements run one at a time, as D1). */
function sqliteD1(dirName) {
  const db = new DatabaseSync(':memory:')
  const dir = join(here, '..', '..', dirName)
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) db.exec(readFileSync(join(dir, f), 'utf8'))
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args).map((r) => ({ ...r })), success: true }),
    first: async (col) => {
      const r = db.prepare(sql).get(...args)
      return r ? (col ? r[col] : { ...r }) : null
    },
    run: async () => (db.prepare(sql).run(...args), { success: true }),
  })
  return { db, d1: { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) } }
}

/** A stand-in for an AI route: the quota check, a model call that takes a moment and spends `tokens`, then commit. */
function quotaApp() {
  const app = new M.Hono()
  app.use('*', M.langMiddleware)
  app.post('/model/:ep', async (c) => {
    const t = await M.guard.checkQuota(c, c.req.param('ep'))
    if (t instanceof Response) return t
    await new Promise((r) => setTimeout(r, 5))
    t.commit(Number(c.req.query('tokens') ?? 1000))
    return c.json({ ok: true })
  })
  return app
}
async function burst(app, env, n, path) {
  const pending = []
  const ex = { waitUntil: (p) => void pending.push(Promise.resolve(p).catch(() => undefined)), passThroughOnException() {} }
  const res = await Promise.all(
    Array.from({ length: n }, (_, i) => app.request(`https://fashiontube.org${path}`, { method: 'POST', headers: { 'cf-connecting-ip': `198.18.${Math.floor(i / 200)}.${(i % 200) + 1}` } }, env, ex)),
  )
  await Promise.all(pending)
  return Promise.all(res.map(async (r) => ({ status: r.status, body: r.status === 200 ? null : await r.json() })))
}
function quotaEnv(vars = {}) {
  const { db, d1 } = sqliteD1('migrations-users')
  const kv = new Map()
  const RL = { get: async (k) => (kv.has(k) ? kv.get(k) : null), put: async (k, v) => void kv.set(k, String(v)) }
  return { db, env: { USERS: d1, RL, ...vars } }
}
const sumN = (db, key) => db.prepare('SELECT n FROM auth_limits WHERE key = ?').get(key)?.n ?? 0

test('C2: 90 free answers at once against a budget of 40,000 tokens: only what fits passes, and the count adds up', async () => {
  const { db, env } = quotaEnv({ AI_DAILY_TOKEN_BUDGET: '40000', AI_LIMIT_ASK_GLOBAL: '1000' })
  const out = await burst(quotaApp(), env, 90, '/model/ask?tokens=8000')
  const ok = out.filter((r) => r.status === 200).length
  assert.equal(ok, 5, '5 × 8,000 reserved = the budget (in KV every one of them read 0 and passed)')
  assert.ok(out.filter((r) => r.status === 429).every((r) => r.body.scope === 'budget'))
  assert.equal(sumN(db, 'q:t:free:answers'), 40000)
  // the endpoint's day count: one per answer that passed
  assert.equal(sumN(db, 'q:g:ask'), 5)
})

test('C2: a site-wide cap per endpoint holds under a burst; a call that made no answer gives its count back', async () => {
  const { db, env } = quotaEnv({ AI_LIMIT_ASK_VIDEO_GLOBAL: '10', AI_LIMIT_ASK_VIDEO_IP: '5' })
  const out = await burst(quotaApp(), env, 40, '/model/ask_video?tokens=500')
  assert.equal(out.filter((r) => r.status === 200).length, 10)
  assert.ok(out.filter((r) => r.status === 429).every((r) => r.body.scope === 'global'))
  // the reservation was settled to what was spent
  assert.equal(sumN(db, 'q:t:free:answers'), 10 * 500)
  // release: nothing counted
  const app = new M.Hono()
  app.post('/r', async (c) => {
    const t = await M.guard.checkQuota(c, 'summary')
    if (t instanceof Response) return t
    t.release()
    return c.json({ ok: true })
  })
  const pending = []
  const ex = { waitUntil: (p) => void pending.push(p), passThroughOnException() {} }
  assert.equal((await app.request('https://fashiontube.org/r', { method: 'POST', headers: { 'cf-connecting-ip': '198.18.9.9' } }, env, ex)).status, 200)
  await Promise.all(pending)
  assert.equal(sumN(db, 'q:g:summary'), 0)
})

test('C1: translations draw on their own budget: they cannot empty the answers, and when theirs is used up only they stop', async () => {
  const { db, env } = quotaEnv({ AI_DAILY_TOKEN_BUDGET: '100000', AI_TRANSLATE_DAILY_TOKEN_BUDGET: '120000', AI_LIMIT_TRANSLATE_IP: '50', AI_LIMIT_TRANSLATE_GLOBAL: '50' })
  const tr = await burst(quotaApp(), env, 10, '/model/translate?tokens=40000')
  assert.equal(tr.filter((r) => r.status === 200).length, 3, '3 × 40,000 reserved = the translation budget')
  const stop = tr.find((r) => r.status === 429)
  assert.equal(stop.body.scope, 'global', 'worded as this endpoint being paused, not every answer')
  assert.equal(sumN(db, 'q:t:free:translate'), 120000)
  assert.equal(sumN(db, 'q:t:free:answers'), 0, 'the answers budget is untouched')
  const ans = await burst(quotaApp(), env, 3, '/model/ask?tokens=2000')
  assert.ok(ans.every((r) => r.status === 200))
  // defaults: the per-endpoint caps were lowered
  assert.deepEqual(M.guard.DEFAULT_LIMITS.translate, { ip: 3, global: 10 })
  assert.equal(M.guard.DEFAULT_TRANSLATE_TOKEN_BUDGET, 500000)
})

// ---------------------------------------------------------------- C4: a stale home page value is refreshed once a minute

test('C4: while D1 refuses work, a stale home value is refreshed at most once a minute, not by every edge miss', async () => {
  edgeStore.clear()
  const { env } = world()
  // a value stored 20 minutes ago (fresh for 10): the cron has been failing
  const stale = { rows: [[], [], [], [], [], [], [], [], [], []], tail: [], covers: {}, tierCounts: { K: 1 }, houses: [], designers: [], topics: [] }
  await env.RL.put('home:v1', JSON.stringify({ at: Date.now() - 20 * 60_000, v: stale }))
  let batches = 0
  const DB = { ...env.DB, prepare: env.DB.prepare, batch: async () => (batches++, Promise.reject(new Error('D1_ERROR: D1 DB is overloaded'))) }
  const e = { ...env, DB }
  // eleven languages = eleven edge misses
  for (const lang of ['en', 'fr', 'de', 'ja', 'ko', 'zh', 'zh-Hant', 'es', 'it', 'pt', 'ar']) {
    const res = await get(e, '/', { headers: { cookie: `lang=${lang}` } })
    assert.equal(res.status, 200, lang)
  }
  // one loadHome is two batches (the shelves, the tier covers); without the spacing it was one loadHome per miss (22)
  assert.equal(batches, 2, 'one refresh tried, the others served the stored value without touching D1')
})

// ---------------------------------------------------------------- D1: one beacon is small

test('D1: a beacon keeps what a real page sends and at most 4 watched videos and 10 clicks', () => {
  const w = (v, extra = {}) => ({ t: 'w', v, play: 1, s: 20, end: 0, sw: [0], sr: [], ss: [], ...extra })
  const ids = Array.from({ length: 30 }, (_, i) => `vid${String(i).padStart(8, '0')}`)
  // the Shorts player: three Shorts watched (a beacon every third), plus a chip click
  const real = { e: [w(ids[0]), w(ids[1]), w(ids[2]), { t: 'c', src: 'chip', k: 'chanel', target: ids[2], pos: 0 }] }
  assert.equal(M.bh.parseBeacon(JSON.stringify(real)).length, 4)
  // the watch page: one video, sent again later with more seconds (merged by the writer)
  assert.equal(M.bh.parseBeacon(JSON.stringify({ e: [w(ids[0]), w(ids[0], { play: 0, s: 30, sw: [1] })] })).length, 2)
  // a forged beacon: 30 videos and 30 clicks
  const forged = { e: [...ids.map((v) => w(v)), ...ids.map((v) => ({ t: 'c', src: 'search', k: 'dior', target: v, pos: 1 }))] }
  const got = M.bh.parseBeacon(JSON.stringify(forged))
  assert.ok(got.length <= 20, 'at most 20 events read')
  assert.ok(got.filter((e) => e.t === 'w').length <= M.bh.MAX_WATCH_VIDEOS)
  const mixed = { e: ids.slice(0, 10).flatMap((v) => [{ t: 'c', src: 'search', k: 'dior', target: v, pos: 1 }, w(v)]) }
  const m = M.bh.parseBeacon(JSON.stringify(mixed))
  assert.equal(m.filter((e) => e.t === 'w').length, 4)
  assert.equal(m.filter((e) => e.t === 'c').length, 10)
  // events of a video already taken still count
  const again = { e: [w(ids[0]), w(ids[1]), w(ids[2]), w(ids[3]), w(ids[4]), w(ids[0], { play: 0, s: 5, end: 1 })] }
  const a = M.bh.parseBeacon(JSON.stringify(again))
  assert.deepEqual(a.map((e) => e.v), [ids[0], ids[1], ids[2], ids[3], ids[0]])
})

test('D1: POST /api/b reads at most 16 KB, also without a length, and still records one real play', async () => {
  const { env, db } = world()
  db.exec(`UPDATE videos SET mfk = 0 WHERE video_id = '${VID(1)}'`)
  const ua = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', 'content-type': 'text/plain;charset=UTF-8', 'cf-connecting-ip': '127.0.0.9' }
  const body = JSON.stringify({ e: [{ t: 'w', v: VID(1), play: 1, s: 12, end: 0, sw: [0], sr: [], ss: [] }] })
  assert.equal((await get(env, '/api/b', { method: 'POST', headers: ua, body })).status, 204)
  assert.equal(db.prepare(`SELECT plays FROM bh_video_day WHERE video_id = ?`).get(VID(1))?.plays, 1, 'the play is recorded')
  // a chunked body over the cap: nothing read past it, nothing written
  const big = new ReadableStream({
    start(ctl) {
      for (let i = 0; i < 40; i++) ctl.enqueue(new TextEncoder().encode('x'.repeat(1024)))
      ctl.close()
    },
  })
  assert.equal((await get(env, '/api/b', { method: 'POST', headers: ua, body: big, duplex: 'half' })).status, 204)
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM bh_video_day`).get().n, 1)
})


// ---------------------------------------------------------------- D3: one origin

test('D3: GET and HEAD on another host (workers.dev) answer 301 to the same path on fashiontube.org; local hosts do not', async () => {
  const { env } = world()
  const e = { ...env, CANONICAL_HOST: 'fashiontube.org' }
  const ctx = { waitUntil() {}, passThroughOnException() {} }
  const at = (url, init = {}) => M.app.fetch(new Request(url, init), e, ctx)
  const r = await at('https://fashiontube.example.workers.dev/e/big?sort=new&fbclid=1')
  assert.equal(r.status, 301)
  assert.equal(r.headers.get('location'), 'https://fashiontube.org/e/big?sort=new&fbclid=1')
  assert.equal((await at('https://fashiontube.example.workers.dev/account', { method: 'HEAD' })).status, 301)
  // a path that starts with two slashes stays a path on fashiontube.org (it used to resolve to another host: an open redirect)
  for (const path of ['//evil.example/x?y=1', '//evil.example', '/\\evil.example/', '///evil.example/']) {
    const loc = (await at(`https://fashiontube.example.workers.dev${path}`)).headers.get('location') ?? ''
    assert.equal(new URL(loc).host, 'fashiontube.org', `${path} -> ${loc}`)
  }
  // other methods are left alone (a form or another site already posting there)
  assert.notEqual((await at('https://fashiontube.example.workers.dev/api/b', { method: 'POST', body: '{}' })).status, 301)
  // the site itself, local development, and the switch off
  assert.equal((await at('https://fashiontube.org/about')).status, 200)
  assert.equal((await at('http://localhost:8787/about')).status, 200)
  assert.equal((await at('http://127.0.0.1:8787/about')).status, 200)
  assert.equal((await M.app.fetch(new Request('https://fashiontube.example.workers.dev/about'), { ...env, CANONICAL_HOST: '' }, ctx)).status, 200)
})

// ---------------------------------------------------------------- D4: not in another site's frame

test('D4: every page says frame-ancestors \'self\' and X-Frame-Options; /account keeps \'none\' and DENY', async () => {
  edgeStore.clear()
  const { env } = world()
  for (const path of ['/about', '/t/K', '/t/K']) {
    const r = await get(env, path)
    assert.match(r.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/, path)
    assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN', `${path} ${r.headers.get('x-cache')}`)
  }
  const { d1 } = sqliteD1('migrations-users')
  const acct = await get({ ...env, USERS: d1, ACCOUNTS_OPEN: '1' }, '/account')
  assert.equal(acct.status, 200)
  const csp = acct.headers.get('content-security-policy') ?? ''
  assert.match(csp, /frame-ancestors 'none'/)
  assert.ok(!/frame-ancestors 'self'/.test(csp))
  assert.equal(acct.headers.get('x-frame-options'), 'DENY')
})

test('headers: pages keep their CSP (now with object-src \'none\') and get COOP; every other answer gets nosniff and a CSP that allows nothing', async () => {
  edgeStore.clear()
  const { env } = world()
  for (const path of ['/about', '/about']) {
    const r = await get(env, path)
    const csp = r.headers.get('content-security-policy') ?? ''
    assert.match(csp, /script-src 'self'/, path)
    assert.match(csp, /object-src 'none'/, path)
    assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups', `${path} ${r.headers.get('x-cache')}`)
    assert.match(r.headers.get('permissions-policy') ?? '', /camera=\(\)/)
  }
  for (const path of ['/api/video/nope', `/api/videos?ids=${VID(1)}&format=html`, '/api/nothing-here']) {
    const r = await get(env, path)
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', path)
    assert.equal(r.headers.get('referrer-policy'), 'strict-origin-when-cross-origin', path)
    assert.match(r.headers.get('content-security-policy') ?? '', /^default-src 'none'/, path)
    assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN', path)
  }
})

test('security.txt: a contact and an expiry less than a year ahead (RFC 9116)', async () => {
  const { env } = world()
  const r = await get(env, '/.well-known/security.txt')
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-type') ?? '', /^text\/plain/)
  const body = await r.text()
  assert.match(body, /^Contact: mailto:hello@fashiontube\.org$/m)
  assert.match(body, /^Canonical: https:\/\/fashiontube\.org\/\.well-known\/security\.txt$/m)
  const exp = Date.parse(/^Expires: (.+)$/m.exec(body)?.[1] ?? '')
  assert.ok(exp > Date.now() + 90 * 86_400_000 && exp < Date.now() + 365 * 86_400_000, body)
})

// ---------------------------------------------------------------- D5: the site's sign-in mails a day

test('D5: sign-in mails stop for the whole site at the day\'s cap (2,000 by default), after the per-address limits', async () => {
  const { d1 } = sqliteD1('migrations-users')
  const t0 = Date.UTC(2026, 10, 21, 15)
  assert.equal(M.auth.LIMITS.mailsPerDay, 2000)
  for (let i = 0; i < 3; i++) assert.equal(await M.auth.takeStart(d1, `ek${i}`, `10.0.0.${i}`, t0, 3), null)
  const over = await M.auth.takeStart(d1, 'ek9', '10.0.0.9', t0, 3)
  assert.equal(over?.scope, 'site')
  assert.ok(over.retryAfterS > 0 && over.retryAfterS <= 9 * 3600, 'until midnight UTC')
  // the next day: an address over its own limit (5 an hour) does not use up the site's day
  const day2 = t0 + 86_400_000
  const busy = []
  for (let i = 0; i < 7; i++) busy.push((await M.auth.takeStart(d1, 'busy', `10.1.0.${i}`, day2, 6))?.scope ?? null)
  assert.deepEqual(busy, [null, null, null, null, null, 'email', 'email'])
  assert.equal(await M.auth.takeStart(d1, 'other', '10.2.0.1', day2, 6), null, 'the 6th mail of the day')
  assert.equal((await M.auth.takeStart(d1, 'third', '10.2.0.2', day2, 6))?.scope, 'site')
})

// ---------------------------------------------------------------- D6: no order on YouTube's counts

test('D6: a tier\'s channels are ordered by band, our score, then name; subscriber counts change nothing', async () => {
  const { env, db } = world()
  db.exec(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score, subscribers) VALUES
    ('UC${'b'.repeat(22)}', '@zed', 'Zed', 'Q', 0, 70, 9000000), ('UC${'c'.repeat(22)}', '@amy', 'amy', 'Q', 0, 70, 10),
    ('UC${'d'.repeat(22)}', '@top', 'Top', 'Q', 0, 90, 5), ('UC${'e'.repeat(22)}', '@low', 'Low', 'Q', 1, 99, 99999999)`)
  const rows = await q.tierChannels(env.DB, 'Q', 10)
  assert.deepEqual(rows.map((r) => r.name), ['Top', 'amy', 'Zed', 'Low'])
  // nothing in the site's code orders by subscribers, views or likes
  const src = (rel) => readFileSync(join(here, '..', rel), 'utf8')
  for (const rel of ['lib/db.ts', 'ingest/ingest.ts', 'access/data.ts', 'ai/tools.ts', 'ai/retrieve.ts', 'search/data.ts', 'lab/build.ts'])
    assert.ok(!/ORDER BY[^`;]*\b(subscribers|view_count|like_count)\b/i.test(src(rel)), rel)
})

// ---------------------------------------------------------------- D7: a personal answer is not shared

test('D7: an answer made with the asker\'s taste profile in the prompt is not kept for others; one without is', async () => {
  const ask = async (env, q, profile) => {
    const r = await get(env, '/api/agent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '127.0.0.5' },
      body: JSON.stringify({ messages: [{ role: 'user', content: q }], lang: 'en', ...(profile ? { profile } : {}) }),
    })
    assert.equal(r.status, 200, await r.clone().text())
    return r.json()
  }
  const { env } = world()
  const stored = () => env.RL.keys().filter((k) => k.startsWith('agent:v7:'))
  await ask(env, 'What is a runway show about Big?', { channels: [{ id: CH(0), w: 3 }], entities: [{ slug: 'big', w: 2 }] })
  assert.deepEqual(stored(), [], 'the profile was in the prompt: nothing kept')
  await ask(env, 'What is a runway show about Big?')
  assert.equal(stored().length, 1, 'the same question without a profile is kept as before')
})

// ---------------------------------------------------------------- D8: same-for-everyone JSON at the edge

test('D8: /api/shorts pages, /api/video, /api/related and /api/related2 are answered from the edge the second time', async () => {
  edgeStore.clear()
  const { env, counts } = world()
  for (const path of [`/api/video/${VID(3)}`, `/api/related/${VID(3)}`, `/api/related2/${VID(3)}`, '/api/shorts?page=2', `/api/shorts?c=${CH(1)}`]) {
    const first = await get(env, path)
    assert.equal(first.status, 200, path)
    assert.equal(first.headers.get('x-cache'), 'MISS', path)
    const n = counts.statements
    const again = await get(env, `${path}${path.includes('?') ? '&' : '?'}utm_source=x`)
    assert.equal(again.headers.get('x-cache'), 'HIT', path)
    assert.equal(counts.statements, n, `${path}: no D1 work`)
  }
  // the ranked feed's page is normalized like the route reads it (2 by default, at most its last page)
  assert.equal((await get(env, '/api/shorts')).headers.get('x-cache'), 'HIT', 'no page = page 2')
  // a video that is not there is not kept
  assert.equal((await get(env, '/api/video/zzzzzzzzzzz')).status, 404)
  assert.equal((await get(env, '/api/video/zzzzzzzzzzz')).headers.get('x-cache'), null)
  // a bad channel argument is not cached (the route answers 400)
  assert.equal((await get(env, '/api/shorts?c=nope')).status, 400)
})

// ---------------------------------------------------------------- E1: the home Live shelf's candidates

test('E1: the home page\'s live and upcoming statements return streams of eligible tiers only; /live keeps every one', async () => {
  const { env, db } = world()
  const ins = db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, content_type, is_short, channel_only, live_status, actual_start, scheduled_start)
    VALUES (?,?,?,?,0,?,0,'live',0,0,?,?,?)`)
  const now = Date.now()
  const t = (h) => iso(now + h * HOUR)
  ins.run('liveGTA0001', CH(2), 'CONTinue GTA 6', t(-1), 'Y', 'live', t(-1), null)
  ins.run('liveShow001', CH(1), 'Runway live', t(-1), 'P', 'live', t(-1), null)
  ins.run('soonShop001', CH(2), 'Shopping stream', t(-1), 'I', 'upcoming', null, t(2))
  ins.run('soonTalk001', CH(0), 'Museum talk', t(-1), 'J', 'upcoming', null, t(3))
  const [live, soon] = await q.batchCards(env.DB, [q.liveNowStmt(env.DB, 24, now, 24 * HOUR, q.WITH_LANG, M.homePick.LIVE_TIERS), q.upcomingStmt(env.DB, 24, now, q.WITH_LANG, M.homePick.LIVE_TIERS)])
  assert.deepEqual(live.map((x) => x.video_id), ['liveShow001'])
  assert.deepEqual(soon.map((x) => x.video_id), ['soonTalk001'])
  const [allLive, allSoon] = await q.batchCards(env.DB, [q.liveNowStmt(env.DB, 24, now), q.upcomingStmt(env.DB, 24, now)])
  assert.equal(allLive.length, 2)
  assert.equal(allSoon.length, 2)
})

// ---------------------------------------------------------------- E2: a slug in capitals

test('E2: /e/Chanel answers 301 to /e/chanel with the query kept, without reading D1', async () => {
  const { env, counts } = world()
  const n = counts.statements
  const r = await get(env, '/e/Big?sort=new&page=2')
  assert.equal(r.status, 301)
  assert.equal(r.headers.get('location'), '/e/big?sort=new&page=2')
  assert.equal(counts.statements, n)
  assert.equal((await get(env, '/e/big')).status, 200)
})

// ---------------------------------------------------------------- E3: personal pages are not indexed

test('E3: /foryou, /later and /history carry robots noindex; other pages do not', async () => {
  const { env } = world()
  for (const path of ['/foryou', '/later', '/history']) assert.match(await (await get(env, path)).text(), /<meta name="robots" content="noindex"\/?>/, path)
  assert.ok(!/name="robots"/.test(await (await get(env, '/about')).text()))
})

// ---------------------------------------------------------------- the exact layer (lib/rate.ts strictGate)
// In production the binding counts per instance: a client that opens a new connection per request reaches other
// instances and passes it. Here every request gets a fresh binding (as if each landed on a new instance), so only the
// exact layer in USERS can refuse.

/** Wait for a fresh minute when the current one is nearly over (the exact counts use one-minute windows). */
async function freshMinute() {
  const left = 60_000 - (Date.now() % 60_000)
  if (left < 15_000) await new Promise((r) => setTimeout(r, left + 50))
}
/** Every request on a new instance: a fresh binding each time. */
const newInstance = (env) => ({ ...env, RATE: fakeRate() })
const searchIp = (ip, q, extra = {}) => ['/search?q=' + encodeURIComponent(q), from(ip, extra)]

test('strict: 70 new searches from one visitor, each on a new instance: 60 pass, 10 are refused (429)', async () => {
  await freshMinute()
  edgeStore.clear()
  const { env } = world()
  const { db: udb, d1 } = sqliteD1('migrations-users')
  const e = { ...env, USERS: d1, RATE_SEARCH_SITE_PER_MIN: '0' }
  const statuses = []
  for (let i = 0; i < 70; i++) {
    const [path, init] = searchIp('203.0.113.70', `strict query ${i}`)
    statuses.push((await get(newInstance(e), path, init)).status)
  }
  assert.equal(statuses.filter((s) => s === 200).length, 60)
  assert.deepEqual(statuses.slice(60), Array(10).fill(429))
  const refused = await get(newInstance(e), ...searchIp('203.0.113.70', 'strict query 99', { headers: { cookie: 'lang=en' } }))
  assert.equal(refused.status, 429)
  assert.equal(refused.headers.get('retry-after'), '60')
  assert.match(await refused.text(), /Too many tries/)
  // another visitor is not affected
  assert.equal((await get(newInstance(e), ...searchIp('203.0.113.71', 'strict query 0x'))).status, 200)
  assert.ok(udb.prepare(`SELECT n FROM auth_limits WHERE key = 'r:v:search:203.0.113.70'`).get().n >= 70)
})

test('strict: heavy requests on new instances are counted exactly too (60 For You lists a minute)', async () => {
  await freshMinute()
  edgeStore.clear()
  const { env } = world()
  const { d1 } = sqliteD1('migrations-users')
  const e = { ...env, USERS: d1 }
  const statuses = []
  for (let i = 0; i < 65; i++) statuses.push((await get(newInstance(e), `/api/foryou?entities=big:${i + 1}`, from('203.0.113.80'))).status)
  assert.equal(statuses.filter((s) => s === 200).length, 60)
  const last = await get(newInstance(e), '/api/foryou?entities=big:99', from('203.0.113.80'))
  assert.equal(last.status, 429)
  assert.equal((await last.json()).scope, 'heavy')
})

test('strict: the site\'s new searches a minute: past the ceiling a new search is "busy" (503); searches from KV or the edge still answer', async () => {
  await freshMinute()
  edgeStore.clear()
  const { env } = world()
  const { db: udb, d1 } = sqliteD1('migrations-users')
  const e = { ...env, USERS: d1, RATE_SEARCH_SITE_PER_MIN: '5' }
  for (let i = 0; i < 5; i++) assert.equal((await get(newInstance(e), ...searchIp(`198.51.100.${i + 1}`, `site query ${i}`))).status, 200, `search ${i}`)
  const busy = await get(newInstance(e), ...searchIp('198.51.100.9', 'site query new'))
  assert.equal(busy.status, 503)
  assert.ok(Number(busy.headers.get('retry-after')) >= 1 && Number(busy.headers.get('retry-after')) <= 60)
  assert.match(busy.headers.get('cache-control') ?? '', /no-store/)
  assert.match(await busy.text(), /FashionTube is busy right now/)
  // a search already in KV (another language: an edge miss, a KV hit) answers and takes nothing of the minute
  assert.equal((await get(newInstance(e), ...searchIp('198.51.100.10', 'site query 0', { headers: { cookie: 'lang=fr' } }))).status, 200)
  // and one at the edge too
  assert.equal((await get(newInstance(e), ...searchIp('198.51.100.11', 'site query 1'))).headers.get('x-cache'), 'HIT')
  assert.equal(udb.prepare(`SELECT n FROM auth_limits WHERE key = 'r:site:search'`).get().n, 5)
})

test('strict: a visitor over their own limit cannot use up everyone\'s minute', async () => {
  await freshMinute()
  edgeStore.clear()
  const { env } = world()
  const { db: udb, d1 } = sqliteD1('migrations-users')
  const e = { ...env, USERS: d1, RATE_SEARCH_PER_MIN: '2', RATE_SEARCH_SITE_PER_MIN: '5' }
  const one = []
  for (let i = 0; i < 6; i++) one.push((await get(newInstance(e), ...searchIp('192.0.2.1', `own query ${i}`))).status)
  assert.deepEqual(one, [200, 200, 429, 429, 429, 429])
  assert.equal(udb.prepare(`SELECT n FROM auth_limits WHERE key = 'r:site:search'`).get().n, 2, 'only the two searches that ran')
  for (let i = 0; i < 3; i++) assert.equal((await get(newInstance(e), ...searchIp(`192.0.2.${i + 10}`, `others ${i}`))).status, 200)
  assert.equal((await get(newInstance(e), ...searchIp('192.0.2.20', 'others 9'))).status, 503)
})

// ---------------------------------------------------------------- the busy and limit pages (11-29)
// A page opened in a browser (Sec-Fetch-Dest: document, or no such header and Accept: text/html) gets the 429 and the
// 503 inside the site's layout, in its language; the API keeps its JSON and a script's fetch the short line. The page
// costs no D1 or KV read of its own: the same refused request reads exactly as much as page or as short line.

const NAV = { 'sec-fetch-dest': 'document', accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }
/** The world's env with its KV reads counted. */
const countKv = (env) => {
  const n = { kv: 0 }
  return [{ ...env, RL: { ...env.RL, get: async (...a) => (n.kv++, env.RL.get(...a)) } }, n]
}

test('limit page: over the visitor\'s minute a browser gets the 429 in the layout and its language, Retry-After kept, nothing read for it', async () => {
  await freshMinute()
  edgeStore.clear()
  const { env, counts } = world()
  const { d1 } = sqliteD1('migrations-users')
  const [e, n] = countKv({ ...env, USERS: d1, RATE_SEARCH_PER_MIN: '1', RATE_SEARCH_SITE_PER_MIN: '0' })
  assert.equal((await get(newInstance(e), ...searchIp('198.18.0.1', 'limit query 0'))).status, 200)
  const refused = async (headers) => {
    const [d, k] = [counts.statements, n.kv]
    const res = await get(newInstance(e), ...searchIp('198.18.0.1', 'limit query 1', { headers }))
    return { res, html: await res.text(), d1: counts.statements - d, kv: n.kv - k }
  }
  const page = await refused(NAV)
  assert.equal(page.res.status, 429)
  assert.equal(page.res.headers.get('retry-after'), '60')
  assert.match(page.res.headers.get('cache-control') ?? '', /no-store/)
  assert.match(page.html, /<header class="appbar[^"]*" id="appbar">/)
  assert.ok(page.html.includes('<footer class="site-footer">'))
  assert.match(page.html, /<meta name="robots" content="noindex"\/?>/)
  assert.match(page.html, /<h1[^>]*>Too many requests<\/h1>/)
  assert.ok(page.html.includes('A lot of pages or searches came from your network in a short time. Wait a minute, then try again.'))
  assert.ok(page.html.includes('<a class="btn btn--primary" href="/search?q=limit%20query%201" rel="nofollow">Try again</a>'))
  assert.ok(page.html.includes('<a class="btn" href="/">'))
  assert.ok(!page.html.includes('rel="canonical"'), 'an error page has no canonical address')
  // a script's fetch (or a client without either header) keeps the short line; both cost the same reads
  const fetched = await refused({ 'sec-fetch-dest': 'empty', accept: 'text/html' })
  assert.equal(fetched.res.status, 429)
  assert.match(fetched.html, /^<!doctype html><html lang="en" dir="ltr">.*<p>Too many tries\. Try again in 1 minute\.<\/p><\/html>$/s)
  assert.ok(!(await refused({})).html.includes('appbar'))
  assert.deepEqual([page.d1, page.kv], [fetched.d1, fetched.kv], 'the page reads nothing the short line does not')
  // Accept: text/html without Sec-Fetch-Dest (older browsers, crawlers) is a page too; in Arabic and Traditional Chinese
  const ar = await refused({ accept: 'text/html', cookie: 'lang=ar' })
  assert.match(ar.html, /<html lang="ar" dir="rtl"/)
  assert.ok(ar.html.includes('طلبات كثيرة جدًا') && ar.html.includes('إعادة المحاولة'))
  const zh = await refused({ ...NAV, cookie: 'lang=zh-Hant' })
  assert.ok(zh.html.includes('請求太多了') && zh.html.includes('再試一次'))
  // the API keeps its JSON, a page or not
  const api = { ...e, RATE_HEAVY_PER_MIN: '1' }
  await get(newInstance(api), '/api/foryou?entities=big:1', from('198.18.0.2'))
  const json = await get(newInstance(api), '/api/foryou?entities=big:2', from('198.18.0.2', { headers: NAV }))
  assert.equal(json.status, 429)
  assert.equal((await json.json()).error, 'rate_limited')
})

test('busy page: past the site\'s new searches of the minute, and when D1 refuses a page, a browser gets the 503 in the layout', async () => {
  await freshMinute()
  edgeStore.clear()
  const { env, counts } = world()
  const { d1 } = sqliteD1('migrations-users')
  const [e, n] = countKv({ ...env, USERS: d1, RATE_SEARCH_SITE_PER_MIN: '1' })
  assert.equal((await get(newInstance(e), ...searchIp('198.18.1.1', 'busy query 0'))).status, 200)
  const refused = async (ip, headers) => {
    const [d, k] = [counts.statements, n.kv]
    const res = await get(newInstance(e), ...searchIp(ip, 'busy query 1', { headers }))
    return { res, html: await res.text(), d1: counts.statements - d, kv: n.kv - k }
  }
  const page = await refused('198.18.1.2', { ...NAV, cookie: 'lang=fr' })
  assert.equal(page.res.status, 503)
  const wait = Number(page.res.headers.get('retry-after'))
  assert.ok(wait >= 1 && wait <= 60, String(wait))
  assert.match(page.res.headers.get('cache-control') ?? '', /no-store/)
  assert.match(page.html, /<html lang="fr" dir="ltr"/)
  assert.match(page.html, /<header class="appbar[^"]*" id="appbar">/)
  assert.ok(page.html.includes('FashionTube est très sollicité en ce moment') && page.html.includes('Réessayer'))
  const fetched = await refused('198.18.1.3', { 'sec-fetch-dest': 'empty' })
  assert.equal(fetched.res.status, 503)
  assert.match(fetched.html, /<p>FashionTube is busy right now\. Please try again in a few seconds\.<\/p>$/)
  assert.deepEqual([page.d1, page.kv], [fetched.d1, fetched.kv], 'the page reads nothing the short line does not')

  // D1 overloaded while a page renders: the busy page (Retry-After 10), rendered without asking D1 again
  const refuse = () => Promise.reject(new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.'))
  let asked = 0
  const stmt = () => ({ bind: () => stmt(), all: () => (asked++, refuse()), first: () => (asked++, refuse()), run: () => (asked++, refuse()), raw: () => (asked++, refuse()) })
  const down = { ...env, DB: { prepare: () => stmt(), batch: () => (asked++, refuse()) }, USERS: d1 }
  const realError = console.error
  console.error = () => {}
  try {
    let before = asked
    const fetchBusy = await get(down, '/c/@a')
    const askedByFetch = asked - before
    assert.equal(fetchBusy.status, 503)
    assert.ok(!(await fetchBusy.text()).includes('appbar'), 'a fetch keeps the short line')
    before = asked
    const busy = await get(down, '/c/@a', { headers: { ...NAV, cookie: 'lang=ar' } })
    assert.equal(busy.status, 503)
    assert.equal(busy.headers.get('retry-after'), '10')
    assert.match(busy.headers.get('cache-control') ?? '', /no-store/)
    const html = await busy.text()
    assert.match(html, /<html lang="ar" dir="rtl"/)
    assert.ok(html.includes('الموقع مشغول الآن') && html.includes('<footer class="site-footer">'))
    assert.equal(asked - before, askedByFetch, 'the page asks D1 nothing more than the short line')
  } finally {
    console.error = realError
  }
})

test('strict: without the accounts database, or when it fails, the exact layer lets everything through (logged once)', async () => {
  await freshMinute()
  edgeStore.clear()
  const { env } = world()
  const logged = []
  const realError = console.error
  console.error = (...a) => logged.push(a.join(' '))
  try {
    const none = { ...env, RATE_SEARCH_PER_MIN: '1', RATE_SEARCH_SITE_PER_MIN: '1' }
    for (let i = 0; i < 4; i++) assert.equal((await get(newInstance(none), ...searchIp('203.0.113.90', `open query ${i}`))).status, 200)
    const failing = { prepare: () => ({ bind: () => ({}) }), batch: async () => Promise.reject(new Error('D1_ERROR: users unavailable')) }
    const broken = { ...none, USERS: failing }
    for (let i = 0; i < 4; i++) assert.equal((await get(newInstance(broken), ...searchIp('203.0.113.91', `broken query ${i}`))).status, 200)
  } finally {
    console.error = realError
  }
  assert.ok(logged.filter((l) => l.startsWith('rate gate open')).length <= 1, 'at most once a minute')
  // a minute later it is logged again (once a minute, not once per isolate): strictGate with its clock moved on
  const later = []
  console.error = (...a) => later.push(a.join(' '))
  try {
    const t = Date.now() + 2 * M.rate.FAIL_LOG_MS
    for (const at of [t, t + 1000, t + M.rate.FAIL_LOG_MS + 1]) {
      const g = await M.rate.strictGate(undefined, { RATE_SEARCH_PER_MIN: '1' }, { ip: '203.0.113.92', cls: 'search', visitor: true, site: false }, at)
      assert.equal(g.ok, true)
    }
  } finally {
    console.error = realError
  }
  assert.equal(later.filter((l) => l.startsWith('rate gate open')).length, 2)
})

test('strict: the agent access\'s uncached searches count against the same site ceiling (busy, 503)', async () => {
  await freshMinute()
  edgeStore.clear()
  const { env } = world()
  const { d1 } = sqliteD1('migrations-users')
  const e = { ...env, USERS: d1, AGENT_ACCESS: '1', RATE_SEARCH_SITE_PER_MIN: '2' }
  // the agent access writes its usage counters behind the response every 10 s: not waited for here
  const ctx = { waitUntil() {}, passThroughOnException() {} }
  const call = (q, ip) => M.app.fetch(new Request(`https://fashiontube.org/api/v1/search?q=${encodeURIComponent(q)}`, from(ip)), e, ctx)
  assert.equal((await call('agent query one', '198.18.0.1')).status, 200)
  assert.equal((await call('agent query two', '198.18.0.2')).status, 200)
  const busy = await call('agent query three', '198.18.0.3')
  assert.equal(busy.status, 503)
  assert.equal((await busy.json()).error, 'busy')
  assert.equal(busy.headers.get('retry-after'), '10')
  // the same search again comes from KV: answered
  assert.equal((await call('agent query one', '198.18.0.4')).status, 200)
  // and the site's own search shares the minute
  assert.equal((await get(newInstance(e), ...searchIp('198.18.0.5', 'page query'))).status, 503)
})

test('strict: an AI question that will run takes its library searches (4) of the site\'s minute; past the ceiling it is "busy" (503) and gives its answer back; a kept answer takes none', async () => {
  await freshMinute()
  edgeStore.clear()
  const { env } = world()
  const { db: udb, d1 } = sqliteD1('migrations-users')
  const e = { ...env, USERS: d1, RATE_SEARCH_SITE_PER_MIN: '9' }
  const json = (ip, body) => ({ method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: JSON.stringify(body) })
  const agent = (q, ip) => get(newInstance(e), '/api/agent', json(ip, { messages: [{ role: 'user', content: q }], lang: 'en' }))
  const n = (key) => udb.prepare(`SELECT n FROM auth_limits WHERE key = ?`).get(key)?.n ?? 0
  const site = () => n('r:site:search')
  assert.equal(M.guard.QUESTION_SEARCH_UNITS, 4)
  assert.equal((await agent('What is a runway show about Big?', '198.18.1.1')).status, 200)
  assert.equal(site(), 4)
  assert.equal((await get(newInstance(e), '/api/ask', json('198.18.1.2', { question: 'Who designs Big now?', lang: 'en' }))).status, 200, '/api/ask too')
  assert.equal(site(), 8)
  const busy = await agent('Where to start with Small?', '198.18.1.3')
  assert.equal(busy.status, 503)
  assert.equal((await busy.json()).error, 'busy', 'the AI box shows its "try again in a moment" line')
  assert.ok(Number(busy.headers.get('retry-after')) >= 1)
  assert.match(busy.headers.get('cache-control') ?? '', /no-store/)
  assert.equal(site(), 8, 'a refused question takes nothing of the minute')
  assert.equal(n('q:g:agent'), 1, 'its free answer of the day is given back')
  const streamed = await get(newInstance(e), '/api/agent', json('198.18.1.3', { messages: [{ role: 'user', content: 'Where to start with Small?' }], lang: 'en', stream: true }))
  assert.equal(streamed.status, 503, 'the streamed answer is refused before it starts')
  // the same question again is the kept answer: answered, nothing taken
  const kept = await agent('What is a runway show about Big?', '198.18.1.4')
  assert.equal(kept.status, 200)
  assert.equal((await kept.json()).cached, true)
  assert.equal(site(), 8)
  // the search page shares the minute: one new search left
  assert.equal((await get(newInstance(e), ...searchIp('198.18.1.5', 'shared query 1'))).status, 200)
  assert.equal((await get(newInstance(e), ...searchIp('198.18.1.6', 'shared query 2'))).status, 503)
  // a guide (POST /api/lab, not a board) is refused the same way when the minute is used up
  const guide = await get(newInstance(e), '/api/lab', json('198.18.1.7', { q: 'Teach me how to sew a French seam', lang: 'en' }))
  assert.equal(guide.status, 503)
  assert.equal((await guide.json()).error, 'busy')
  assert.equal(n('q:g:agent'), 1, 'and gives its free answer back')
})

test('strict: a question over the visitor\'s own daily limit takes nothing of the site\'s minute', async () => {
  await freshMinute()
  edgeStore.clear()
  const { env } = world()
  const { db: udb, d1 } = sqliteD1('migrations-users')
  const e = { ...env, USERS: d1, RATE_SEARCH_SITE_PER_MIN: '90', AI_LIMIT_AGENT_IP: '1' }
  const agent = (q) => get(newInstance(e), '/api/agent', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.18.2.1' }, body: JSON.stringify({ messages: [{ role: 'user', content: q }], lang: 'en' }) })
  assert.equal((await agent('What is a runway show about Big?')).status, 200)
  for (let i = 0; i < 3; i++) assert.equal((await agent(`Another question about Big number ${i}?`)).status, 429)
  assert.equal(udb.prepare(`SELECT n FROM auth_limits WHERE key = 'r:site:search'`).get().n, 4, 'only the question that ran')
})

// ---------------------------------------------------------------- backend sweep 2026-11-25

test('sweep: a ?channel= handle no channel has runs no keyword query; a real one filters by its channel id', async () => {
  const { db, env, counts } = world()
  const fts = db.prepare(`INSERT INTO video_fts (rowid, video_id, title, description, summary_en, summary_zh) VALUES (?, ?, ?, '', '', '')`)
  for (let i = 0; i < 60; i++) fts.run(i + 1, VID(i), `makeup look ${i}`)
  const sqls = []
  const prepare = env.DB.prepare
  env.DB.prepare = (sql) => (sqls.push(sql), prepare(sql))
  const o = { limit: 24, offset: 0, short: false }
  const before = counts.statements
  assert.deepEqual(await q.searchVideos(env.DB, 'makeup', { ...o, handle: '@nosuch' }), [])
  assert.deepEqual(await q.searchVideoIds(env.DB, 'makeup', { ...o, handle: 'nosuch' }), [])
  assert.deepEqual(await q.searchPool(env.DB, 'makeup', { handle: '@nosuch' }), [])
  assert.equal(counts.statements - before, 3, 'one channel read each')
  assert.ok(!sqls.some((s) => s.includes('video_fts')), 'no walk over the matches')
  const a = await q.searchVideos(env.DB, 'makeup', { ...o, handle: '@a' })
  assert.equal(a.length, 20)
  assert.ok(a.every((v) => v.channel_id === CH(0) && v.channel_handle === '@a'))
  assert.deepEqual(await q.searchVideoIds(env.DB, 'makeup', { ...o, handle: 'a' }), a.map((v) => v.video_id))
  assert.equal((await q.searchPool(env.DB, 'makeup', { handle: '@b' })).length, 20)
  assert.equal((await q.searchVideos(env.DB, 'makeup', o)).length, 24, 'no handle: every channel')
  // a query with no searchable term reads nothing, handle or not
  const quiet = counts.statements
  assert.deepEqual(await q.searchVideos(env.DB, '"*()', { ...o, handle: '@a' }), [])
  assert.equal(counts.statements, quiet)
})

test('sweep: the ranked Shorts feed is ranked once and kept in KV; every page shows what the old per-render ranking showed', async () => {
  edgeStore.clear()
  const { db, env } = world()
  const add = db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, is_short, channel_only, live_status, mfk)
    VALUES (?, ?, ?, ?, 30, 'K', 0, 1, 0, 'none', 0)`)
  const SID = (i) => `S${String(i).padStart(10, '0')}`
  for (let i = 0; i < 40; i++) add.run(SID(i), CH(i % 3), `Short ${i}`, iso(Date.now() - i * 7 * HOUR))
  const sqls = []
  const prepare = env.DB.prepare
  env.DB.prepare = (sql) => (sqls.push(sql), prepare(sql))
  const ranks = () => sqls.filter((s) => s.includes('ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY fresh DESC')).length
  const ids = (cards) => cards.map((x) => x.video_id)
  const before = await Promise.all([0, 1, 2, 3, 4].map((p) => q.shortsRanked(env.DB, 8, p * 8)))
  sqls.length = 0
  for (let p = 1; p <= 5; p++) {
    const r = await get(env, `/api/shorts?page=${p}`)
    assert.equal(r.status, 200)
    assert.deepEqual(ids((await r.json()).videos), ids(before[p - 1]), `page ${p}`)
  }
  assert.equal(ranks(), 1, 'ranked once, then every page from KV')
  // the player's next page (ready-made items): same Shorts, and a full count while the feed goes on
  const html = await get(env, '/api/shorts?page=2&format=html&x=1')
  assert.equal(html.headers.get('x-shorts-count'), '8')
  // one Short's page: it first, then the ranked feed without it, as before
  const first = before[0][3]
  const page = await (await get(env, `/shorts/${first.video_id}`)).text()
  const shown = [...page.matchAll(/data-short-id="([^"]+)"/g)].map((m) => m[1])
  const old = [first, ...(await q.shortsRanked(env.DB, 9, 0)).filter((x) => x.video_id !== first.video_id)].slice(0, 9)
  assert.deepEqual([...new Set(shown)], ids(old))
  assert.equal(ranks(), 2, 'only the direct call above ranked again')
  // a Short removed since the order was stored is left out; its page still counts as full
  db.exec(`DELETE FROM videos WHERE video_id = '${before[2][0].video_id}'`)
  const r3 = await get(env, '/api/shorts?page=3&format=html')
  assert.equal(r3.headers.get('x-shorts-count'), '8')
  assert.equal([...(await r3.text()).matchAll(/data-short-id="([^"]+)"/g)].length > 0, true)
  // the cron stores the order too (with the home page's data)
  const { env: env2 } = world()
  await M.refreshHome(env2)
  assert.ok(Array.isArray(JSON.parse(await env2.RL.get('shorts:ranked:v1')).v))
  assert.ok(await env2.RL.get('home:v1'))
})

test('sweep: related(): a small name\'s list is read once and kept; every watch page gets what the old per-page read gave', async () => {
  edgeStore.clear()
  const { db, env } = world()
  db.exec(`UPDATE video_entities SET type = (SELECT type FROM entities e WHERE e.slug = video_entities.slug)`)
  const sqls = []
  const prepare = env.DB.prepare
  env.DB.prepare = (sql) => (sqls.push(sql), prepare(sql))
  const small = () => sqls.filter((s) => s.includes('LIMIT 41')).length
  const ids = (cards) => cards.map((x) => x.video_id)
  // the statement before 11-25, for one name and one video: the newest 40 others
  const oldList = (slug, id) => db.prepare(`SELECT v.video_id FROM video_entities ve CROSS JOIN videos v ON v.video_id = ve.video_id
    WHERE ve.slug = ?1 AND ve.video_id != ?2 AND v.channel_only = 0 AND v.is_short = 0 ORDER BY v.published_at DESC LIMIT 40`).all(slug, id).map((r) => r.video_id)
  const kept = new Map()
  const cache = { get: async (slugs) => new Map(slugs.filter((s) => kept.has(s)).map((s) => [s, kept.get(s)])), put: (slug, rows) => void kept.set(slug, rows) }
  for (const id of [VID(0), VID(40), VID(1000)]) {
    const plain = ids(await q.related(env.DB, id, CH(0)))
    sqls.length = 0
    assert.deepEqual(ids(await q.related(env.DB, id, CH(0), 12, cache)), plain, id)
    for (const slug of ['big', 'small']) {
      const rows = kept.get(slug)
      if (rows) assert.deepEqual(rows.filter((r) => r.video_id !== id).slice(0, 40).map((r) => r.video_id), oldList(slug, id), `${slug} for ${id}`)
    }
  }
  assert.deepEqual([...kept.keys()].sort(), ['big', 'small'])
  sqls.length = 0
  await q.related(env.DB, VID(80), CH(2), 12, cache)
  assert.equal(small(), 0, 'both names from the cache')
  // the watch pages: a second video that carries the same names reads neither list again (edge cache)
  sqls.length = 0
  assert.equal((await get(env, `/v/${VID(120)}`)).status, 200)
  assert.equal(small(), 2)
  sqls.length = 0
  assert.equal((await get(env, `/v/${VID(160)}`)).status, 200)
  assert.equal(small(), 0)
})

test('sweep: two viewers translating the same video at once each run their own job (no promise kept across requests)', async () => {
  const { db, env } = world()
  db.exec(`UPDATE videos SET sub_langs = 'en' WHERE video_id = '${VID(0)}'`)
  const objects = new Map([[`subs/${VID(0)}/en.json`, JSON.stringify({ lines: [{ s: 0, d: 2, t: 'Hello' }, { s: 2, d: 2, t: 'World' }] })]])
  const puts = []
  const SUBS = {
    get: async (k) => (objects.has(k) ? { arrayBuffer: async () => new TextEncoder().encode(objects.get(k)).buffer } : null),
    put: async (k, v) => void puts.push(k),
  }
  const e = { ...env, SUBS, AI_MOCK_DELAY_MS: '30' }
  const post = (ip) =>
    get(e, '/api/translate', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: JSON.stringify({ video_id: VID(0), lang: 'fr' }) })
  const [a, b] = await Promise.all([post('198.51.100.7'), post('198.51.100.8')])
  assert.deepEqual([a.status, b.status], [200, 200])
  assert.deepEqual([(await a.json()).source, (await b.json()).source], ['translated', 'translated'])
  assert.deepEqual(puts, [`tr/${VID(0)}/fr.json`, `tr/${VID(0)}/fr.json`])
})

// ---------------------------------------------------------------- /shorts/<a long video>

test('/shorts/<a long video> answers 301 to its watch page (a long video never becomes a Short); a missing id 404', async () => {
  const { env } = world()
  const res = await get(env, `/shorts/${VID(3)}`, { redirect: 'manual' })
  assert.equal(res.status, 301)
  assert.equal(new URL(res.headers.get('location'), 'https://fashiontube.org').pathname, `/v/${VID(3)}`)
  assert.equal((await get(env, '/shorts/zzzzzzzzzzz')).status, 404)
})

// ---------------------------------------------------------------- the quota ticket on every failure path

test('summary and ask-video: when reading the transcript from R2 throws, the quota ticket is given back (nothing held until midnight)', async () => {
  const { db, env } = world()
  db.exec(`UPDATE videos SET sub_langs = 'en' WHERE video_id = '${VID(0)}'`)
  const users = usersD1()
  let r2Fails = true
  const SUBS = {
    get: async (k) => {
      if (r2Fails) throw new Error('R2 unavailable')
      return k === `subs/${VID(0)}/en.json` ? { arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ lines: [{ s: 0, d: 2, t: 'Hello' }] })).buffer } : null
    },
  }
  const e = { ...env, SUBS, USERS: users.d1 }
  const counters = () => Object.fromEntries(users.db.prepare(`SELECT key, n FROM auth_limits WHERE key LIKE 'q:%' ORDER BY key`).all().map((r) => [r.key, r.n]))
  const ask = () => get(e, '/api/ask-video', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.30' }, body: JSON.stringify({ video_id: VID(0), question: 'What is shown?', lang: 'en' }) })
  const summary = () => get(e, `/api/summary/${VID(0)}?lang=fr`, { headers: { 'cf-connecting-ip': '198.51.100.30' } })
  for (const [name, call] of [['ask-video', ask], ['summary', summary]]) {
    const res = await call()
    assert.equal(res.status, 502, name)
    assert.equal((await res.json()).error, 'ai_unavailable', name)
    for (const [k, n] of Object.entries(counters())) assert.equal(n, 0, `${name}: ${k} given back`)
  }
  assert.ok(Object.keys(counters()).length >= 2, 'the counts were taken (and given back), not skipped')
  // R2 answers again: the answers come and count as usual
  r2Fails = false
  assert.equal((await ask()).status, 200)
  assert.equal(counters()['q:g:ask_video'], 1)
  assert.ok(counters()['q:t:free:answers'] > 0)
})

test('summary: a failure to keep the summary in KV still counts the tokens spent and returns the summary', async () => {
  const { db, env } = world()
  db.exec(`UPDATE videos SET sub_langs = '' WHERE video_id = '${VID(0)}'`)
  const users = usersD1()
  const RL = { ...env.RL, put: async (k, v) => (String(k).startsWith('sum:') ? Promise.reject(new Error('KV write failed')) : env.RL.put(k, v)) }
  const e = { ...env, RL, USERS: users.d1 }
  const res = await get(e, `/api/summary/${VID(0)}?lang=fr`, { headers: { 'cf-connecting-ip': '198.51.100.31' } })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).source, 'generated')
  const n = Object.fromEntries(users.db.prepare(`SELECT key, n FROM auth_limits WHERE key LIKE 'q:%'`).all().map((r) => [r.key, r.n]))
  assert.equal(n['q:g:summary'], 1)
  assert.ok(n['q:t:free:answers'] > 0 && n['q:t:free:answers'] < 8000, `the reservation settled to the tokens spent: ${n['q:t:free:answers']}`)
})

// ---------------------------------------------------------------- Turnstile: the host the challenge was served on

test('Turnstile: a token is accepted only when siteverify says it was solved on our host (canonical; localhost in development)', async () => {
  const { turnstileHostOk, verifyTurnstile, TURNSTILE_TEST_HOST } = M.guard
  const prod = { canonical: 'fashiontube.org', requestHost: 'fashiontube.org', local: false }
  assert.equal(turnstileHostOk('fashiontube.org', prod), true)
  assert.equal(turnstileHostOk('FashionTube.org', prod), true)
  for (const h of ['localhost', 'example.com', 'evil.example', 'fashiontube.org.evil.example', 'www.fashiontube.org']) assert.equal(turnstileHostOk(h, prod), false, h)
  // a POST through the workers.dev address carries a token solved on fashiontube.org
  assert.equal(turnstileHostOk('fashiontube.org', { ...prod, requestHost: 'fashiontube.example.workers.dev' }), true)
  assert.equal(turnstileHostOk('fashiontube.example.workers.dev', { ...prod, requestHost: 'fashiontube.example.workers.dev' }), false)
  // without CANONICAL_HOST (a fork, a preview Worker): the request's own host
  assert.equal(turnstileHostOk('preview.example', { canonical: '', requestHost: 'preview.example', local: false }), true)
  assert.equal(turnstileHostOk('other.example', { canonical: '', requestHost: 'preview.example', local: false }), false)
  // local development: loopback names and the test keys' example.com too
  const dev = { canonical: 'fashiontube.org', requestHost: 'localhost', local: true }
  for (const h of ['localhost', '127.0.0.1', TURNSTILE_TEST_HOST, 'fashiontube.org']) assert.equal(turnstileHostOk(h, dev), true, h)
  assert.equal(turnstileHostOk('evil.example', dev), false)
  // a reply without a hostname (only Cloudflare decides that) is not refused
  assert.equal(turnstileHostOk(undefined, prod), true)

  // through verifyTurnstile, with siteverify faked
  const app = new M.Hono()
  app.post('/t', async (c) => (await verifyTurnstile(c, 'token')) ?? c.json({ ok: true }))
  const real = globalThis.fetch
  let hostname = 'fashiontube.org'
  const seen = []
  globalThis.fetch = async (url) => {
    seen.push(String(url))
    return new Response(JSON.stringify({ success: true, 'error-codes': [], hostname }), { headers: { 'content-type': 'application/json' } })
  }
  try {
    const env = { TURNSTILE_SECRET: 'x', TURNSTILE_SITE_KEY: 'site-key', CANONICAL_HOST: 'fashiontube.org', RL: { get: async () => null, put: async () => {} } }
    const send = () => app.request('https://fashiontube.org/t', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.9' } }, env)
    let r = await send()
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('x-turnstile'), 'verified')
    hostname = 'localhost' // a token solved on a development page that the site key also allows
    r = await send()
    assert.equal(r.status, 403)
    assert.deepEqual(await r.json(), { error: 'turnstile_failed', codes: ['hostname_mismatch'], site_key: 'site-key' })
    assert.ok(seen.length === 2 && seen.every((u) => u === 'https://challenges.cloudflare.com/turnstile/v0/siteverify'))
  } finally {
    globalThis.fetch = real
  }
})

// ---------------------------------------------------------------- search: the reader's language, one stored search

test('search: one stored search for every language; each reader gets its own order; nothing is dropped', async () => {
  edgeStore.clear()
  const { env, db, counts } = world()
  db.exec(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score, language) VALUES ('${CH(10)}', '@es', 'Moda ES', 'D', 1, 60, 'es'),
    ('${CH(12)}', '@ko', 'Fashion KO', 'D', 1, 60, 'ko')`)
  // one English channel per video (the first 12 take at most 2 per channel, never one channel twice in a row)
  for (let i = 0; i < 8; i++) db.exec(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score, language) VALUES ('${CH(20 + i)}', '@en${i}', 'Fashion EN ${i}', 'D', 1, 60, 'en')`)
  const v = db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, content_type, is_short, channel_only, live_status)
    VALUES (?,?,?,?,600,'D',1,'review',0,0,'none')`)
  const f = db.prepare(`INSERT INTO video_fts (video_id, title, description, summary_en, summary_zh) VALUES (?,?,'','','')`)
  // the Spanish and Korean videos rank first by keywords (shortest titles), the English ones after
  const rows = [
    ['es000000001', 10, 'Zorblat'],
    ['ko000000001', 12, 'Zorblat 2'],
    ...Array.from({ length: 8 }, (_, i) => [`en00000000${i}`, 20 + i, `Zorblat review number ${i} with a longer title`]),
  ]
  for (const [id, ch, title] of rows) {
    v.run(id, CH(ch), title, iso(Date.now() - HOUR))
    f.run(id, title)
  }
  const ids = async (lang) => [...(await (await get(env, `/search?q=zorblat&lang=${lang}`)).text()).matchAll(/class="card"[^>]*data-video-id="([^"]+)"/g)].map((m) => m[1])
  const en = await ids('en')
  const n = counts.statements
  const es = await ids('es')
  const ko = await ids('ko')
  assert.equal(counts.statements, n, 'the Spanish and Korean pages come from the stored search: no D1 read')
  assert.deepEqual([...en].sort(), [...es].sort(), 'the same videos for every reader')
  assert.ok(en.indexOf('es000000001') > 2 && en.indexOf('ko000000001') > 2, `English reader: the Spanish and Korean videos move down (${en.join(' ')})`)
  assert.equal(es[0], 'es000000001', 'Spanish reader: the Spanish video leads')
  assert.equal(ko[0], 'ko000000001', 'Korean reader: the Korean video leads')
  assert.equal(en.length, rows.length, 'nothing dropped')
  // newest is newest: no reader's order
  const newest = async (lang) => [...(await (await get(env, `/search?q=zorblat&sort=new&lang=${lang}`)).text()).matchAll(/class="card"[^>]*data-video-id="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(await newest('en'), await newest('es'))
})

test('search with a tier: a small tier lists all its matches and its Shorts row from the tier walk; a large tier is capped and the page says so', async () => {
  edgeStore.clear()
  const { env, db } = world()
  db.exec(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score, language) VALUES ('${CH(30)}', '@ind', 'Industry', 'J', 1, 60, 'en'), ('${CH(31)}', '@bea', 'Beauty', 'Y', 1, 60, 'en')`)
  const v = db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, content_type, is_short, channel_only, live_status)
    VALUES (?,?,?,?,600,?,1,'review',?,0,'none')`)
  const f = db.prepare(`INSERT INTO video_fts (rowid, video_id, title, description, summary_en, summary_zh) VALUES (?,?,?,'','','')`)
  const add = (id, ch, tier, title, short = 0) => {
    v.run(id, CH(ch), title, iso(Date.now() - HOUR), tier, short)
    f.run(BigInt(M.ftsRowid(id)), id, title)
  }
  db.exec('BEGIN')
  // 2,100 beauty videos fill the 2,000 best matches of "makeup"; tier J's and tier K's say it in longer titles
  for (let i = 0; i < 2100; i++) add(`y${String(i).padStart(10, '0')}`, 31, 'Y', `makeup look ${i}`)
  const jLong = Array.from({ length: 5 }, (_, i) => `j${String(i).padStart(10, '0')}`)
  jLong.forEach((id, i) => add(id, 30, 'J', `the business of makeup in the industry this year, a report on brands ${i}`))
  const jShorts = Array.from({ length: 4 }, (_, i) => `s${String(i).padStart(10, '0')}`)
  jShorts.forEach((id, i) => add(id, 30, 'J', `industry makeup news, a short with a longer title ${i}`, 1))
  for (let i = 0; i < 3; i++) add(`k${String(i).padStart(10, '0')}`, 0, 'K', `the house and its makeup line, a long talk about the brand ${i}`)
  // tier K grows past TIER_WALK_MAX (the seed's 1,200 and these)
  const k = db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, content_type, is_short, channel_only, live_status) VALUES (?,?,'Video',?,600,'K',0,'runway',0,0,'none')`)
  for (let i = 0; i < q.TIER_WALK_MAX; i++) k.run(`K${String(i).padStart(10, '0')}`, CH(0), iso(Date.now() - 2 * HOUR))
  db.exec('COMMIT')
  const page = async (path) => (await get(env, path)).text()
  const cards = (html) => [...html.matchAll(/class="card"[^>]*data-video-id="([^"]+)"/g)].map((m) => m[1])
  const note = 'These filters were applied to the 2,000 best matches'
  const small = await page('/search?q=makeup&tier=J')
  assert.deepEqual(cards(small).sort(), [...jLong].sort(), 'every long match of tier J')
  assert.ok(jShorts.every((id) => small.includes(id)), 'the Shorts row: tier J’s Shorts')
  assert.ok(!small.includes(note))
  const large = await page('/search?q=makeup&tier=K')
  assert.deepEqual(cards(large), [], 'the 2,000 best matches hold none of tier K’s')
  assert.ok(large.includes(note), 'the page says the filter was applied to the best matches only')
  assert.ok(!(await page('/search?q=makeup')).includes(note), 'no filter, no note')
})

