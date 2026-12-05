// The name index pages (src/lib/name-index.ts, /names/houses, /names/designers, /names/seasons): what kind of brand a
// house name is, the seasons' order, a page's lists and pages, the cron's pass in slices (the row budget per run, a page
// written when its last list is done, a new pass once a day, a pause after D1 refused work), and the routes (markup,
// chips, canonical, structured data, the page clamp, an empty or old KV, the home shelves' "More", /browse, the sitemap).
// D1 is faked with node:sqlite (migrations/ applied to an in-memory database), KV with a Map; the Worker is bundled with
// esbuild first, as src/lib/sitemap.test.mjs does. Run: node --test src/lib/name-index.test.mjs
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
    contents: [
      "export * as ni from './name-index.ts'",
      "export { default as app } from '../index.tsx'",
      "export { keptSearch } from './edge-key.ts'",
      "export { canonicalUrl } from './seo.ts'",
      "export { staticPaths } from './sitemap.ts'",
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
const { ni } = M
globalThis.caches = undefined // no edge cache: every page request renders

const NOW = Date.parse('2026-11-29T12:00:00Z')
const HOUR = 3_600_000
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
let nv = 0
/** A sample video (home-names.ts NameSample): cats and format, the rest plain. */
const sv = (cats, fmt = 'review', more = {}) => ({
  video_id: `s${String(++nv).padStart(10, '0')}`,
  title: 'A video',
  published_at: iso(NOW - 400 * 86_400_000),
  duration_sec: 600,
  content_type: fmt,
  cats,
  fashion_relevance: 2,
  band_rank: 1,
  tier: 'D',
  ...more,
})
const many = (k, cats, fmt) => Array.from({ length: k }, () => sv(cats, fmt))

// ---------------------------------------------------------------- pure parts

test('brandKind: fashion houses, then clothing labels; beauty, shoes, watches and jewellery by their share; else other', () => {
  assert.deepEqual(ni.brandKind([...many(40, 'apparel'), ...many(10, 'apparel', 'runway'), ...many(50, 'makeup')]), { kind: 'fashion' })
  assert.deepEqual(ni.brandKind([...many(97, 'apparel'), ...many(3, 'footwear')]), { kind: 'fashion', group: 'label' })
  assert.deepEqual(ni.brandKind([...many(95, 'makeup'), ...many(5, 'fragrance,apparel')]), { kind: 'beauty' })
  assert.deepEqual(ni.brandKind([...many(90, 'footwear'), ...many(10, 'apparel')]), { kind: 'shoes' })
  assert.deepEqual(ni.brandKind([...many(60, 'watches'), ...many(40, 'jewelry')]), { kind: 'watches' })
  // eyewear (Ray-Ban), and a name whose labels split under half each way (Disney): other
  assert.deepEqual(ni.brandKind([...many(90, 'eyewear'), ...many(10, 'apparel')]), { kind: 'other' })
  assert.deepEqual(ni.brandKind([...many(45, 'apparel'), ...many(40, 'makeup'), ...many(15, 'footwear')]), { kind: 'other' })
  // nothing labeled: other
  assert.deepEqual(ni.brandKind([]), { kind: 'other' })
  assert.deepEqual(ni.brandKind(many(5, null)), { kind: 'other' })
})

test('showMonth: seasons newest show first, interleaved as the calendar shows them; undated names after', () => {
  const names = ['SS26', 'Pre-Fall 2026', 'FW26', 'Couture SS26', 'Resort 2027', 'Couture FW26', 'SS27', 'Pre-Spring 2026', 'SS99', 'FW05', 'Odd']
  const sorted = names.slice().sort((a, b) => (ni.showMonth(b) ?? -1) - (ni.showMonth(a) ?? -1))
  assert.deepEqual(sorted, ['SS27', 'Couture FW26', 'Resort 2027', 'FW26', 'Couture SS26', 'Pre-Fall 2026', 'SS26', 'Pre-Spring 2026', 'FW05', 'SS99', 'Odd'])
  assert.equal(ni.showMonth('Odd'), null)
})

test('buildIndex: houses then clothing labels by count, seasons by show, others by count; at most maxPerKind each', () => {
  const card = (slug, name, count, kind, more = {}) => ({ slug, type: 'house', name, count, cover: `v-${slug}`, kind, ...more })
  const v = ni.buildIndex(
    'houses',
    [
      card('uniqlo', 'Uniqlo', 9000, 'fashion', { group: 'label' }),
      card('chanel', 'Chanel', 14000, 'fashion'),
      card('mac', 'MAC', 8000, 'beauty'),
      card('dior', 'Dior', 13000, 'fashion'),
      card('zara', 'Zara', 4700, 'fashion', { group: 'label' }),
      ...Array.from({ length: ni.INDEX.maxPerKind + 5 }, (_, i) => card(`b${i}`, `B${i}`, 100 - i / 1000, 'beauty')),
    ],
    NOW,
  )
  assert.deepEqual(v.kinds.fashion.map((x) => x.slug), ['chanel', 'dior', 'uniqlo', 'zara'])
  assert.equal(v.kinds.fashion[2].group, 'label')
  assert.equal(v.kinds.fashion[0].kind, undefined, 'the chip is not stored on the tile')
  assert.equal(v.kinds.beauty.length, ni.INDEX.maxPerKind)
  assert.equal(v.kinds.beauty[0].slug, 'mac')
  assert.deepEqual(v.kinds.shoes, [])
  const s = ni.buildIndex('seasons', ['SS26', 'FW26', 'SS27', 'Odd'].map((n, i) => ({ slug: n.toLowerCase(), type: 'season', name: n, count: 10 + i, cover: '', kind: 'season' })), NOW)
  assert.deepEqual(s.kinds.season.map((x) => x.name), ['SS27', 'FW26', 'SS26', 'Odd'])
})

test('indexPage: pages of INDEX.page; a page past the last reads as the last', () => {
  const list = Array.from({ length: 130 }, (_, i) => ({ slug: `n${i}` }))
  assert.deepEqual([ni.indexPage(list, 1).cards.length, ni.indexPage(list, 1).pages], [60, 3])
  assert.equal(ni.indexPage(list, 3).cards.length, 10)
  assert.deepEqual([ni.indexPage(list, 8).page, ni.indexPage(list, 8).cards[0].slug], [3, 'n120'])
  assert.deepEqual([ni.indexPage([], 4).page, ni.indexPage([], 4).pages, ni.indexPage([], 4).cards.length], [1, 1, 0])
})

test('addresses: a chip of the page only, the first chip and page 1 without parameters; the edge key keeps the same', () => {
  assert.equal(ni.kindParam('houses', 'beauty'), 'beauty')
  assert.equal(ni.kindParam('houses', 'fashion'), undefined, 'the first chip is the plain page')
  assert.equal(ni.kindParam('houses', 'style'), undefined, "another page's chip")
  assert.equal(ni.kindParam('designers', 'designer'), undefined)
  assert.equal(ni.indexHref('houses'), '/names/houses')
  assert.equal(ni.indexHref('houses', 'beauty', 3), '/names/houses?kind=beauty&page=3')
  assert.equal(ni.indexHref('seasons', 'season', 2), '/names/seasons?page=2')
  assert.equal(ni.indexHref('houses', 'bogus', 1), '/names/houses')
  assert.deepEqual(ni.indexPaths(), [
    '/names/houses', '/names/houses?kind=beauty', '/names/houses?kind=shoes', '/names/houses?kind=watches', '/names/houses?kind=other',
    '/names/designers',
    '/names/seasons', '/names/seasons?kind=style', '/names/seasons?kind=era', '/names/seasons?kind=item', '/names/seasons?kind=material', '/names/seasons?kind=technique',
  ])
  const kept = (path, qs) => M.keptSearch(path, new URLSearchParams(qs))
  assert.equal(kept('/names/houses', 'utm_source=x&kind=beauty&page=99&fbclid=1'), `?kind=beauty&page=${ni.INDEX.maxPage}`)
  assert.equal(kept('/names/houses', 'kind=fashion&page=1'), '')
  assert.equal(kept('/names/houses', 'kind=style&page=2'), '?page=2')
  assert.equal(kept('/names/seasons', 'kind=style'), '?kind=style')
  assert.equal(M.canonicalUrl('https://fashiontube.org', '/names/houses?kind=beauty&page=2&utm=1'), 'https://fashiontube.org/names/houses?kind=beauty&page=2')
})

test('sitemap: the index pages and their chips are in the pages file, and robots.txt lets crawlers in', () => {
  const paths = M.staticPaths({ AGENT_ACCESS: '1' })
  for (const p of ni.indexPaths()) assert.ok(paths.includes(p), p)
  const robots = readFileSync(join(here, '..', '..', 'public', 'robots.txt'), 'utf8')
  const star = robots.split(/\n\s*\n/).find((b) => /User-agent: \*/.test(b))
  const rules = [...star.matchAll(/^Disallow: (.+)$/gm)].map((m) => new RegExp('^' + m[1].replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')))
  for (const p of ni.indexPaths()) assert.ok(!rules.some((re) => re.test(p)), `robots.txt allows ${p}`)
})

// ---------------------------------------------------------------- the world: names, their links and videos

const CH = 'UC0000000000000000000000'
const VID = (i) => `v${String(i).padStart(10, '0')}`
/** House kinds by i % 6: a house that shows, a clothing label, beauty, shoes, watches, eyewear. */
const HOUSE_CATS = [['apparel', 'runway'], ['apparel', 'review'], ['makeup', 'tutorial'], ['footwear', 'review'], ['watches', 'review'], ['eyewear', 'review']]

function world({ houses = 130, links = 20 } = {}) {
  const db = new DatabaseSync(':memory:')
  const dir = join(here, '..', '..', 'migrations')
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) db.exec(readFileSync(join(dir, f), 'utf8'))
  db.prepare(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score) VALUES (?, '@a', 'A', 'P', 0, 80)`).run(CH)
  const ent = db.prepare(`INSERT INTO entities (slug, type, name, count) VALUES (?, ?, ?, ?)`)
  const vid = db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, content_type, cats, fashion_relevance, is_short, channel_only, live_status)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 3, ?, 0, 'none')`)
  const link = db.prepare(`INSERT INTO video_entities (slug, video_id, type) VALUES (?, ?, ?)`)
  let n = 0
  /** A name with `k` videos of its own (count = k unless given). */
  const name = (slug, type, label, k, { cats = 'apparel', fmt = 'runway', tier = 'P', title = label, count = k, short = 0 } = {}) => {
    ent.run(slug, type, label, count)
    for (let j = 0; j < k; j++) {
      const id = VID(++n)
      vid.run(id, CH, `${title} ${j}`, iso(NOW - (n % 900) * HOUR), short ? 40 : 600, tier, fmt, cats, short)
      link.run(slug, id, type)
    }
  }
  db.exec('BEGIN')
  for (let i = 0; i < houses; i++) {
    const [cats, fmt] = HOUSE_CATS[i % 6]
    name(`house-${i}`, 'house', `House ${i}`, links, { cats, fmt, count: 1000 - i })
  }
  name('tiny-house', 'house', 'Tiny House', 4) // under INDEX.minVideos: not listed
  for (let i = 0; i < 12; i++) name(`designer-${i}`, 'designer', `Designer ${i}`, 8, { fmt: 'interview', count: 500 - i })
  // a designer whom only a creator's titles name: a creator's picture (loose cover), never left out; one whom no title
  // names (another house's show tagged with them): kept, without a picture
  name('creator-only', 'designer', 'Creator Only', 6, { tier: 'A', title: 'Creator Only reviewed', fmt: 'review', count: 100 })
  name('unnamed', 'designer', 'Unnamed Designer', 6, { title: 'Another House show', count: 90 })
  for (const [i, s] of ['SS26', 'FW26', 'SS27', 'Couture FW26', 'Resort 2027'].entries()) name(s.toLowerCase().replace(/ /g, '-'), 'season', s, 6, { count: 50 + i })
  for (const s of ['minimalism', 'streetwear']) name(s, 'style', s, 6, { fmt: 'history', tier: 'D' })
  name('1990s', 'era', '1990s', 6, { fmt: 'history', tier: 'Q' })
  name('trench coat', 'item', 'trench coat', 6)
  name('silk', 'material', 'silk', 6)
  // every link a Short: no sample, a tile without a picture
  name('draping', 'technique', 'draping', 6, { short: 1 })
  db.exec('COMMIT')
  const fail = { when: null }
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => {
      if (fail.when && fail.when(sql, args)) throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.')
      const results = db.prepare(sql).all(...args).map((r) => ({ ...r }))
      return { results, success: true, meta: { rows_read: results.length * (sql.includes('video_entities') ? 2 : 1) } }
    },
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
    delete: async (k) => void kv.delete(k),
  }
  const ASSETS = { fetch: async () => new Response('', { status: 404 }) }
  return { env: { DB, RL, ASSETS, AI_PROVIDER: 'mock' }, db, kv, fail }
}

async function fullPass(w, now = NOW) {
  const runs = []
  for (let i = 0; i < 60; i++) {
    const r = await ni.runNameIndex(w.env, { now, startedMs: Date.now() })
    runs.push(r)
    if (r.finished || !r.ok || r.skipped) break
  }
  return runs
}
const stored = (w, index) => JSON.parse(w.kv.get(ni.indexKey(index)))

// ---------------------------------------------------------------- the pass

test('a full pass: slices within the row budget, each page written when its lists are done, kinds and covers', async () => {
  const w = world({ links: 200 })
  const runs = await fullPass(w)
  assert.ok(runs.at(-1).finished, JSON.stringify(runs.at(-1)))
  assert.ok(runs.length >= 3, 'the 130 houses alone take three runs (60 samples of 200 links fit in one)')
  assert.ok(runs.every((r) => r.ok && r.rows <= ni.INDEX.runRows), 'no run reads more than its budget')
  assert.deepEqual(runs.flatMap((r) => r.wrote), ['houses', 'designers', 'seasons'])
  // houses: by kind, the house that does not reach INDEX.minVideos left out
  const h = stored(w, 'houses')
  const counts = Object.fromEntries(Object.entries(h.kinds).map(([k, l]) => [k, l.length]))
  assert.deepEqual(counts, { fashion: 44, beauty: 22, shoes: 22, watches: 21, other: 21 })
  assert.ok(!JSON.stringify(h).includes('tiny-house'))
  // fashion: the houses that show (i % 6 = 0) by count, then the clothing labels (i % 6 = 1), marked
  const firstLabel = h.kinds.fashion.findIndex((x) => x.group === 'label')
  assert.equal(firstLabel, 22)
  assert.ok(h.kinds.fashion.slice(0, 22).every((x) => Number(x.slug.split('-')[1]) % 6 === 0))
  assert.deepEqual(h.kinds.fashion.slice(0, 3).map((x) => x.slug), ['house-0', 'house-6', 'house-12'])
  // every tile has a cover, no video is the cover of two tiles of a page
  for (const index of ni.INDEX_KEYS) {
    const all = Object.values(stored(w, index).kinds).flat()
    const covers = all.map((x) => x.cover).filter(Boolean)
    assert.equal(new Set(covers).size, covers.length, `${index}: covers unique`)
  }
  const d = stored(w, 'designers').kinds.designer
  assert.equal(d.length, 14)
  assert.ok(d.find((x) => x.slug === 'creator-only').cover, 'a designer without an editorial picture keeps a (loose) cover')
  assert.equal(d.find((x) => x.slug === 'unnamed').cover, '', 'a picture that does not name the designer is not theirs')
  const s = stored(w, 'seasons').kinds
  assert.deepEqual(s.season.map((x) => x.name), ['SS27', 'Couture FW26', 'Resort 2027', 'FW26', 'SS26'])
  assert.deepEqual(Object.keys(s), ['season', 'style', 'era', 'item', 'material', 'technique'])
  assert.equal(s.technique[0].cover, '', 'no long video: a tile without a picture')
  // the state: the pass done, its counts; the next pass waits a day
  const st = JSON.parse(w.kv.get(ni.STATE_KEY))
  assert.equal(st.pass, null)
  assert.equal(st.last_pass.counts.houses.fashion, 44)
  assert.ok(st.last_pass.loose >= 1 && st.last_pass.none === 2, JSON.stringify(st.last_pass))
  assert.equal(st.last_pass.rows, runs.reduce((a, r) => a + r.rows, 0))
  assert.equal((await ni.runNameIndex(w.env, { now: NOW + 23 * HOUR })).skipped, 'waiting')
  const next = await ni.runNameIndex(w.env, { now: NOW + 25 * HOUR, startedMs: Date.now() })
  assert.ok(next.started && next.pass === 2)
})

test('D1 refusing work: the run stops, keeps what it had, pauses 15 minutes, then goes on where it was', async () => {
  const w = world({ links: 200 })
  const r1 = await ni.runNameIndex(w.env, { now: NOW, startedMs: Date.now() })
  assert.ok(r1.ok && !r1.finished)
  w.fail.when = (sql) => sql.includes('video_entities')
  const r2 = await ni.runNameIndex(w.env, { now: NOW + 5 * 60_000, startedMs: Date.now() })
  assert.equal(r2.ok, false)
  assert.match(r2.error, /overloaded/)
  w.fail.when = null
  assert.equal((await ni.runNameIndex(w.env, { now: NOW + 10 * 60_000, startedMs: Date.now() })).skipped, 'paused')
  const rest = await fullPass(w, NOW + 25 * 60_000)
  assert.ok(rest.at(-1).finished)
  assert.equal(stored(w, 'houses').kinds.fashion.length, 44, 'nothing lost, nothing twice')
  // the kill switch and the cron's conditions
  assert.equal(await ni.scheduledNameIndex({ ...w.env, NAME_INDEX_ENABLED: '0' }, { startedMs: Date.now() }), undefined)
  assert.equal((await ni.scheduledNameIndex(w.env, { startedMs: Date.now() - 200_000 })).skipped, 'late')
  assert.equal((await ni.scheduledNameIndex(w.env, { startedMs: Date.now(), refused: true })).skipped, 'refused')
  assert.equal((await ni.scheduledNameIndex(w.env, { startedMs: Date.now(), busy: true })).skipped, 'busy')
})

// ---------------------------------------------------------------- the pages

async function get(env, path, lang = 'en') {
  const pending = []
  const ctx = { waitUntil: (p) => void pending.push(p), passThroughOnException() {} }
  const res = await M.app.fetch(new Request(`http://localhost${path}`, { headers: { cookie: `lang=${lang}` } }), env, ctx)
  const html = await res.text()
  await Promise.all(pending)
  return { status: res.status, html }
}
const tiles = (html) => [...html.matchAll(/<a class="tile tile--name" href="\/e\/([^"]+)"/g)].map((m) => decodeURIComponent(m[1]))
const canonical = (html) => /<link rel="canonical" href="([^"]+)"/.exec(html)?.[1]
const ld = (html) => JSON.parse(/<script type="application\/ld\+json">([^<]*)<\/script>/.exec(html)[1])

test('the pages from KV: chips with counts, tiles to name pages, canonical, structured data, the page clamp, 404', async () => {
  const w = world({ houses: 400 })
  await fullPass(w)
  // fashion: 67 houses (i % 6 = 0), then 67 labels: three pages
  const p1 = await get(w.env, '/names/houses')
  assert.equal(p1.status, 200)
  assert.match(p1.html, /<h1 class="page-head__title">Houses<\/h1>/)
  assert.equal(tiles(p1.html).length, ni.INDEX.page)
  assert.equal(tiles(p1.html)[0], 'house-0')
  for (const [k, n] of [['beauty', 67], ['shoes', 67], ['watches', 66], ['other', 66]])
    assert.ok(p1.html.includes(`href="/names/houses?kind=${k}"`) && p1.html.includes(`<span class="chip__count">${n}</span>`), k)
  assert.match(p1.html, /class="chip is-active" href="\/names\/houses" aria-current="page">Fashion houses<span class="chip__count">134<\/span>/)
  assert.equal(canonical(p1.html), 'http://localhost/names/houses')
  assert.match(p1.html, /<title>Houses · FashionTube<\/title>/)
  assert.match(p1.html, /name="description" content="Fashion houses on FashionTube: 134, each with its own page/)
  assert.ok(p1.html.includes('rel="next" href="/names/houses?page=2"'))
  assert.ok(!p1.html.includes('Other clothing brands'), 'page 1 holds houses only')
  const g = ld(p1.html)['@graph']
  assert.equal(g[0]['@type'], 'CollectionPage')
  assert.equal(g[0].mainEntity['@type'], 'ItemList')
  assert.equal(g[0].mainEntity.numberOfItems, 134)
  assert.deepEqual(g[0].mainEntity.itemListElement[0], { '@type': 'ListItem', position: 1, name: 'House 0', url: 'http://localhost/e/house-0' })
  assert.equal(g[1]['@type'], 'BreadcrumbList')
  // page 2 goes on with the houses, then the clothing labels under their heading; positions go on from page 1
  const p2 = await get(w.env, '/names/houses?page=2')
  assert.match(p2.html, /<title>Houses · Page 2 · FashionTube<\/title>/)
  assert.equal(ld(p2.html)['@graph'][0].mainEntity.itemListElement[0].position, 61)
  const at = p2.html.indexOf('Other clothing brands')
  assert.ok(at > 0)
  assert.ok(tiles(p2.html.slice(0, at)).every((s) => Number(s.split('-')[1]) % 6 === 0))
  assert.ok(tiles(p2.html.slice(at)).every((s) => Number(s.split('-')[1]) % 6 === 1))
  // page 3 is all labels: its heading on top; a page past the last reads as the last and names it as canonical
  const p3 = await get(w.env, '/names/houses?page=3')
  const p8 = await get(w.env, '/names/houses?page=8&utm_source=x')
  assert.ok(p3.html.indexOf('Other clothing brands') < p3.html.indexOf('tile tile--name'))
  assert.deepEqual(tiles(p8.html), tiles(p3.html))
  assert.equal(canonical(p8.html), 'http://localhost/names/houses?page=3')
  assert.ok(!p8.html.includes('rel="next"'))
  // a chip: its own list, title and canonical; another page's chip reads as the first
  const beauty = await get(w.env, '/names/houses?kind=beauty')
  assert.equal(tiles(beauty.html)[0], 'house-2')
  assert.match(beauty.html, /<title>Houses · Beauty · FashionTube<\/title>/)
  assert.equal(canonical(beauty.html), 'http://localhost/names/houses?kind=beauty')
  assert.equal(ld(beauty.html)['@graph'][1].itemListElement.length, 3, 'breadcrumbs: home, houses, beauty')
  const wrong = await get(w.env, '/names/houses?kind=style')
  assert.deepEqual(tiles(wrong.html), tiles(p1.html))
  assert.equal(canonical(wrong.html), 'http://localhost/names/houses')
  // designers: one list, no chips; seasons: its chips, the names that are stored in lower case start with a capital
  const d = await get(w.env, '/names/designers')
  assert.ok(!d.html.includes('names-kinds'))
  assert.equal(tiles(d.html).length, 14)
  const s = await get(w.env, '/names/seasons?kind=item', 'zh')
  assert.match(s.html, /<span class="tile__name" dir="auto">Trench coat<\/span>/)
  assert.match(s.html, /<span class="tile__count">6 个视频<\/span>/)
  const tech = await get(w.env, '/names/seasons?kind=technique')
  assert.match(tech.html, /<span class="tile__img tile__img--none" aria-hidden="true">D<\/span>/)
  assert.equal((await get(w.env, '/names/brands')).status, 404)
  assert.equal((await get(w.env, '/names/Houses')).status, 404)
})

test('counts with thousands separators in the reader’s language', async () => {
  const w = world({ houses: 0 })
  w.kv.set(ni.indexKey('designers'), JSON.stringify({ v: 1, at: NOW, kinds: { designer: [{ slug: 'karl', type: 'designer', name: 'Karl Lagerfeld', count: 14254, cover: VID(1) }] } }))
  assert.match((await get(w.env, '/names/designers')).html, /14,254 videos/)
  assert.match((await get(w.env, '/names/designers', 'de')).html, /14\.254 Videos/)
})

test('nothing stored yet: the home shelf’s tiles, else its pills, else a line; other chips say the list is being made', async () => {
  const w = world({ houses: 0 })
  const homeNames = { at: NOW, houses: [{ slug: 'chanel', type: 'house', name: 'Chanel', count: 14000, cover: VID(1) }], designers: [], topics: [] }
  w.kv.set('home:v1', JSON.stringify({ at: NOW, v: { rows: [], covers: {}, tierCounts: {}, houses: [], designers: [{ slug: 'karl', type: 'designer', name: 'Karl Lagerfeld', count: 9 }], topics: [], names: homeNames } }))
  const h = await get(w.env, '/names/houses')
  assert.equal(h.status, 200)
  assert.deepEqual(tiles(h.html), ['chanel'])
  assert.ok(!h.html.includes('names-kinds'), 'no chips without counts')
  assert.match(h.html, /name="description" content="Fashion houses with the most videos first/)
  const d = await get(w.env, '/names/designers')
  assert.match(d.html, /class="chip chip--entity" href="\/e\/karl"/)
  const s = await get(w.env, '/names/seasons')
  assert.match(s.html, /This list is still being put together/)
  const b = await get(w.env, '/names/houses?kind=beauty')
  assert.equal(b.status, 200)
  assert.match(b.html, /This list is still being put together/)
  // an unreadable value is no value
  w.kv.set(ni.indexKey('houses'), '{"v":0}')
  assert.deepEqual(tiles((await get(w.env, '/names/houses')).html), ['chanel'])
  // KV failing altogether: the page still answers
  const broken = { ...w.env, RL: { get: async () => { throw new Error('kv down') }, put: async () => undefined } }
  assert.equal((await get(broken, '/names/designers')).status, 200)
})

test('the way in: the home name shelves have "More" to their index pages, /browse lists the three', async () => {
  const w = world({ houses: 0 })
  const tile = (slug, type) => ({ slug, type, name: slug, count: 10, cover: VID(slug.length) })
  const names = {
    at: Date.now(),
    houses: ['a', 'bb', 'ccc', 'dddd'].map((s) => tile(s, 'house')),
    designers: ['e', 'ff', 'ggg', 'hhhh'].map((s) => tile(s, 'designer')),
    topics: ['ss26', 'fw26', 'minimalism', '1990s'].map((s) => tile(s, 'season')),
  }
  w.kv.set('home:v1', JSON.stringify({ at: Date.now(), v: { rows: [[], [], [], [], [], [], [], [], [], []], covers: {}, tierCounts: {}, houses: [], designers: [], topics: [], names } }))
  const home = await get(w.env, '/')
  for (const [id, href] of [['names-houses', '/names/houses'], ['names-designers', '/names/designers'], ['names-topics', '/names/seasons']]) {
    const part = home.html.slice(home.html.indexOf(`id="${id}"`))
    assert.match(part.slice(0, 600), new RegExp(`<a class="section__more" href="${href}">More</a>`), id)
  }
  const browse = await get(w.env, '/browse', 'zh-Hant')
  for (const href of ['/names/houses', '/names/designers', '/names/seasons']) assert.ok(browse.html.includes(`href="${href}"`), href)
  assert.ok(browse.html.includes('時裝屋、設計師與時裝季'))
})
