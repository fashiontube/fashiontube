// How long the edge keeps a page (lib/edge-key.ts pageLife, src/index.tsx edge HTML cache): one video's page (/v/<id>,
// /shorts/<id>) is fresh 3 days and kept 7 since 11-26 (were 6 hours and a day); every other page as before. A video's
// copy older than 6 hours is served only once the video is found still on the site, so a removed video's page does not
// live on for days. D1 is faked with node:sqlite (migrations/ applied to an in-memory database), KV with a Map, the
// edge cache (caches.default) with a Map; the Worker is bundled with esbuild first, as src/lib/hardening.test.mjs does.
// Run: node --test src/lib/edge-life.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const out = await build({
  stdin: {
    contents: ["export { default as app } from '../index.tsx'", "export * as ek from './edge-key.ts'"].join('\n'),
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
const { ek } = M

// ---------------------------------------------------------------- the edge cache, faked (match, put, delete)
const edgeStore = new Map()
const urlOf = (req) => (typeof req === 'string' ? req : req.url)
globalThis.caches = {
  default: {
    async match(req) {
      const e = edgeStore.get(urlOf(req))
      return e ? new Response(e.body, { status: e.status, headers: e.headers }) : undefined
    },
    async put(req, res) {
      edgeStore.set(urlOf(req), { body: await res.arrayBuffer(), status: res.status, headers: [...res.headers] })
    },
    async delete(req) {
      return edgeStore.delete(urlOf(req))
    },
  },
}
/** The stored copies of one path (every language and rail variant; not the re-render markers), by key. */
const copiesOf = (path) => [...edgeStore.entries()].filter(([k]) => new URL(k).pathname === path && !new URL(k).searchParams.has('__refresh'))
const header = (entry, name) => new Headers(entry.headers).get(name)
/** Make the stored copies of a path look `ms` old. */
function age(path, ms) {
  for (const [, e] of copiesOf(path)) e.headers = e.headers.map(([k, v]) => (k.toLowerCase() === 'x-stored-at' ? [k, String(Date.now() - ms)] : [k, v]))
}
const HOUR = 3_600_000
const DAY = 24 * HOUR
const CH = 'UC' + '0'.repeat(22)
const LONG = 'abcdefghij0'
const SHORT = 'abcdefghij1'
const OTHER = 'abcdefghij2'

function world({ refuseCheck = false } = {}) {
  const db = new DatabaseSync(':memory:')
  const dir = join(here, '..', '..', 'migrations')
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) db.exec(readFileSync(join(dir, f), 'utf8'))
  db.exec(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score) VALUES ('${CH}', '@a', 'A', 'K', 0, 80)`)
  const v = db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, content_type, is_short, channel_only, live_status)
    VALUES (?, ?, ?, ?, ?, 'K', 0, 'runway', ?, 0, 'none')`)
  v.run(LONG, CH, 'A long video', '2026-11-01T10:00:00Z', 600, 0)
  v.run(SHORT, CH, 'A Short', '2026-11-02T10:00:00Z', 30, 1)
  v.run(OTHER, CH, 'Another long video', '2026-11-03T10:00:00Z', 900, 0)
  const counts = { statements: 0, checks: 0 }
  const stmt = (sql, args = []) => {
    const isCheck = /^SELECT 1 AS x FROM videos WHERE video_id = \?1$/.test(sql)
    const go = () => {
      counts.statements++
      if (isCheck) {
        counts.checks++
        if (refuseCheck) throw new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.')
      }
    }
    return {
      bind: (...a) => stmt(sql, a),
      all: async () => (go(), { results: db.prepare(sql).all(...args).map((r) => ({ ...r })), success: true }),
      first: async (col) => {
        go()
        const r = db.prepare(sql).get(...args)
        return r ? (col ? r[col] : { ...r }) : null
      },
      run: async () => (go(), db.prepare(sql).run(...args), { success: true }),
    }
  }
  const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) }
  const kv = new Map()
  const RL = { get: async (k, type) => (kv.has(k) ? (type === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null), put: async (k, val) => void kv.set(k, val) }
  const ASSETS = { fetch: async () => new Response('', { status: 404 }) }
  return { env: { DB, RL, ASSETS, AI_PROVIDER: 'mock' }, db, counts }
}

/** One request, and everything it left behind (renders behind the response, cache writes), to the end. */
async function get(env, path, init = {}) {
  const pending = []
  const ctx = { waitUntil: (p) => void pending.push(p), passThroughOnException() {} }
  const res = await M.app.fetch(new Request(`https://fashiontube.org${path}`, init), env, ctx)
  await res.clone().arrayBuffer()
  while (pending.length) await Promise.all(pending.splice(0))
  return res
}

test('lifetimes: a video page is fresh 3 days and kept 7, checked after 6 hours; every other page as before', () => {
  for (const path of [`/v/${LONG}`, `/shorts/${SHORT}`]) {
    assert.deepEqual(ek.pageLife(path), { freshS: 259_200, updatingS: 604_800, keepS: 604_800, checkS: 21_600 }, path)
  }
  for (const path of ['/', '/t/K', `/c/@a`, '/e/chanel', '/shorts', '/search', `/v/${LONG}/x`, '/v/short']) {
    assert.deepEqual(ek.pageLife(path), { freshS: 300, updatingS: 3600, keepS: 86_400 }, path)
  }
  // the browser's own copy still lives a minute; only the edge copy lives longer
  assert.equal(ek.pageCacheControl(ek.pageLife(`/v/${LONG}`)), 'public, max-age=60, s-maxage=259200')
  assert.equal(ek.pageCacheControl(ek.pageLife('/t/K')), 'public, max-age=60, s-maxage=300')
})

test('a watch page and a Shorts page are stored for 7 days; the visitor is told max-age 60; other pages keep a day', async () => {
  edgeStore.clear()
  const { env } = world()
  for (const path of [`/v/${LONG}`, `/shorts/${SHORT}`]) {
    const res = await get(env, path)
    assert.equal(res.status, 200, path)
    assert.equal(res.headers.get('x-cache'), 'MISS', path)
    assert.equal(res.headers.get('cache-control'), 'public, max-age=60, s-maxage=259200', path)
    const copies = copiesOf(path)
    assert.equal(copies.length, 1, path)
    assert.equal(header(copies[0][1], 'cache-control'), 'public, s-maxage=604800', path)
    // the key: path, language, rail, ASSET_VERSION and the switches (the agent access is off by default: __ag=0); no
    // user agent
    const key = new URL(copies[0][0])
    assert.deepEqual([...key.searchParams.keys()].sort(), ['__ag', '__lang', '__rail', '__v'], path)
    assert.equal(key.searchParams.get('__ag'), '0')
  }
  await get(env, '/t/K')
  assert.equal(header(copiesOf('/t/K')[0][1], 'cache-control'), 'public, s-maxage=86400')
  // every user agent gets the same copy
  const bot = await get(env, `/v/${LONG}`, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' } })
  assert.equal(bot.headers.get('x-cache'), 'HIT')
  // the agent access on: the keys as before it had a switch, and a copy made while it was off is not served
  const on = await get({ ...env, AGENT_ACCESS: '1' }, `/v/${LONG}`)
  assert.equal(on.headers.get('x-cache'), 'MISS')
  const keys = copiesOf(`/v/${LONG}`).map(([k]) => [...new URL(k).searchParams.keys()].sort().join(','))
  assert.deepEqual(keys.sort(), ['__ag,__lang,__rail,__v', '__lang,__rail,__v'])
})

test('a 2-day-old copy is a HIT after one primary-key read; the next request in the same data centre reads nothing', async () => {
  edgeStore.clear()
  const { env, counts } = world()
  const first = await (await get(env, `/v/${LONG}`)).text()
  // younger than 6 hours: no read at all
  age(`/v/${LONG}`, 5 * HOUR)
  let n = counts.statements
  let res = await get(env, `/v/${LONG}`)
  assert.equal(res.headers.get('x-cache'), 'HIT')
  assert.equal(counts.statements, n)
  age(`/v/${LONG}`, 2 * DAY)
  n = counts.statements
  res = await get(env, `/v/${LONG}`)
  assert.equal(res.headers.get('x-cache'), 'HIT')
  assert.equal(res.headers.get('cache-control'), 'public, max-age=60, s-maxage=259200')
  assert.equal(await res.text(), first)
  assert.equal(counts.statements - n, 1, 'one read: is the video still there')
  n = counts.statements
  // another language's copy of the same video shares the check
  await get(env, `/v/${LONG}`, { headers: { 'Accept-Language': 'fr' } })
  const fr = copiesOf(`/v/${LONG}`).length
  assert.equal(fr, 2)
  age(`/v/${LONG}`, 2 * DAY)
  n = counts.statements
  for (const lang of ['en', 'fr']) assert.equal((await get(env, `/v/${LONG}`, { headers: { 'Accept-Language': lang } })).headers.get('x-cache'), 'HIT')
  assert.equal(counts.statements, n, 'the check was made within 6 hours: no read')
})

test('past 3 days the copy is served at once and rendered again behind the response (the edge drops it at 7 days by its stored s-maxage)', async () => {
  edgeStore.clear()
  const { env, counts } = world()
  await get(env, `/shorts/${SHORT}`)
  age(`/shorts/${SHORT}`, 4 * DAY)
  const n = counts.statements
  const res = await get(env, `/shorts/${SHORT}`)
  assert.equal(res.headers.get('x-cache'), 'UPDATING')
  assert.equal(res.headers.get('cache-control'), 'public, max-age=30')
  assert.ok(counts.statements - n > 1, 'the page was rendered again')
  const at = Number(header(copiesOf(`/shorts/${SHORT}`)[0][1], 'x-stored-at'))
  assert.ok(Date.now() - at < 60_000, 'a new copy is stored')
  assert.equal((await get(env, `/shorts/${SHORT}`)).headers.get('x-cache'), 'HIT')
  // a list page keeps its 5 minutes
  await get(env, '/t/K')
  age('/t/K', 10 * 60_000)
  assert.equal((await get(env, '/t/K')).headers.get('x-cache'), 'UPDATING')
})

test('a removed video: its copy older than 6 hours is dropped and the page answers 404', async () => {
  edgeStore.clear()
  const { env, db, counts } = world()
  for (const path of [`/v/${LONG}`, `/shorts/${SHORT}`]) {
    assert.equal((await get(env, path)).status, 200)
    db.prepare('DELETE FROM videos WHERE video_id = ?').run(path.slice(-11))
    // within 6 hours of its copy it is still served (as before 11-26, when copies were fresh 6 hours)
    age(path, 3 * HOUR)
    assert.equal((await get(env, path)).headers.get('x-cache'), 'HIT', path)
    age(path, 7 * HOUR)
    const checks = counts.checks
    const res = await get(env, path)
    assert.equal(res.status, 404, path)
    assert.equal(counts.checks - checks, 1, path)
    assert.equal(copiesOf(path).length, 0, `${path}: the copy is gone`)
    assert.equal((await get(env, path)).status, 404, path)
  }
  // the video next to it is untouched
  assert.equal((await get(env, `/v/${OTHER}`)).status, 200)
})

test('a removed video whose check is still fresh: the re-render behind the response (404) drops the copy', async () => {
  edgeStore.clear()
  const { env, db } = world()
  await get(env, `/v/${LONG}`)
  age(`/v/${LONG}`, 2 * DAY)
  assert.equal((await get(env, `/v/${LONG}`)).headers.get('x-cache'), 'HIT') // the check passes and is remembered
  db.prepare('DELETE FROM videos WHERE video_id = ?').run(LONG)
  age(`/v/${LONG}`, 4 * DAY)
  const res = await get(env, `/v/${LONG}`)
  assert.equal(res.headers.get('x-cache'), 'UPDATING', 'served once more while the page is rendered again')
  assert.equal(copiesOf(`/v/${LONG}`).length, 0, 'the 404 behind it dropped the copy')
  assert.equal((await get(env, `/v/${LONG}`)).status, 404)
})

test('D1 refusing the check serves the kept copy, as a failed render does', async () => {
  edgeStore.clear()
  const w = world({ refuseCheck: true })
  await get(w.env, `/v/${LONG}`)
  age(`/v/${LONG}`, 2 * DAY)
  const res = await get(w.env, `/v/${LONG}`)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('x-cache'), 'HIT')
  assert.equal(w.counts.checks, 1)
  assert.equal(copiesOf(`/v/${LONG}`).length, 1)
})

test('PLAYER_POSTER: the poster page under the keys as before; "0" (YouTube player at once) under keys of its own', async () => {
  edgeStore.clear()
  const { env } = world()
  const on = await (await get(env, `/v/${LONG}`)).text()
  assert.match(on, /<div class="player" data-poster/)
  assert.doesNotMatch(on.replace(/<noscript>[\s\S]*?<\/noscript>/g, ''), /<iframe/)
  const offEnv = { ...env, PLAYER_POSTER: '0' }
  const off = await (await get(offEnv, `/v/${LONG}`)).text()
  assert.match(off, /<iframe id="yt-player"/)
  assert.doesNotMatch(off, /data-poster|player__play/)
  assert.deepEqual(copiesOf(`/v/${LONG}`).map(([k]) => new URL(k).searchParams.get('__pp') ?? '-').sort(), ['-', '0'])
  // served again from the edge: each setting finds its own copy
  const again = await get(offEnv, `/v/${LONG}`)
  assert.equal(again.headers.get('x-cache'), 'HIT')
  assert.match(await again.text(), /<iframe id="yt-player"/)
  assert.match(await (await get(env, `/v/${LONG}`)).text(), /data-poster/)
  // other pages never carry it
  await get(offEnv, '/t/K')
  assert.ok(copiesOf('/t/K').every(([k]) => !new URL(k).searchParams.has('__pp')))
})
