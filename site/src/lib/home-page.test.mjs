// The home page across a deploy: the stored value (KV home:v1) is one for every language and has more candidates than
// the shelves show; each reader's cards are chosen at render (lib/home-pick.ts). Checked here:
//   - a value stored now keeps, in `rows`, exactly what the statements returned before the lists grew (code from
//     before reads only `rows`, so it renders the value as it did; a rollback needs no new key),
//   - a value stored before (no `tail`, cards without channel_language) renders as it did,
//   - a new value: each reader gets readable cards first, and the Live shelf only when a stream is readable.
// D1 is faked with node:sqlite (migrations/ applied to an in-memory database, a fixture inserted), KV with a Map; the
// Worker code is bundled with esbuild first, as src/access/access.test.mjs does. Run: node --test src/lib/*.test.mjs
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
    contents: ["export { default as app, refreshHome } from '../index.tsx'", "export * as q from './db.ts'", "export { readable } from './home-pick.ts'"].join('\n'),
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
const { q } = M

const HOUR = 3_600_000
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const ago = (h) => iso(Date.now() - h * HOUR)
const CH = (i) => `UC${String(i).padStart(22, '0')}`
const VID = (kind, i) => `${kind}${String(i).padStart(10 - kind.length, '0')}x`.slice(0, 11)

/** 50 channels, languages in a fixed cycle (en most, then ja, ko, multi, fr, zh, one without a language). */
const LANGS = ['en', 'ja', 'en', 'ko', 'multi', 'en', 'ja', 'fr', 'zh', null]
function seed(db) {
  const ch = db.prepare(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score, language) VALUES (?,?,?,?,?,?,?)`)
  const v = db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, content_type, shelf, is_short, channel_only,
      live_status, actual_start, scheduled_start) VALUES (?,?,?,?,?,?,0,?,?,?,0,?,?,?)`)
  for (let i = 0; i < 50; i++) {
    ch.run(CH(i), `@ch${i}`, `Channel ${i}`, 'P', 0, 50 + ((i * 7) % 50), LANGS[i % LANGS.length])
    v.run(VID('r', i), CH(i), `Runway ${i}`, ago(2 + i), 900, 'P', 'runway', 'runway', 0, 'none', null, null)
    v.run(VID('b', i), CH(i), `Beauty ${i}`, ago(3 + i), 600, 'P', 'tutorial', 'beauty', 0, 'none', null, null)
    v.run(VID('s', i), CH(i), `Short ${i}`, ago(1 + i / 10), 40, 'P', 'short', null, 1, 'none', null, null)
  }
  // live: two Japanese streams and a Korean one; upcoming: a Japanese one in 2 h, an English one in 3 h
  v.run(VID('l', 1), CH(1), 'Live 1', ago(1), 0, 'P', 'live', null, 0, 'live', ago(1), null)
  v.run(VID('l', 6), CH(6), 'Live 6', ago(2), 0, 'P', 'live', null, 0, 'live', ago(2), null)
  v.run(VID('l', 3), CH(3), 'Live 3', ago(3), 0, 'P', 'live', null, 0, 'live', ago(3), null)
  v.run(VID('u', 11), CH(11), 'Soon 11', ago(5), 0, 'P', 'live', null, 0, 'upcoming', null, iso(Date.now() + 2 * HOUR))
  v.run(VID('u', 2), CH(2), 'Soon 2', ago(5), 0, 'P', 'live', null, 0, 'upcoming', null, iso(Date.now() + 3 * HOUR))
}

function world() {
  const db = new DatabaseSync(':memory:')
  const dir = join(here, '..', '..', 'migrations')
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) db.exec(readFileSync(join(dir, f), 'utf8'))
  seed(db)
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args).map((r) => ({ ...r })), success: true }),
    first: async (col) => {
      const r = db.prepare(sql).get(...args)
      return r ? (col ? r[col] : { ...r }) : null
    },
    run: async () => (db.prepare(sql).run(...args), { success: true }),
  })
  const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) }
  const kv = new Map()
  const RL = {
    get: async (k, type) => (kv.has(k) ? (type === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
    put: async (k, val) => void kv.set(k, val),
  }
  const ASSETS = { fetch: async () => new Response('', { status: 404 }) }
  return { env: { DB, RL, ASSETS, AI_PROVIDER: 'mock' }, kv, DB }
}

/** The home page for one reader: card ids per section (`sec-<key>`), in page order. */
async function page(env, lang) {
  const pending = []
  const ctx = { waitUntil: (p) => void pending.push(p), passThroughOnException() {} }
  const res = await M.app.fetch(new Request('http://localhost/', { headers: { cookie: `lang=${lang}` } }), env, ctx)
  assert.equal(res.status, 200)
  const html = await res.text()
  await Promise.all(pending)
  const out = {}
  for (const part of html.split('<section class="section" id="sec-').slice(1)) {
    out[part.slice(0, part.indexOf('"'))] = [...part.matchAll(/data-video-id="([^"]+)"/g)].map((m) => m[1])
  }
  return out
}

/** What the route did before 2026-11-21 with the lists it was given (index.tsx at d771d04). */
function before(rows) {
  const [live, upcoming, ...rest] = rows
  const latest = rest.pop() ?? []
  const shorts = rest.pop() ?? []
  const seen = new Set()
  const take = (list, n) => {
    const got = []
    for (const x of list) {
      if (got.length >= n) break
      if (seen.has(x.video_id)) continue
      seen.add(x.video_id)
      got.push(x)
    }
    return got
  }
  const out = {}
  const streams = take([...live, ...upcoming].slice(0, 6), 6)
  if (streams.length) out.live = streams
  q.HOME_SECTIONS.forEach((s, i) => (out[s.key] = take(rest[i] ?? [], 6)))
  out.shorts = shorts
  out.latest = take(latest, 12)
  for (const k of Object.keys(out)) {
    if (!out[k].length) delete out[k]
    else out[k] = out[k].map((x) => x.video_id)
  }
  return out
}
const strip = ({ channel_language, channel_category, cats, ...card }) => card

test('a value stored now: `rows` are what the statements returned before the lists grew; the rest is in `tail`', async () => {
  const { env, kv, DB } = world()
  await M.refreshHome(env)
  const stored = JSON.parse(kv.get('home:v1')).v
  const now = Date.now()
  // the statements as the home page ran them at d771d04 (same limits, no language column)
  const old = await q.batchCards(DB, [
    q.liveNowStmt(DB, 6, now, 24 * HOUR),
    q.upcomingStmt(DB, 6, now),
    ...q.HOME_SECTIONS.map((s) => q.homeSectionStmt(DB, s, 12, now)),
    q.shortsRankedStmt(DB, 12, 0, now),
    q.latestFeaturedDiverseStmt(DB, 36, 1),
  ])
  assert.equal(stored.rows.length, old.length)
  assert.deepEqual(stored.rows.map((l) => l.map(strip)), old)
  assert.equal(stored.tail.length, old.length)
  // the fixture has more candidates than the old limits for the runway and beauty shelves, Shorts and latest
  for (const i of [2, 6, 8, 9]) assert.ok(stored.tail[i].length > 0, `tail ${i}`)
  for (const list of [...stored.rows, ...stored.tail]) for (const x of list) assert.ok('channel_language' in x)
  // code from before renders it exactly as it rendered a value of its own
  const oldValue = { ...stored, rows: old }
  delete oldValue.tail
  assert.deepEqual(before(stored.rows), before(oldValue.rows))
})

test('a value stored before (no tail, no languages) renders as before, for every reader', async () => {
  const { env, kv } = world()
  await M.refreshHome(env)
  const box = JSON.parse(kv.get('home:v1'))
  const old = { ...box.v, rows: box.v.rows.map((l) => l.map(strip)) }
  delete old.tail
  kv.set('home:v1', JSON.stringify({ at: Date.now(), v: old }))
  const want = before(old.rows)
  assert.ok(want.live?.length > 0, 'the fixture has a Live shelf')
  for (const lang of ['en', 'ja', 'zh-Hant', 'ko', 'ar']) assert.deepEqual(await page(env, lang), want, lang)
})

test('a new value: readable cards first on every shelf; Live only for readers who can follow a stream', async () => {
  const { env, kv } = world()
  await M.refreshHome(env)
  const { rows, tail } = JSON.parse(kv.get('home:v1')).v
  const langOf = new Map([...rows, ...tail].flat().map((x) => [x.video_id, x.channel_language]))
  const shown = {}
  for (const lang of ['en', 'ja', 'ko', 'zh', 'zh-Hant', 'es']) {
    const p = (shown[lang] = await page(env, lang))
    for (const [key, list] of Object.entries(p)) {
      const ok = list.map((id) => M.readable(langOf.get(id), lang))
      // never a readable card after one that is not
      assert.deepEqual(ok, [...ok].sort((a, b) => Number(b) - Number(a)), `${lang} ${key}`)
      if (key === 'live') assert.ok(ok.every(Boolean), `${lang}: Live holds readable streams only`)
    }
    // same number of cards per shelf as before: the fixture has enough candidates
    assert.equal(p.runway.length, 6, `${lang} runway`)
    assert.equal(p.shorts.length, 12, `${lang} shorts`)
    assert.equal(p.latest.length, 12, `${lang} latest`)
  }
  // live (by channel score), then upcoming (soonest first): ja streams for ja readers, the ko stream for ko readers,
  // the en one (channel 2) for everyone
  assert.deepEqual(shown.ja.live, [VID('l', 6), VID('l', 1), VID('u', 11), VID('u', 2)])
  assert.deepEqual(shown.ko.live, [VID('l', 3), VID('u', 2)])
  assert.deepEqual(shown.en.live, [VID('u', 2)])
  assert.deepEqual(shown.es.live, [VID('u', 2)])
  // zh and zh-Hant read the same channels
  assert.deepEqual(shown.zh, shown['zh-Hant'])
  // a ja reader's runway shelf: ja, en, multi and the channel without a language, in the shelf's own order
  for (const id of shown.ja.runway) assert.ok(['ja', 'en', 'multi', null].includes(langOf.get(id)), id)
  // no video twice on one page
  for (const lang of Object.keys(shown)) {
    const all = Object.values(shown[lang]).flat()
    assert.equal(new Set(all).size, all.length, lang)
  }
})

test('nothing readable live or upcoming: no Live shelf for that reader', async () => {
  const { env, kv } = world()
  await M.refreshHome(env)
  const box = JSON.parse(kv.get('home:v1'))
  // only the Japanese streams stay
  const keep = (l) => l.filter((x) => x.channel_language === 'ja')
  box.v.rows[0] = keep(box.v.rows[0])
  box.v.rows[1] = keep(box.v.rows[1])
  box.v.tail[0] = keep(box.v.tail[0])
  box.v.tail[1] = keep(box.v.tail[1])
  kv.set('home:v1', JSON.stringify(box))
  assert.equal((await page(env, 'en')).live, undefined)
  assert.deepEqual((await page(env, 'ja')).live, [VID('l', 6), VID('l', 1), VID('u', 11)])
})

test('watches and reselling (2026-11-29): behind every other card on the home shelves, the Shorts row and the /shorts feed', async () => {
  const { env, kv, DB } = world()
  // channel 0 (en, the best-scoring runway and Short) becomes a watch brand; channel 5 (en) a jeweller whose Short is a watch
  await DB.prepare(`UPDATE channels SET category = 'watch', score = 100 WHERE channel_id = ?`).bind(CH(0)).run()
  await DB.prepare(`UPDATE channels SET category = 'jewelry', score = 100 WHERE channel_id = ?`).bind(CH(5)).run()
  await DB.prepare(`UPDATE videos SET cats = 'watches' WHERE video_id = ?`).bind(VID('s', 5)).run()
  await M.refreshHome(env)
  const { rows, tail } = JSON.parse(kv.get('home:v1')).v
  const [, , runway] = rows.map((l, i) => l.concat(tail[i]))
  assert.equal(runway[0].video_id, VID('r', 0), 'the watch brand ranks first in the stored candidates')
  assert.equal(runway[0].channel_category, 'watch')
  for (const lang of ['en', 'ja']) {
    const p = await page(env, lang)
    assert.ok(!p.runway.includes(VID('r', 0)), `${lang}: the watch brand's runway video only fills`)
    assert.ok(!p.shorts.includes(VID('s', 0)) && !p.shorts.includes(VID('s', 5)), `${lang}: Shorts row`)
    assert.equal(p.runway.length, 6)
    assert.equal(p.shorts.length, 12)
  }
  // the /shorts feed: both at the end of the stored order, which still holds every Short
  const feed = JSON.parse(kv.get('shorts:ranked:v1')).v
  assert.equal(feed.length, 50)
  assert.deepEqual(feed.slice(-2).sort(), [VID('s', 0), VID('s', 5)].sort())
})

/** The name sections of one page: per section title, its tiles (slug, cover, count line) or its pills (slugs). */
async function nameSections(env, lang) {
  const pending = []
  const ctx = { waitUntil: (p) => void pending.push(p), passThroughOnException() {} }
  const res = await M.app.fetch(new Request('http://localhost/', { headers: { cookie: `lang=${lang}` } }), env, ctx)
  const html = await res.text()
  await Promise.all(pending)
  const out = {}
  for (const part of html.split('<section class="section"').slice(1)) {
    const title = /<h2 class="section__title">([^<]*)</.exec(part)?.[1]
    const tiles = [...part.matchAll(/class="tile tile--name" href="\/e\/([^"]+)"[\s\S]*?vi_webp\/([^/]+)\/hq720[\s\S]*?class="tile__count">([\s\S]*?)<\/span>/g)]
    const pills = [...part.matchAll(/class="chip chip--entity" href="\/e\/([^"]+)"/g)].map((m) => m[1])
    if (tiles.length) out[title] = { tiles: tiles.map((m) => ({ slug: m[1], cover: m[2], count: m[3].replace(/<!-- -->/g, '') })) }
    else if (pills.length) out[title] = { pills }
  }
  return out
}

test('name shelves (2026-11-29): picture tiles of fashion houses, the latest seasons first; a value from before keeps its pills', async () => {
  const { env, kv, DB } = world()
  await DB.prepare(`UPDATE videos SET cats = 'apparel' WHERE video_id LIKE 'r%'`).run()
  await DB.prepare(`UPDATE videos SET cats = 'makeup' WHERE video_id LIKE 'b%'`).run()
  const ent = async (slug, type, name, count, ids) => {
    await DB.prepare(`INSERT INTO entities (slug, type, name, count) VALUES (?,?,?,?)`).bind(slug, type, name, count).run()
    for (const id of ids) await DB.prepare(`INSERT INTO video_entities (slug, video_id, type) VALUES (?,?,?)`).bind(slug, id, type).run()
  }
  const r = (...i) => i.map((x) => VID('r', x))
  const b = (...i) => i.map((x) => VID('b', x))
  // four houses that show (runway videos with clothes), a beauty brand larger than all of them, one designer
  await ent('chanel', 'house', 'Chanel', 4000, r(0, 1, 2))
  await ent('dior', 'house', 'Dior', 3500, r(3, 4))
  await ent('prada', 'house', 'Prada', 3000, r(5, 6))
  await ent('gucci', 'house', 'Gucci', 2000, r(7, 8))
  await ent('mac', 'house', 'MAC', 9000, b(0, 1, 2, 3))
  await ent('karl-lagerfeld', 'designer', 'Karl Lagerfeld', 10, r(0))
  // seasons (by count the oldest first), a style and an era
  for (const [i, s] of ['SS24', 'FW24', 'SS25', 'FW25', 'SS26'].entries()) await ent(s.toLowerCase(), 'season', s, 900 - i * 100, r(10 + i))
  await ent('minimalism', 'style', 'minimalism', 50, r(20))
  await ent('1990s', 'era', '1990s', 40, r(21))
  await M.refreshHome(env)
  const stored = JSON.parse(kv.get('home:v1')).v
  assert.deepEqual(stored.names.houses.map((x) => x.slug), ['chanel', 'dior', 'prada', 'gucci'])
  // the pills of before stay in the value (code from before draws them): largest first, MAC included
  assert.deepEqual(stored.houses.map((x) => x.slug), ['mac', 'chanel', 'dior', 'prada', 'gucci'])
  const now = await nameSections(env, 'en')
  assert.deepEqual(now.Houses.tiles.map((x) => x.slug), ['chanel', 'dior', 'prada', 'gucci'])
  assert.equal(now.Houses.tiles[0].count, '4,000 videos')
  // the newest shown seasons first, then the style and the era; each tile of this shelf says what it is
  const topics = now['Seasons, styles &amp; eras'].tiles
  assert.deepEqual(topics.map((x) => x.slug), ['ss26', 'fw25', 'ss25', 'fw24', 'minimalism', '1990s'])
  assert.equal(topics[0].count, 'Season · 500 videos')
  // one designer is too few for a shelf of pictures: its pill, as before
  assert.deepEqual(now.Designers, { pills: ['karl-lagerfeld'] })
  // no picture twice
  const covers = Object.values(now).flatMap((s) => (s.tiles ?? []).map((x) => x.cover))
  assert.equal(new Set(covers).size, covers.length)
  assert.equal(covers.length, 10)
  // a value stored before 2026-11-29 (no names): the pills, as before
  const box = JSON.parse(kv.get('home:v1'))
  delete box.v.names
  kv.set('home:v1', JSON.stringify(box))
  const before = await nameSections(env, 'en')
  assert.deepEqual(before.Houses, { pills: ['mac', 'chanel', 'dior', 'prada', 'gucci'] })
  assert.ok(before['Seasons, styles &amp; eras'].pills.length > 0)
})

test('name shelves: the cron keeps the stored names for 6 hours, then computes them again', async () => {
  const { env, kv, DB } = world()
  await DB.prepare(`INSERT INTO entities (slug, type, name, count) VALUES ('chanel', 'house', 'Chanel', 10)`).run()
  await DB.prepare(`UPDATE videos SET cats = 'apparel' WHERE video_id = ?`).bind(VID('r', 0)).run()
  await DB.prepare(`INSERT INTO video_entities (slug, video_id) VALUES ('chanel', ?)`).bind(VID('r', 0)).run()
  await M.refreshHome(env)
  assert.deepEqual(JSON.parse(kv.get('home:v1')).v.names.houses.map((x) => x.slug), ['chanel'])
  const age = (hours) => {
    const box = JSON.parse(kv.get('home:v1'))
    box.v.names.at = Date.now() - hours * HOUR
    box.v.names.houses[0].name = 'KEPT'
    kv.set('home:v1', JSON.stringify(box))
  }
  age(5)
  await M.refreshHome(env)
  assert.equal(JSON.parse(kv.get('home:v1')).v.names.houses[0].name, 'KEPT')
  age(7)
  await M.refreshHome(env)
  assert.equal(JSON.parse(kv.get('home:v1')).v.names.houses[0].name, 'Chanel')
})
