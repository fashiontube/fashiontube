// Load test: pages that miss the edge cache (the ones that reach D1), at rising concurrency.
//
//   node scripts/load-test.mjs --base https://<your site> --dir <lists> [--steps 4,8,16,32] [--n 120] [--out result.json]
//   node scripts/load-test.mjs --base https://<your site> --dir <lists> --kinds home,search,entity_big --conc 4 --n 40   # each page type alone
//
// Phases: the cached home page (the network path alone), each page type alone one at a time, then a visitor mix at
// each concurrency in --steps. Per page type it prints requests, edge MISS / HIT, failures, and the time to first byte
// (p50, p90, max). X-Cache: STALE = the page could not be rendered and the edge's kept copy was served.
// It runs against the site given by --base (there is no default): use it before a launch, at a quiet hour. 503 = D1 refused work (overloaded).
// Per-visitor limits (src/lib/rate.ts, since 2026-11-21): from one address the run is one visitor, and past
// RATE_PAGES_PER_MIN misses a minute it gets 429. Against the live site set the RATE_*_PER_MIN vars to "0" for the run
// (or raise them) and back after. Against a local `wrangler dev`, --visitors N spreads the requests over N simulated
// visitors (loopback addresses in CF-Connecting-IP, which wrangler dev passes through; Cloudflare replaces the header).
//
// <lists> holds five files with one value per line, taken from a local copy of the site's database:
//   videos.txt        SELECT video_id FROM videos WHERE is_short = 0 AND channel_only = 0 ORDER BY random() LIMIT 400
//   shorts.txt        SELECT video_id FROM videos WHERE is_short = 1 AND channel_only = 0 ORDER BY random() LIMIT 100
//   ent_big.txt       SELECT slug || '|' || count FROM entities WHERE count > 4000 ORDER BY count DESC
//   ent_small.txt     SELECT slug FROM entities WHERE count BETWEEN 30 AND 4000 ORDER BY random() LIMIT 150
//   channels.txt      SELECT handle FROM channels WHERE handle IS NOT NULL ORDER BY random() LIMIT 60
//
// 2026-11-17, before the KV page data (lib/kv-swr.ts): four uncached pages at a time already made D1 refuse work;
// the heavy pages were home, search and large entities read cold. Results of that day: see site/README.md.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`)
  return i > 0 ? process.argv[i + 1] : d
}
const BASE = (arg('base', '') || '').replace(/\/$/, '')
if (!BASE) {
  console.error('usage: node scripts/load-test.mjs --base https://<your site> --dir <lists> [--steps 1,4,8,16] [--n 120] [--out result.json]')
  process.exit(2)
}
const STEPS = arg('steps', '1,4,8,16').split(',').map(Number)
const N = Number(arg('n', '120'))
const DIR = arg('dir', '.')
const OUT = arg('out', join(DIR, 'result.json'))
const VISITORS = Number(arg('visitors', '0'))
/** A simulated visitor's address (local runs only): 127.0.x.y, which wrangler dev treats as local development. */
const visitor = () => {
  const i = Math.floor(Math.random() * VISITORS)
  return `127.0.${Math.floor(i / 250)}.${(i % 250) + 2}`
}
const lines = (f) => readFileSync(join(DIR, f), 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)
const videos = lines('videos.txt')
const shorts = lines('shorts.txt')
const entBig = lines('ent_big.txt').map((s) => s.split('|')[0])
const entSmall = lines('ent_small.txt')
const channels = lines('channels.txt')
const queries = ['chanel', 'dior couture', 'margiela', 'capsule wardrobe', 'pattern making', 'quiet luxury', 'tokyo street style', 'red carpet',
  'vintage levis', 'prada spring 2024', '膠囊衣櫥', 'défilé haute couture', 'how to tailor a suit', 'gorpcore', 'met gala', 'sneaker history']
const langs = ['en', 'en', 'en', 'zh-TW', 'ja', 'fr']

const pick = (a) => a[Math.floor(Math.random() * a.length)]
/** A page number the route really reads: since 2026-11-21 the edge cache keys a page by the parameters its route reads
 *  only (src/lib/edge-key.ts), so a throwaway parameter no longer makes a miss. Pages 1-20 of a list (2-20 written out). */
const page = () => {
  const n = 1 + Math.floor(Math.random() * 20)
  return n > 1 ? `page=${n}` : ''
}
const qs = (...parts) => (parts.filter(Boolean).length ? `?${parts.filter(Boolean).join('&')}` : '')
// kind -> url maker. Video and Shorts pages are random ids from a million (a miss by nature); entity, channel and search
// pages a random page number. Home and the Shorts feed have no parameter: after the first request per language they are
// edge hits, as they are for visitors.
const KINDS = {
  video: () => `/v/${pick(videos)}`,
  short: () => `/shorts/${pick(shorts)}`,
  entity_big: () => `/e/${encodeURIComponent(pick(entBig))}${qs(page())}`,
  entity_small: () => `/e/${encodeURIComponent(pick(entSmall))}${qs(page())}`,
  channel: () => `/c/${encodeURIComponent(pick(channels))}${qs(page())}`,
  search: () => `/search${qs(`q=${encodeURIComponent(pick(queries))}`, page())}`,
  // a query nobody asked before (a name from the library): no stored search data can answer it
  search_new: () => `/search?q=${encodeURIComponent(pick(entSmall).replace(/-/g, ' '))}`,
  home: () => '/',
  shorts_feed: () => '/shorts',
  // the name index pages (src/lib/name-index.ts): one KV value each, no D1 beyond the layout's meta row; a chip and a page
  names: () => {
    const [index, kinds] = pick([['houses', ['', 'beauty', 'shoes', 'watches', 'other']], ['designers', ['']], ['seasons', ['', 'style', 'era', 'item', 'material', 'technique']]])
    const kind = pick(kinds)
    const n = 1 + Math.floor(Math.random() * 8)
    return `/names/${index}${qs(kind && `kind=${kind}`, n > 1 ? `page=${n}` : '')}`
  },
}
// roughly what a visitor wave does: lands on home, opens videos, a house or a name, searches
const MIX = [['video', 40], ['entity_small', 14], ['entity_big', 10], ['channel', 10], ['search', 12], ['home', 6], ['short', 4], ['shorts_feed', 4], ['names', 4]]
const mixPick = () => {
  let r = Math.random() * MIX.reduce((s, [, w]) => s + w, 0)
  for (const [k, w] of MIX) if ((r -= w) < 0) return k
  return 'video'
}

async function one(kind, path) {
  const t0 = performance.now()
  try {
    const headers = { 'accept-language': pick(langs), 'user-agent': 'fashiontube-loadtest/1', ...(VISITORS > 0 ? { 'cf-connecting-ip': visitor() } : {}) }
    const res = await fetch(BASE + path, { headers, signal: AbortSignal.timeout(60000) })
    const ttfb = performance.now() - t0
    const body = await res.arrayBuffer()
    return { kind, path, status: res.status, cache: res.headers.get('x-cache') ?? '-', vec: res.headers.get('x-search-vector') ?? '', ttfb, ms: performance.now() - t0, bytes: body.byteLength }
  } catch (err) {
    return { kind, path, status: 0, cache: '-', vec: '', ttfb: performance.now() - t0, ms: performance.now() - t0, bytes: 0, err: String(err).slice(0, 120) }
  }
}

async function pool(jobs, conc) {
  const out = []
  let i = 0
  const t0 = performance.now()
  await Promise.all(Array.from({ length: conc }, async () => {
    while (i < jobs.length) {
      const [kind, path] = jobs[i++]
      out.push(await one(kind, path))
    }
  }))
  return { out, wall: performance.now() - t0 }
}

const pct = (a, p) => (a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : 0)
function summarize(rows) {
  const by = {}
  for (const r of rows) (by[r.kind] ??= []).push(r)
  const line = (k, rs) => {
    const t = rs.map((r) => r.ttfb)
    return { kind: k, n: rs.length, miss: rs.filter((r) => r.cache === 'MISS').length, hit: rs.filter((r) => r.cache === 'HIT').length,
      bad: rs.filter((r) => r.status !== 200).length, p50: Math.round(pct(t, 50)), p90: Math.round(pct(t, 90)), max: Math.round(Math.max(...t)),
      statuses: [...new Set(rs.filter((r) => r.status !== 200).map((r) => r.status))].join(',') }
  }
  return [...Object.entries(by).map(([k, rs]) => line(k, rs)), line('ALL', rows)]
}
const show = (title, sum, extra = '') => {
  console.log(`\n## ${title} ${extra}`)
  console.log('kind          n  miss hit bad   p50   p90   max  (ms to first byte)')
  for (const s of sum) console.log(`${s.kind.padEnd(13)}${String(s.n).padStart(3)} ${String(s.miss).padStart(4)} ${String(s.hit).padStart(3)} ${String(s.bad).padStart(3)} ${String(s.p50).padStart(5)} ${String(s.p90).padStart(5)} ${String(s.max).padStart(5)}  ${s.statuses}`)
}

const result = { base: BASE, at: new Date().toISOString(), phases: [] }
const ONLY = arg('kinds', '')
if (ONLY) {
  const conc = Number(arg('conc', '4'))
  for (const k of ONLY.split(',')) {
    const jobs = Array.from({ length: N }, () => [k, KINDS[k]()])
    const { out, wall } = await pool(jobs, conc)
    const sum = summarize(out).slice(0, 1)
    show(`${k} alone, ${conc} at a time`, sum, `(${N} in ${(wall / 1000).toFixed(1)} s = ${(N / (wall / 1000)).toFixed(1)}/s)`)
    result.phases.push({ name: 'kind', kind: k, conc, wall: Math.round(wall), sum })
    await new Promise((r) => setTimeout(r, Number(arg('gap', '15')) * 1000))
  }
  writeFileSync(OUT, JSON.stringify(result, null, 1))
  console.log(`\nsaved ${OUT}`)
  process.exit(0)
}
// 1. the path itself: the same cached page 15 times (edge answers; no Worker database work)
{
  await one('warm', '/')
  const { out } = await pool(Array.from({ length: 15 }, () => ['cached_home', '/']), 1)
  const sum = summarize(out)
  show('Baseline: cached home, one at a time (network path only)', sum)
  result.phases.push({ name: 'baseline', conc: 1, sum })
}
// 2. each kind alone, one at a time
{
  const jobs = Object.keys(KINDS).flatMap((k) => Array.from({ length: 8 }, () => [k, KINDS[k]()]))
  const { out } = await pool(jobs, 1)
  const sum = summarize(out)
  show('Each page type alone, uncached, one at a time', sum)
  result.phases.push({ name: 'solo', conc: 1, sum, rows: out })
}
// 3. the mix at rising concurrency
for (const conc of STEPS) {
  const jobs = Array.from({ length: N }, () => {
    const k = mixPick()
    return [k, KINDS[k]()]
  })
  const { out, wall } = await pool(jobs, conc)
  const sum = summarize(out)
  const rps = (N / (wall / 1000)).toFixed(1)
  show(`Mix, ${conc} at a time`, sum, `(${N} requests in ${(wall / 1000).toFixed(1)} s = ${rps}/s)`)
  result.phases.push({ name: 'mix', conc, rps: Number(rps), wall: Math.round(wall), sum, bad: out.filter((r) => r.status !== 200).map((r) => ({ kind: r.kind, path: r.path, status: r.status, err: r.err })) })
  await new Promise((r) => setTimeout(r, 5000))
}
writeFileSync(OUT, JSON.stringify(result, null, 1))
console.log(`\nsaved ${OUT}`)
