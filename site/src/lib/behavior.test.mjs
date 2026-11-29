// Anonymous viewing statistics (lib/behavior.ts): plays per day, video and interface language (bh_video_lang_day,
// migration 0013) next to the plays per day and video (bh_video_day, 0004); the prune; the read for translating the
// most-watched videos into their viewers' languages (hotVideoLangs) and its query plan; and the beacon route, where the
// language comes from. D1 is faked with node:sqlite (migrations/ applied to an in-memory database); the Worker code is
// bundled with esbuild first, as home-page.test.mjs does. Run: node --test src/lib/*.test.mjs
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
    contents: ["export * as B from './behavior.ts'", "export { etDay } from './format.ts'", "export { default as app } from '../index.tsx'"].join('\n'),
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
const { B, etDay, app } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)

const KIDS = 'kidsvideo01' // mfk = 1
const UNSURE = 'unsurevid01' // mfk NULL (not known yet)
const DAY = '2026-11-21'

function world() {
  const sq = new DatabaseSync(':memory:')
  const dir = join(here, '..', '..', 'migrations')
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) sq.exec(readFileSync(join(dir, f), 'utf8'))
  sq.exec(`INSERT INTO channels (channel_id, name, tier, band_rank) VALUES ('UCa', 'A', 'P', 0)`)
  const v = sq.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, mfk) VALUES (?, 'UCa', ?, '2026-11-01T00:00:00Z', 600, 'P', 0, ?)`)
  for (const id of ['videoAAAAAA', 'videoBBBBBB', 'videoCCCCCC']) v.run(id, id, 0)
  v.run(KIDS, KIDS, 1)
  v.run(UNSURE, UNSURE, null)
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: sq.prepare(sql).all(...args).map((r) => ({ ...r })), success: true }),
    first: async () => sq.prepare(sql).get(...args) ?? null,
    run: async () => (sq.prepare(sql).run(...args), { success: true }),
  })
  const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) }
  const q = (sql) => sq.prepare(sql).all().map((r) => ({ ...r }))
  return { sq, DB, q }
}

const play = (v, extra = {}) => ({ t: 'w', v, play: 1, s: 30, end: 0, sw: [0], sr: [], ss: [], ...extra })
const langRows = (q) => q(`SELECT day, video_id, lang, plays FROM bh_video_lang_day ORDER BY day, video_id, lang`)
const plays = (q) => q(`SELECT video_id, plays FROM bh_video_day ORDER BY video_id`)

test('a play adds 1 under the interface language, in the same batch as bh_video_day', async () => {
  const { DB, q } = world()
  assert.equal(await B.writeBeacon(DB, [play('videoAAAAAA')], 'ja', DAY), 2) // two rows written: the video, the video + language
  assert.deepEqual(langRows(q), [{ day: DAY, video_id: 'videoAAAAAA', lang: 'ja', plays: 1 }])
  assert.deepEqual(plays(q), [{ video_id: 'videoAAAAAA', plays: 1 }])
  // the same language again adds up; one beacon counts a video's play once, as bh_video_day does
  await B.writeBeacon(DB, [play('videoAAAAAA'), play('videoAAAAAA', { s: 5 })], 'ja', DAY)
  assert.deepEqual(langRows(q), [{ day: DAY, video_id: 'videoAAAAAA', lang: 'ja', plays: 2 }])
  assert.deepEqual(plays(q), [{ video_id: 'videoAAAAAA', plays: 2 }])
})

test('two languages on one video are two rows; their sum is the plays in bh_video_day', async () => {
  const { DB, q } = world()
  await B.writeBeacon(DB, [play('videoAAAAAA')], 'en', DAY)
  await B.writeBeacon(DB, [play('videoAAAAAA'), play('videoBBBBBB')], 'zh-Hant', DAY)
  await B.writeBeacon(DB, [play('videoAAAAAA')], 'zh-Hant', DAY)
  assert.deepEqual(langRows(q), [
    { day: DAY, video_id: 'videoAAAAAA', lang: 'en', plays: 1 },
    { day: DAY, video_id: 'videoAAAAAA', lang: 'zh-Hant', plays: 2 },
    { day: DAY, video_id: 'videoBBBBBB', lang: 'zh-Hant', plays: 1 },
  ])
  assert.deepEqual(plays(q), [{ video_id: 'videoAAAAAA', plays: 3 }, { video_id: 'videoBBBBBB', plays: 1 }])
})

test('a Made For Kids video, one whose status is unknown and an unknown video add nothing', async () => {
  const { DB, q } = world()
  assert.equal(await B.writeBeacon(DB, [play(KIDS), play(UNSURE), play('notInTheDb1')], 'en', DAY), 0)
  assert.deepEqual(langRows(q), [])
  assert.deepEqual(plays(q), [])
})

test('a click that opens a Made For Kids video, or comes from one, is not counted; others are', async () => {
  const { DB, q } = world()
  const click = (src, k, target) => ({ t: 'c', src, k, target, pos: 1 })
  assert.equal(await B.writeBeacon(DB, [click('search', 'toys', KIDS), click('related', KIDS, 'videoAAAAAA'), click('related', 'videoAAAAAA', KIDS)], 'en', DAY), 0)
  assert.equal(await B.writeBeacon(DB, [click('search', 'dior', 'videoAAAAAA'), click('related', 'videoAAAAAA', 'videoBBBBBB'), click('search', 'x', UNSURE)], 'en', DAY), 3)
  assert.deepEqual(q(`SELECT target FROM bh_click_day ORDER BY target`).map((r) => r.target), [UNSURE, 'videoAAAAAA', 'videoBBBBBB'])
})

test('a language outside the 11 adds nothing, and the play still counts in bh_video_day', async () => {
  const { DB, q } = world()
  for (const lang of ['xx', 'EN', 'zh-TW', 'pt-BR', '', null, undefined, 42]) {
    assert.equal(await B.writeBeacon(DB, [play('videoAAAAAA')], lang, DAY), 1, String(lang))
  }
  assert.deepEqual(langRows(q), [])
  assert.deepEqual(plays(q), [{ video_id: 'videoAAAAAA', plays: 8 }])
  // every one of the 11 is recorded
  for (const lang of ['en', 'zh-Hant', 'ja', 'ko', 'es', 'pt', 'de', 'fr', 'it', 'ar', 'zh']) await B.writeBeacon(DB, [play('videoBBBBBB')], lang, DAY)
  assert.equal(q(`SELECT COUNT(*) AS n FROM bh_video_lang_day WHERE video_id = 'videoBBBBBB'`)[0].n, 11)
})

test('an event that is not a play adds nothing under the language (watch time, segments and clicks still count)', async () => {
  const { DB, q } = world()
  // a later flush of the same page view: seconds and segments, play 0
  assert.equal(await B.writeBeacon(DB, [play('videoAAAAAA', { play: 0, s: 40, sw: [1] })], 'fr', DAY), 1)
  await B.writeBeacon(DB, [{ t: 'c', src: 'search', k: 'dior', target: 'videoBBBBBB', pos: 1 }], 'fr', DAY)
  assert.deepEqual(langRows(q), [])
  assert.deepEqual(q(`SELECT video_id, plays, watch_s FROM bh_video_day`), [{ video_id: 'videoAAAAAA', plays: 0, watch_s: 40 }])
  assert.equal(q(`SELECT COUNT(*) AS n FROM bh_click_day`)[0].n, 1)
})

test('prune removes days past the retention from bh_video_lang_day too', async () => {
  const { DB, q } = world()
  const now = new Date('2026-11-21T17:00:00Z')
  const old = etDay(new Date(now.getTime() - (B.BH_RETENTION_DAYS + 1) * 86_400_000))
  const kept = etDay(new Date(now.getTime() - (B.BH_RETENTION_DAYS - 1) * 86_400_000))
  for (const day of [old, kept, DAY]) await B.writeBeacon(DB, [play('videoAAAAAA')], 'ko', day)
  await B.pruneBehavior(DB, now)
  assert.deepEqual(langRows(q).map((r) => r.day), [kept, DAY])
  assert.deepEqual(q(`SELECT day FROM bh_video_day ORDER BY day`).map((r) => r.day), [kept, DAY])
})

test('hotVideoLangs: the most-played videos of the last days, each with its plays per language', async () => {
  const { DB, q } = world()
  const now = new Date('2026-11-21T17:00:00Z') // 12:00 ET on 11-21
  const write = async (day, v, lang, n) => {
    for (let i = 0; i < n; i++) await B.writeBeacon(DB, [play(v)], lang, day)
  }
  await write('2026-11-21', 'videoAAAAAA', 'en', 2)
  await write('2026-11-20', 'videoAAAAAA', 'ja', 3)
  await write('2026-11-15', 'videoAAAAAA', 'ko', 1) // 7 days: 11-15 to 11-21
  await write('2026-11-21', 'videoBBBBBB', 'es', 4)
  await write('2026-11-19', 'videoBBBBBB', 'ar', 4)
  await write('2026-11-21', 'videoCCCCCC', 'de', 1)
  await write('2026-11-14', 'videoCCCCCC', 'de', 20) // older than 7 days: not read
  assert.deepEqual(await B.hotVideoLangs(DB, 7, 10, now), [
    { video_id: 'videoBBBBBB', plays: 8, langs: [{ lang: 'ar', plays: 4 }, { lang: 'es', plays: 4 }] },
    { video_id: 'videoAAAAAA', plays: 6, langs: [{ lang: 'ja', plays: 3 }, { lang: 'en', plays: 2 }, { lang: 'ko', plays: 1 }] },
    { video_id: 'videoCCCCCC', plays: 1, langs: [{ lang: 'de', plays: 1 }] },
  ])
  assert.deepEqual((await B.hotVideoLangs(DB, 7, 1, now)).map((r) => r.video_id), ['videoBBBBBB'])
  assert.deepEqual(await B.hotVideoLangs(DB, 1, 10, now), [
    { video_id: 'videoBBBBBB', plays: 4, langs: [{ lang: 'es', plays: 4 }] },
    { video_id: 'videoAAAAAA', plays: 2, langs: [{ lang: 'en', plays: 2 }] },
    { video_id: 'videoCCCCCC', plays: 1, langs: [{ lang: 'de', plays: 1 }] },
  ])
  assert.equal((await B.hotVideoLangs(DB, 8, 10, now))[0].video_id, 'videoCCCCCC') // 11-14 is in an 8-day window
  assert.deepEqual(await B.hotVideoLangs(DB, 7, 10, new Date('2027-06-01T12:00:00Z')), [])
  // the plan: a primary-key range on day, never a scan of the table
  const plan = q(`EXPLAIN QUERY PLAN ${B.HOT_LANGS.replace('?1', `'2026-11-15'`).replace('?2', '10')}`).map((r) => r.detail)
  assert.ok(plan.some((d) => /^SEARCH bh_video_lang_day USING PRIMARY KEY \(day>\?\)$/.test(d)), plan.join(' | '))
  assert.ok(!plan.some((d) => /SCAN bh_video_lang_day/.test(d)), plan.join(' | '))
})

test('the beacon route counts the play under the language the request resolves to (cookie, Accept-Language, en)', async () => {
  const { DB, q } = world()
  const send = async (headers, url = 'http://localhost/api/b') => {
    const pending = []
    const ctx = { waitUntil: (p) => void pending.push(p), passThroughOnException() {} }
    const res = await app.fetch(
      new Request(url, {
        method: 'POST',
        body: JSON.stringify({ e: [play('videoAAAAAA')] }),
        headers: { 'content-type': 'text/plain;charset=UTF-8', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 'sec-fetch-site': 'same-origin', ...headers },
      }),
      { DB, RL: { get: async () => null, put: async () => {} }, ASSETS: { fetch: async () => new Response('', { status: 404 }) } },
      ctx,
    )
    assert.equal(res.status, 204)
    assert.equal(res.headers.get('set-cookie'), null, 'the beacon sets no cookie')
    await Promise.all(pending)
  }
  await send({ cookie: 'lang=ja', 'accept-language': 'en-US,en;q=0.9' }) // chosen language (cookie) beats the browser's
  await send({ 'accept-language': 'ko-KR,ko;q=0.9,en;q=0.5' }) // no choice: the browser's language
  await send({ cookie: 'lang=zh-TW' }) // an alias in the cookie: the code it means
  await send({}) // nothing: en
  await send({ 'accept-language': 'sv-SE' }) // a language without strings: en
  await send({ 'user-agent': 'curl/8.4.0 (x86_64-apple-darwin23.0)' }) // a bot: nothing at all
  const today = etDay()
  assert.deepEqual(langRows(q), [
    { day: today, video_id: 'videoAAAAAA', lang: 'en', plays: 2 },
    { day: today, video_id: 'videoAAAAAA', lang: 'ja', plays: 1 },
    { day: today, video_id: 'videoAAAAAA', lang: 'ko', plays: 1 },
    { day: today, video_id: 'videoAAAAAA', lang: 'zh-Hant', plays: 1 },
  ])
  assert.deepEqual(plays(q), [{ video_id: 'videoAAAAAA', plays: 5 }])
})

test('one beacon adds at most an hour of watch time, all its videos together, and at most 4 videos', async () => {
  const { DB, q } = world()
  const ids = ['videoAAAAAA', 'videoBBBBBB', 'videoCCCCCC']
  // three videos claiming an hour each (parseBeacon caps each at 3600): together one hour, given in the order played
  await B.writeBeacon(DB, ids.map((v) => play(v, { s: 3600 })), 'en', DAY)
  assert.deepEqual(q(`SELECT video_id, plays, watch_s FROM bh_video_day ORDER BY video_id`), [
    { video_id: 'videoAAAAAA', plays: 1, watch_s: 3600 },
    { video_id: 'videoBBBBBB', plays: 1, watch_s: 0 },
    { video_id: 'videoCCCCCC', plays: 1, watch_s: 0 },
  ])
  assert.equal(B.MAX_BEACON_S, 3600)
  // a real Shorts beacon (three Shorts and the one on screen) is untouched
  const w2 = world()
  await B.writeBeacon(w2.DB, [play('videoAAAAAA', { s: 40 }), play('videoBBBBBB', { s: 40 }), play('videoCCCCCC', { s: 25 })], 'en', DAY)
  assert.equal(w2.q(`SELECT SUM(watch_s) AS s FROM bh_video_day`)[0].s, 105)
  // more than MAX_WATCH_VIDEOS videos handed straight to writeBeacon (parseBeacon would have dropped them): 4 written
  const w3 = world()
  const more = ['videoDDDDDD', 'videoEEEEEE']
  const ins = w3.sq.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, mfk) VALUES (?, 'UCa', ?, '2026-11-01T00:00:00Z', 600, 'P', 0, 0)`)
  for (const id of more) ins.run(id, id)
  await B.writeBeacon(w3.DB, [...ids, ...more].map((v) => play(v, { s: 10 })), null, DAY)
  assert.equal(w3.q(`SELECT COUNT(*) AS n FROM bh_video_day`)[0].n, B.MAX_WATCH_VIDEOS)
})

test('the beacon route: per visitor, the rate-limit binding drops beacons past RATE_BEACON_PER_MIN with 204, under its own key', async () => {
  const { DB, q } = world()
  const counts = new Map()
  const RATE = {
    async limit({ key, delta = 1 }) {
      const n = (counts.get(key) ?? 0) + delta
      if (n > 6000) return { success: false } // RATE_UNITS a minute per key, as wrangler.jsonc configures it
      counts.set(key, n)
      return { success: true }
    },
  }
  const env = { DB, RATE, RATE_BEACON_PER_MIN: '5', RL: { get: async () => null, put: async () => {} }, ASSETS: { fetch: async () => new Response('', { status: 404 }) } }
  const send = async (ip) => {
    const pending = []
    const res = await app.fetch(
      new Request('http://localhost/api/b', {
        method: 'POST',
        body: JSON.stringify({ e: [play('videoAAAAAA')] }),
        headers: { 'content-type': 'text/plain;charset=UTF-8', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': ip },
      }),
      env,
      { waitUntil: (p) => void pending.push(p), passThroughOnException() {} },
    )
    await Promise.all(pending)
    return res
  }
  // 5 a minute in this test (the default is 30; the isolate's own count, also 30, stays out of the way)
  for (let i = 0; i < 8; i++) assert.equal((await send('203.0.113.50')).status, 204, `beacon ${i + 1}`)
  assert.deepEqual(plays(q), [{ video_id: 'videoAAAAAA', plays: 5 }], 'the 6th to 8th beacons were dropped')
  assert.deepEqual([...counts.keys()], ['beacon:203.0.113.50'], 'its own key; a beacon counts in no page class')
  assert.equal(counts.get('beacon:203.0.113.50'), 5 * 1200, 'each beacon weighs RATE_UNITS / 5')
  // another visitor is not affected
  await send('198.51.100.50')
  assert.deepEqual(plays(q), [{ video_id: 'videoAAAAAA', plays: 6 }])
  // without the binding (local tests, a missing binding) beacons still pass
  const { RATE: _, ...noBinding } = env
  const pending = []
  const res = await app.fetch(
    new Request('http://localhost/api/b', { method: 'POST', body: JSON.stringify({ e: [play('videoBBBBBB')] }), headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 'cf-connecting-ip': '203.0.113.50' } }),
    noBinding,
    { waitUntil: (p) => void pending.push(p), passThroughOnException() {} },
  )
  await Promise.all(pending)
  assert.equal(res.status, 204)
  assert.equal(plays(q).find((r) => r.video_id === 'videoBBBBBB')?.plays, 1)
})
