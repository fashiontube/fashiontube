// The sitemap (src/lib/sitemap.ts): what is listed and what is not, chunking by rowid ranges, the row budget per run,
// resuming after D1 refused work, a new pass at most once a day, removed videos leaving with the next pass, unchanged
// files kept as they are, XML escaping, and every address exactly the canonical its page names. D1 is faked with
// node:sqlite (migrations/ applied to an in-memory database), KV with a Map, R2 with a Map; the Worker is bundled with
// esbuild first, as src/lib/hardening.test.mjs does. Run: node --test src/lib/sitemap.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const out = await build({
  stdin: {
    contents: ["export * as sm from './sitemap.ts'", "export { default as app } from '../index.tsx'", "export { default as worker } from '../ai/worker.ts'"].join('\n'),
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
const { sm } = M
globalThis.caches = undefined // no edge cache: every page request renders

const ORIGIN = 'https://fashiontube.org'
const NOW = Date.parse('2026-11-26T12:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const CH = (i) => `UC${String(i).padStart(22, '0')}`
const ALPHA = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz'
const VID = (i) => `${ALPHA[(i * 7) % 64]}${ALPHA[(i * 13) % 64]}${String(i).padStart(9, '0')}`
// names that need escaping or encoding (written with escapes: the published code is English only)
const CJK = '帽子' // two CJK characters
const ODD_SLUGS = ["levi's", 'a&b', 'x<y>z', `${CJK}-hat`, 'café']
const ODD_HANDLE = '@modeé-paris'

// ---------------------------------------------------------------- the world

const isShort = (i) => i % 10 === 0
const isChannelOnly = (i) => i % 7 === 0
const fetchedAt = (i) => (i % 3 === 0 ? null : iso(NOW - (i % 50) * HOUR))

function world({ videos = 25_000, names = 45_000 } = {}) {
  const db = new DatabaseSync(':memory:')
  const dir = join(here, '..', '..', 'migrations')
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) db.exec(readFileSync(join(dir, f), 'utf8'))
  const ch = db.prepare(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score) VALUES (?, ?, ?, 'K', 0, 80)`)
  ch.run(CH(0), '@alpha', 'Alpha')
  ch.run(CH(1), ODD_HANDLE, 'Mode')
  ch.run(CH(2), null, 'No handle')
  const v = db.prepare(`INSERT INTO videos (rowid, video_id, channel_id, title, published_at, duration_sec, tier, band_rank, content_type, is_short, channel_only, live_status, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, 'K', 0, 'runway', ?, ?, 'none', ?)`)
  db.exec('BEGIN')
  for (let i = 1; i <= videos; i++) v.run(i, VID(i), CH(i % 3), `Video ${i}`, iso(NOW - i * MIN), isShort(i) ? 30 : 600, isShort(i) ? 1 : 0, isChannelOnly(i) ? 1 : 0, fetchedAt(i))
  const e = db.prepare(`INSERT INTO entities (rowid, slug, type, name, count) VALUES (?, ?, 'house', ?, ?)`)
  for (let i = 1; i <= names; i++) {
    const slug = i <= ODD_SLUGS.length ? ODD_SLUGS[i - 1] : `name-${i}`
    e.run(i, slug, `Name ${i}`, i <= ODD_SLUGS.length ? 9 : i % 9)
  }
  db.exec('COMMIT')
  const counts = { statements: 0, maxRows: 0 }
  const fail = { when: null }
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => {
      counts.statements++
      if (fail.when && fail.when(sql, args)) throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.')
      const results = db.prepare(sql).all(...args).map((r) => ({ ...r }))
      counts.maxRows = Math.max(counts.maxRows, results.length)
      return { results, success: true, meta: { rows_read: results.length } }
    },
    first: async (col) => {
      counts.statements++
      const r = db.prepare(sql).get(...args)
      return r ? (col ? r[col] : { ...r }) : null
    },
    run: async () => (counts.statements++, db.prepare(sql).run(...args), { success: true }),
  })
  const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) }
  const kv = new Map()
  const kvWrites = { n: 0 }
  const RL = {
    get: async (k, type) => (kv.has(k) ? (type === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
    put: async (k, val) => void (kvWrites.n++, kv.set(k, val)),
    delete: async (k) => void kv.delete(k),
  }
  const SUBS = bucket()
  const ASSETS = { fetch: async () => new Response('', { status: 404 }) }
  const env = { DB, RL, SUBS, ASSETS, AI_PROVIDER: 'mock', CANONICAL_HOST: 'fashiontube.org', AGENT_ACCESS: '1' }
  return { env, db, counts, fail, kv, kvWrites, SUBS }
}

/** R2, faked: put / get (with onlyIf If-None-Match; body or arrayBuffer) / head / delete. */
function bucket() {
  const m = new Map()
  let n = 0
  const meta = (key, o) => ({ key, size: o.body.byteLength, etag: o.etag, httpEtag: `"${o.etag}"`, uploaded: o.uploaded, httpMetadata: o.httpMetadata })
  return {
    m,
    puts: [],
    async put(key, value, opts) {
      const body = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value)
      m.set(key, { body, etag: `e${++n}`, uploaded: new Date(NOW), httpMetadata: opts?.httpMetadata })
      this.puts.push(key)
    },
    async get(key, opts) {
      const o = m.get(key)
      if (!o) return null
      const inm = opts?.onlyIf instanceof Headers ? opts.onlyIf.get('if-none-match') : null
      if (inm && inm === `"${o.etag}"`) return meta(key, o)
      return { ...meta(key, o), body: new Response(o.body).body, arrayBuffer: async () => o.body.slice().buffer }
    },
    async head(key) {
      const o = m.get(key)
      return o ? meta(key, o) : null
    },
    async delete(key) {
      m.delete(key)
    },
  }
}

/** Runs until the pass ends; every run's report. */
async function fullPass(w, now = NOW) {
  const runs = []
  for (let i = 0; i < 50; i++) {
    const r = await sm.runSitemap(w.env, { now, startedMs: Date.now() })
    runs.push(r)
    if (r.finished || !r.ok || r.skipped) break
  }
  return runs
}
const xmlUnescape = (s) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e])
/** A stored file's text and its <url> entries. */
function readFile(w, name) {
  const o = w.SUBS.m.get(`sitemaps/${name}`)
  assert.ok(o, `${name} exists`)
  const text = name.endsWith('.gz') ? gunzipSync(Buffer.from(o.body)).toString('utf8') : new TextDecoder().decode(o.body)
  const urls = [...text.matchAll(/<(?:url|sitemap)><loc>([^<]*)<\/loc>(?:<lastmod>([^<]*)<\/lastmod>)?<\/(?:url|sitemap)>/g)].map((m) => ({ loc: xmlUnescape(m[1]), lastmod: m[2] }))
  return { text, urls }
}
const fileNames = (w) => [...w.SUBS.m.keys()].filter((k) => k.endsWith('.xml.gz')).map((k) => k.slice('sitemaps/'.length)).sort(sm.fileOrder)

// ---------------------------------------------------------------- pure parts

test('XML: the five characters are escaped, characters XML forbids dropped, overlong addresses left out', () => {
  assert.equal(sm.xmlEscape(`a&b<c>d"e'f`), 'a&amp;b&lt;c&gt;d&quot;e&apos;f')
  assert.equal(sm.xmlEscape('x\u0001y\u000bz'), 'xyz')
  assert.equal(sm.urlLine(`${ORIGIN}/e/levi's`), `<url><loc>${ORIGIN}/e/levi&apos;s</loc></url>\n`)
  assert.equal(sm.urlLine(`${ORIGIN}/v/x`, '2026-11-20T10:00:00Z'), `<url><loc>${ORIGIN}/v/x</loc><lastmod>2026-11-20T10:00:00Z</lastmod></url>\n`)
  assert.equal(sm.urlLine(`${ORIGIN}/e/${'a'.repeat(2100)}`), null)
  const xml = sm.urlsetXml([sm.urlLine(`${ORIGIN}/`)])
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'))
  assert.ok(xml.endsWith('</urlset>\n'))
})

test('lastmod: only a real past time, to the second in UTC; never now, never invented', () => {
  assert.equal(sm.lastmodOf('2026-11-20T10:11:12.345Z', NOW), '2026-11-20T10:11:12Z')
  assert.equal(sm.lastmodOf('2026-11-20T10:11:12Z', NOW), '2026-11-20T10:11:12Z')
  assert.equal(sm.lastmodOf(null, NOW), undefined)
  assert.equal(sm.lastmodOf('', NOW), undefined)
  assert.equal(sm.lastmodOf('soon', NOW), undefined)
  assert.equal(sm.lastmodOf(iso(NOW + HOUR), NOW), undefined, 'a time ahead of now is not a modification')
  assert.equal(sm.lastmodOf('1999-01-01T00:00:00Z', NOW), undefined)
})

test('the pages file: structural pages only, not account, search, ask, legal pages, play pages or noindex pages', () => {
  const paths = sm.staticPaths({ AGENT_ACCESS: '1' })
  // + the name index pages and their chips (5 + 1 + 6: lib/name-index.ts indexPaths)
  assert.equal(paths.length, 6 + 1 + 6 + 26 + 26 + 12)
  for (const p of ['/', '/browse', '/live', '/shorts', '/guides', '/about', '/agents', '/s/runway', '/t/A', '/t/Z?view=channels', '/names/houses', '/names/seasons?kind=style']) assert.ok(paths.includes(p), p)
  for (const p of ['/account', '/search', '/ask', '/privacy', '/terms', '/foryou', '/later', '/history', '/guides/play', '/lab', '/healthz']) assert.ok(!paths.includes(p), p)
  assert.ok(!sm.staticPaths({ AGENT_ACCESS: '0' }).includes('/agents'), '/agents answers 404 while agent access is off')
  // every one of them is allowed by robots.txt
  const robots = readFileSync(join(here, '..', '..', 'public', 'robots.txt'), 'utf8')
  const star = robots.split(/\n\s*\n/).find((b) => /User-agent: \*/.test(b))
  const rules = [...star.matchAll(/^Disallow: (.+)$/gm)].map((m) => new RegExp('^' + m[1].replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')))
  for (const p of paths) assert.ok(!rules.some((re) => re.test(p)), `robots.txt allows ${p}`)
})

// ---------------------------------------------------------------- a full pass

test('a full pass: files by rowid range, the listed URLs only, lastmod where known, the run budget kept', async () => {
  const w = world()
  const runs = await fullPass(w)
  const last = runs.at(-1)
  assert.ok(last.finished, JSON.stringify(last))
  assert.ok(runs.every((r) => r.ok && r.rows <= sm.SITEMAP.runRows), 'no run reads more than its budget')
  assert.ok(w.counts.maxRows <= sm.SITEMAP.nameStmt, 'no statement returns more than its slice')
  assert.equal(runs.length, 6, runs.map((r) => r.steps.join(' ')).join(' | '))
  assert.deepEqual(fileNames(w), ['pages.xml.gz', 'channels.xml.gz', 'names-0.xml.gz', 'names-1.xml.gz', 'names-2.xml.gz',
    'videos-0.xml.gz', 'videos-1.xml.gz', 'videos-2.xml.gz', 'shorts-0.xml.gz', 'shorts-1.xml.gz', 'shorts-2.xml.gz'])
  // the index lists exactly these, with the time each was written
  const index = readFile(w, 'sitemap.xml')
  assert.ok(index.text.includes('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'))
  assert.deepEqual(index.urls.map((u) => u.loc), fileNames(w).map((n) => `${ORIGIN}/sitemaps/${n}`))
  assert.ok(index.urls.every((u) => u.lastmod === iso(NOW)))
  // videos and Shorts: per range, exactly the listed rows of their kind
  for (let k = 0; k < 3; k++) {
    const want = { videos: [], shorts: [] }
    for (let i = k * 10_000 + 1; i <= Math.min(25_000, (k + 1) * 10_000); i++) {
      if (isChannelOnly(i)) continue
      want[isShort(i) ? 'shorts' : 'videos'].push({ loc: `${ORIGIN}/${isShort(i) ? 'shorts' : 'v'}/${VID(i)}`, lastmod: fetchedAt(i) ?? undefined })
    }
    for (const kind of ['videos', 'shorts']) assert.deepEqual(readFile(w, `${kind}-${k}.xml.gz`).urls, want[kind], `${kind}-${k}`)
  }
  // names: count >= 5 only, encoded as every link writes them, escaped for XML
  const names = [0, 1, 2].flatMap((k) => readFile(w, `names-${k}.xml.gz`).urls.map((u) => u.loc))
  const wantNames = []
  for (let i = 1; i <= 45_000; i++) if (i <= ODD_SLUGS.length || i % 9 >= 5) wantNames.push(`${ORIGIN}/e/${encodeURIComponent(i <= ODD_SLUGS.length ? ODD_SLUGS[i - 1] : `name-${i}`)}`)
  assert.deepEqual(names, wantNames)
  const n0 = readFile(w, 'names-0.xml.gz').text
  assert.ok(n0.includes(`<loc>${ORIGIN}/e/levi&apos;s</loc>`) && n0.includes(`<loc>${ORIGIN}/e/a%26b</loc>`) && n0.includes(`<loc>${ORIGIN}/e/x%3Cy%3Ez</loc>`))
  assert.ok(!/[<>](?![/a-z?])/i.test(n0.replace(/<\/?(?:url|loc|lastmod|urlset)[^>]*>|<\?xml[^>]*>/g, '')), 'no bare < or > outside the tags')
  // channels: the canonical address, lastmod = the newest upload
  assert.deepEqual(readFile(w, 'channels.xml.gz').urls.map((u) => u.loc), [`${ORIGIN}/c/@alpha`, `${ORIGIN}/c/@${encodeURIComponent(ODD_HANDLE.slice(1))}`, `${ORIGIN}/c/${CH(2)}`])
  assert.equal(readFile(w, 'channels.xml.gz').urls[0].lastmod, iso(NOW - 3 * MIN), 'channel 0: its newest is video 3')
  // every file within the protocol's limits; the status line adds up
  const st = await sm.sitemapStatus(w.env)
  assert.equal(st.pass, null)
  assert.equal(st.last_full_pass.runs, runs.length)
  assert.equal(st.last_full_pass.rows, runs.reduce((n, r) => n + r.rows, 0))
  const longListed = [...Array(25_000).keys()].map((i) => i + 1).filter((i) => !isChannelOnly(i) && !isShort(i)).length
  assert.equal(st.urls.videos, longListed)
  assert.equal(st.urls.total, st.urls.pages + st.urls.channels + st.urls.names + st.urls.videos + st.urls.shorts)
  assert.equal(st.urls.pages, 65 + 12) // + the name index pages and their chips
  for (const name of fileNames(w)) assert.ok(readFile(w, name).urls.length <= 50_000)
})

test('resume: D1 refusing a statement stops the run, pauses 15 minutes, and the pass goes on where it was', async () => {
  const w = world({ videos: 12_000, names: 100 })
  const clean = world({ videos: 12_000, names: 100 })
  await fullPass(clean)
  // refuse the read of video range 1
  w.fail.when = (sql, args) => sql.includes('FROM videos WHERE rowid > ?1 AND rowid <= ?2') && args[1] === 20_000
  let r1
  for (let i = 0; i < 10; i++) {
    r1 = await sm.runSitemap(w.env, { now: NOW, startedMs: Date.now() })
    if (!r1.ok) break
  }
  assert.equal(r1.ok, false)
  assert.match(r1.error, /overloaded/)
  const st1 = JSON.parse(w.kv.get(sm.STATE_KEY))
  assert.ok(Date.parse(st1.last_refusal) >= NOW)
  assert.deepEqual(st1.pass.step, { kind: 'videos', after: 10_000 }, 'range 0 is done; range 1 starts again')
  w.fail.when = null
  const n = w.counts.statements
  const r2 = await sm.runSitemap(w.env, { now: NOW + 5 * MIN, startedMs: Date.now() })
  assert.equal(r2.skipped, 'paused')
  assert.equal(w.counts.statements, n, 'no D1 work while paused')
  const r3 = await sm.runSitemap(w.env, { now: NOW + 16 * MIN, startedMs: Date.now() })
  assert.ok(r3.finished, JSON.stringify(r3))
  for (const name of fileNames(clean)) assert.deepEqual(readFile(w, name).urls, readFile(clean, name).urls, name)
  assert.deepEqual(fileNames(w), fileNames(clean))
})

test('a new pass at most once a day; removed videos leave with it, an emptied range is deleted, unchanged files are not written again', async () => {
  const w = world()
  await fullPass(w)
  const before = new Map([...w.SUBS.m].map(([k, o]) => [k, o.etag]))
  // right after the pass: nothing to do, nothing read, nothing written
  const n = w.counts.statements
  const kvn = w.kvWrites.n
  assert.equal((await sm.runSitemap(w.env, { now: NOW + 23 * HOUR, startedMs: Date.now() })).skipped, 'waiting')
  assert.equal(w.counts.statements, n)
  assert.equal(w.kvWrites.n, kvn)
  // remove every row of range 1 and three of range 0; add rows at the end
  w.db.exec('DELETE FROM videos WHERE rowid > 10000 AND rowid <= 20000')
  w.db.exec('DELETE FROM videos WHERE rowid IN (1, 2, 4)')
  const add = w.db.prepare(`INSERT INTO videos (rowid, video_id, channel_id, title, published_at, is_short, channel_only, live_status, fetched_at) VALUES (?, ?, ?, 'New', ?, 0, 0, 'none', ?)`)
  for (let i = 30_001; i <= 30_005; i++) add.run(i, VID(i), CH(0), iso(NOW), iso(NOW + 24 * HOUR))
  const later = NOW + 25 * HOUR
  const runs = await fullPass(w, later)
  assert.ok(runs[0].started && runs.at(-1).finished)
  assert.deepEqual(fileNames(w), ['pages.xml.gz', 'channels.xml.gz', 'names-0.xml.gz', 'names-1.xml.gz', 'names-2.xml.gz', 'videos-0.xml.gz', 'videos-2.xml.gz', 'videos-3.xml.gz', 'shorts-0.xml.gz', 'shorts-2.xml.gz'])
  const v0 = readFile(w, 'videos-0.xml.gz').urls.map((u) => u.loc)
  for (const i of [1, 2, 4]) assert.ok(!v0.includes(`${ORIGIN}/v/${VID(i)}`), `video ${i} left`)
  assert.ok(v0.includes(`${ORIGIN}/v/${VID(3)}`))
  assert.equal(readFile(w, 'videos-3.xml.gz').urls.length, 5)
  // names and pages did not change: same object, same lastmod in the index
  for (const name of ['pages.xml.gz', 'names-0.xml.gz', 'names-1.xml.gz', 'names-2.xml.gz', 'videos-2.xml.gz', 'shorts-2.xml.gz']) {
    assert.equal(w.SUBS.m.get(`sitemaps/${name}`).etag, before.get(`sitemaps/${name}`), `${name} not written again`)
  }
  const index = readFile(w, 'sitemap.xml').urls
  assert.equal(index.find((u) => u.loc.endsWith('/names-0.xml.gz')).lastmod, iso(NOW))
  assert.equal(index.find((u) => u.loc.endsWith('/videos-0.xml.gz')).lastmod, iso(later))
  assert.ok(!index.some((u) => u.loc.endsWith('/videos-1.xml.gz') || u.loc.endsWith('/shorts-1.xml.gz')))
  const st = await sm.sitemapStatus(w.env)
  assert.equal(st.last_full_pass.id, 2)
})

test('switches and guards: SITEMAP_ENABLED "0", no host, a late run, D1 refused in this run, an earlier run still going', async () => {
  const w = world({ videos: 50, names: 10 })
  const n = w.counts.statements
  assert.equal(await sm.scheduledSitemap({ ...w.env, SITEMAP_ENABLED: '0' }, { startedMs: Date.now() }), undefined)
  assert.equal((await sm.runSitemap({ ...w.env, SITEMAP_ENABLED: ' 0 ' })).skipped, 'disabled')
  assert.equal((await sm.runSitemap({ ...w.env, CANONICAL_HOST: '' })).skipped, 'no_host')
  assert.equal((await sm.scheduledSitemap(w.env, { startedMs: Date.now() - 200_000 })).skipped, 'late')
  assert.equal((await sm.scheduledSitemap(w.env, { startedMs: Date.now(), refused: true })).skipped, 'refused')
  assert.equal((await sm.scheduledSitemap(w.env, { startedMs: Date.now(), busy: true })).skipped, 'busy')
  assert.equal(w.counts.statements, n, 'none of them read D1')
  assert.equal(w.kvWrites.n, 0, 'or wrote state')
  assert.equal(w.SUBS.m.size, 0)
  // unset = on
  assert.ok((await sm.scheduledSitemap({ ...w.env, SITEMAP_ENABLED: undefined }, { startedMs: Date.now() })).steps.length)
})

// ---------------------------------------------------------------- the addresses are the pages' own canonicals

/** <link rel="canonical"> of a page rendered by the Worker. */
async function canonicalOf(env, path) {
  const ctx = { waitUntil() {}, passThroughOnException() {} }
  const res = await M.app.fetch(new Request(ORIGIN + path), env, ctx)
  assert.equal(res.status, 200, path)
  const m = /<link rel="canonical" href="([^"]*)"/.exec(await res.text())
  assert.ok(m, `${path} has a canonical`)
  return m[1].replace(/&amp;/g, '&').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"')
}

test('every listed address is the canonical its page names (a sample of each kind, odd names included)', async () => {
  const w = world({ videos: 40, names: 12 })
  w.db.exec(`INSERT INTO video_entities (slug, video_id, type) SELECT e.slug, v.video_id, 'house' FROM entities e, videos v WHERE v.rowid <= 6 AND e.rowid <= 6`)
  await fullPass(w)
  const files = fileNames(w)
  const locs = files.flatMap((n) => readFile(w, n).urls.map((u) => u.loc))
  const sample = [
    ...readFile(w, 'pages.xml.gz').urls.map((u) => u.loc).filter((l) => /\/(?:$|about$|guides$|shorts$|s\/runway$|t\/A$|t\/A\?view=channels$)/.test(l)),
    ...readFile(w, 'channels.xml.gz').urls.map((u) => u.loc),
    ...readFile(w, 'names-0.xml.gz').urls.map((u) => u.loc).slice(0, 6),
    ...readFile(w, 'videos-0.xml.gz').urls.map((u) => u.loc).slice(0, 3),
    ...readFile(w, 'shorts-0.xml.gz').urls.map((u) => u.loc).slice(0, 3),
  ]
  assert.ok(sample.length >= 20)
  for (const loc of sample) assert.equal(await canonicalOf(w.env, loc.slice(ORIGIN.length)), loc)
  // a channel opened by its id names its @handle page, which is the one listed
  assert.equal(await canonicalOf(w.env, `/c/${CH(1)}`), `${ORIGIN}/c/@${encodeURIComponent(ODD_HANDLE.slice(1))}`)
  // a Short opened at /v/<id> names /shorts/<id>; only that one is listed
  const short = VID(10)
  assert.equal(await canonicalOf(w.env, `/v/${short}`), `${ORIGIN}/shorts/${short}`)
  assert.ok(locs.includes(`${ORIGIN}/shorts/${short}`) && !locs.includes(`${ORIGIN}/v/${short}`))
  // no listed address is a noindex page
  for (const loc of sample) {
    const res = await M.app.fetch(new Request(loc), w.env, { waitUntil() {}, passThroughOnException() {} })
    assert.ok(!/<meta name="robots" content="noindex/.test(await res.text()), loc)
  }
})

// ---------------------------------------------------------------- the cron

/** One cron run of the Worker (ai/worker.ts scheduled), to the end of everything it started. */
async function cron(env) {
  const pending = []
  M.worker.scheduled({ scheduledTime: Date.now(), cron: '*/5 * * * *' }, env, { waitUntil: (p) => void pending.push(p), passThroughOnException() {} })
  while (pending.length) await Promise.all(pending.splice(0))
}

test('cron: the sitemap runs after the run\'s other jobs; not when one of them met D1 refusing work', async () => {
  const w = world({ videos: 30, names: 10 })
  // the daily update off, no AI binding (the embedding job is unconfigured): the home data and then the sitemap
  await cron(w.env)
  assert.deepEqual(JSON.parse(w.kv.get(sm.STATE_KEY)).pass.step, { kind: 'names', after: 0 }, 'pages and channels; the names range does not fit the budget')
  await cron(w.env)
  await cron(w.env)
  const st = JSON.parse(w.kv.get(sm.STATE_KEY))
  assert.equal(st.pass, null, 'names in the second run, the videos in the third')
  assert.equal(st.last_pass.runs, 3)
  // the status line in the daily update's admin status
  const res = await M.app.fetch(new Request(`${ORIGIN}/admin/ingest?status=1`, { method: 'POST', headers: { Authorization: 'Bearer t0ken-for-tests' } }),
    { ...w.env, ADMIN_TOKEN: 't0ken-for-tests' }, { waitUntil() {}, passThroughOnException() {} })
  assert.equal(res.status, 200)
  const status = (await res.json()).sitemap
  assert.equal(status.enabled, true)
  assert.equal(status.pass, null)
  assert.equal(status.last_full_pass.runs, 3)
  assert.equal(status.urls.total, status.urls.pages + status.urls.channels + status.urls.names + status.urls.videos + status.urls.shorts)
  assert.ok(status.next_pass_after)
  assert.ok(w.SUBS.m.has('sitemaps/sitemap.xml') && w.SUBS.m.has('sitemaps/videos-0.xml.gz'))
  assert.ok(w.kv.has('home:v1'), 'the home data was computed in the same run')
  // the home data's statements refused: no sitemap work in that run
  const w2 = world({ videos: 30, names: 10 })
  w2.fail.when = (sql) => !/rowid AS r|c\.channel_id, c\.handle/.test(sql)
  const n = w2.kvWrites.n
  await cron(w2.env)
  assert.equal(w2.kv.has(sm.STATE_KEY), false)
  assert.equal(w2.SUBS.m.size, 0)
  assert.equal(w2.kvWrites.n, n)
  // SITEMAP_ENABLED "0": nothing
  const w3 = world({ videos: 30, names: 10 })
  await cron({ ...w3.env, SITEMAP_ENABLED: '0' })
  assert.equal(w3.kv.has(sm.STATE_KEY), false)
  assert.equal(w3.SUBS.m.size, 0)
})

// ---------------------------------------------------------------- serving

async function req(env, path, init = {}) {
  return M.app.fetch(new Request(ORIGIN + path, init), env, { waitUntil() {}, passThroughOnException() {} })
}

test('serving: /sitemap.xml and /sitemaps/<name>.xml.gz from R2; 404 until built; HEAD; 304; nothing else in the bucket', async () => {
  const w = world({ videos: 30, names: 10 })
  // nothing built yet
  assert.equal((await req(w.env, '/sitemap.xml')).status, 404)
  assert.equal((await req(w.env, '/sitemaps/videos-0.xml.gz')).status, 404)
  await fullPass(w)
  // objects the routes must never serve: the private archive, subtitles
  await w.SUBS.put('archive/vectors/2026-11-26/x.jsonl', '{"secret":1}')
  await w.SUBS.put('subs/abcdefghijk/en.json', '{"s":1}')
  const index = await req(w.env, '/sitemap.xml')
  assert.equal(index.status, 200)
  assert.equal(index.headers.get('content-type'), 'application/xml; charset=utf-8')
  assert.equal(index.headers.get('cache-control'), 'public, max-age=86400')
  assert.equal(index.headers.get('x-robots-tag'), 'noindex')
  const text = await index.text()
  assert.equal(text, readFile(w, 'sitemap.xml').text)
  for (const name of fileNames(w)) assert.ok(text.includes(`<loc>${ORIGIN}/sitemaps/${name}</loc>`), name)
  const file = await req(w.env, '/sitemaps/videos-0.xml.gz')
  assert.equal(file.status, 200)
  assert.equal(file.headers.get('content-type'), 'application/gzip')
  const bytes = Buffer.from(await file.arrayBuffer())
  assert.equal(Number(file.headers.get('content-length')), bytes.length)
  assert.ok(gunzipSync(bytes).toString('utf8').includes(`<loc>${ORIGIN}/v/${VID(1)}</loc>`))
  // HEAD: the headers, no body
  const head = await req(w.env, '/sitemaps/videos-0.xml.gz', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(bytes.length))
  assert.equal((await head.arrayBuffer()).byteLength, 0)
  assert.equal((await req(w.env, '/sitemap.xml', { method: 'HEAD' })).status, 200)
  // a conditional request for what the crawler has: 304, no body
  const etag = file.headers.get('etag')
  const again = await req(w.env, '/sitemaps/videos-0.xml.gz', { headers: { 'If-None-Match': etag } })
  assert.equal(again.status, 304)
  assert.equal((await again.arrayBuffer()).byteLength, 0)
  // only the file names the generator writes
  for (const path of ['/sitemaps/sitemap.xml', '/sitemaps/videos-0.xml', '/sitemaps/videos-x.xml.gz', '/sitemaps/..%2Farchive%2Fvectors%2F2026-11-26%2Fx.jsonl',
    '/sitemaps/%2E%2E%2Fsubs%2Fabcdefghijk%2Fen.json', '/sitemaps/x.jsonl', '/sitemaps/videos-999.xml.gz', '/sitemap.xml.gz']) {
    const res = await req(w.env, path)
    assert.equal(res.status, 404, path)
    assert.ok(!(await res.text()).includes('secret'), path)
  }
  // the subtitle route still reads subs/ only
  assert.equal((await req(w.env, '/api/subs/abcdefghijk/en')).status, 200)
})
