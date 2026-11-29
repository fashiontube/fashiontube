#!/usr/bin/env node
// How old, how foreign and how short the first 10 search results are for an English reader: 30 queries (12 houses,
// 8 designers, 5 seasons, 5 topics) and a few guards (archive intent: a year in the query; exact titles), each with its
// top 10 (year, length, channel language, tier) and, per group, three shares of the top 10: older than 5 years, not in
// the reader's language (search/logic.ts readerTerm's rule: English, multi and unknown read), shorter than 3 minutes.
//
//   node scripts/search-measure.mjs --dump /tmp/sm/before          fetch: one public GET /search per query (3.5 s apart,
//        under 20 new searches a minute), then the value that page renders from (KV sr:v2:<profile>:1::<hash>, read
//        with `wrangler kv key get --remote`: one KV read, no D1), saved in DIR; the top 10 are the stored window in the
//        order of the code here (search/logic.ts readerPage), checked against the order the live page showed (the same
//        while the code here is the deployed one)
//   node scripts/search-measure.mjs --offline /tmp/sm/before       the saved values only (no network): the same windows
//        in the order of the code here, so a change to the order is measured before and after on the same data
//   --base URL (default https://fashiontube.org) · --only dior,chanel · --json FILE (the numbers and lists) ·
//   --resume (with --dump: keep the values DIR already has, fetch the others) ·
//   --rebuild DIR2 (with --offline: each bare name's window made again as ai/search.ts makes it, from the saved window
//        and production reads, kept in DIR2 for the next run: the recent walk from KV, the query's ranked matches among
//        its long videos of RECENT_MIN_SEC or more (db.ftsAmongStmt's query, its list inline in chunks: D1 caps a
//        statement's text at 100 KB; bm25 ranks compare across chunks), their cards and the name's tags by primary key)
// Never YouTube view or like counts. The windows carry their stored scores (`s`), so only an order made from them
// at render (composeWindow) is measured exactly offline; a change to what a window holds needs --rebuild, or a fetch
// after its deploy.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readable } from '../src/lib/home-pick.ts'
import { bareName, isConceptQuery, prepareWindow, queryLangs, readerPage, searchReader, searchSignals, unpackWalk, withoutFacts, withRecent } from '../src/search/logic.ts'

const here = dirname(fileURLToPath(import.meta.url))
const site = join(here, '..')

const GROUPS = {
  houses: ['dior', 'chanel', 'Bottega Veneta', 'prada', 'gucci', 'Louis Vuitton', 'Saint Laurent', 'Balenciaga', 'Loewe', 'Hermès', 'Miu Miu', 'Valentino'],
  designers: ['Phoebe Philo', 'Jonathan Anderson', 'Matthieu Blazy', 'Alessandro Michele', 'Demna', 'Rick Owens', 'Martin Margiela', 'Yohji Yamamoto'],
  seasons: ['Chanel FW24', 'Dior SS25', 'Prada FW25', 'Loewe SS26', 'Saint Laurent SS24'],
  topics: ['quiet luxury', 'trench coat', 'tailoring', 'red carpet', 'capsule wardrobe'],
  // not counted in the shares: a year asks for the archive, a title asks for that video
  guards: ['Dior 1997 couture', 'Chanel 1995 runway', 'McQueen 1999', 'Galliano Dior 2004', 'Celine Printemps 2027', 'The Story Behind the Spin Time Complication'],
}

const o = { base: 'https://fashiontube.org', dump: '', offline: '', only: null, json: '', resume: false, rebuild: '' }
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  const v = () => process.argv[++i]
  if (a === '--base') o.base = v().replace(/\/+$/, '')
  else if (a === '--dump') o.dump = v()
  else if (a === '--offline') o.offline = v()
  else if (a === '--only') o.only = new Set(v().split(',').map((s) => s.trim().toLowerCase()))
  else if (a === '--json') o.json = v()
  else if (a === '--resume') o.resume = true
  else if (a === '--rebuild') o.rebuild = v()
  else throw new Error(`unknown argument ${a}`)
}
if (!o.dump === !o.offline) throw new Error('give --dump DIR (fetch) or --offline DIR (saved values)')
if (o.rebuild && !o.offline) throw new Error('--rebuild goes with --offline')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const file = (dir, query) => join(dir, `${encodeURIComponent(query.toLowerCase())}.json`)

/** The KV key of a plain search's first page (index.tsx: sr:v2:<read profile>:<page>:<tier>:<hash of query and channel>). */
async function searchKey(query) {
  const conf = await readFile(join(site, 'wrangler.jsonc'), 'utf8')
  const profile = /"AI_EMBED_READ":\s*"([^"]+)"/.exec(conf)?.[1] ?? 'g256'
  const text = `${query.trim().slice(0, 200).normalize('NFKC').toLowerCase()}\n`
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return `sr:v2:${profile}:1::${[...new Uint8Array(d).slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** The video ids the live page lists, in order (the first section, then the rest; not the Shorts row). */
function liveIds(html) {
  const out = []
  for (const sec of html.matchAll(/<section class="sr-videos[^"]*"[\s\S]*?<\/section>/g))
    for (const m of sec[0].matchAll(/<article class="card"[^>]*data-video-id="([^"]+)"/g)) out.push(m[1])
  return out
}

/** One query: the live page, then its stored value. A page whose vector half timed out (a query's first embedding) is
 *  not stored: asked once more after a pause (the embedding is cached by then). */
async function fetchOne(query) {
  const url = `${o.base}/search?q=${encodeURIComponent(query)}`
  const key = await searchKey(query)
  let got
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await sleep(6000)
    const res = await fetch(url, { headers: { 'Accept-Language': 'en-US,en;q=0.9', 'User-Agent': 'FashionTube search-measure' } })
    const html = await res.text()
    let value = null
    try {
      const raw = execFileSync('npx', ['wrangler', 'kv', 'key', 'get', key, '--binding', 'RL', '--remote'], { cwd: site, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 << 20 })
      value = JSON.parse(raw)
    } catch {
      /* nothing stored */
    }
    got = { query, at: Date.now(), status: res.status, cache: res.headers.get('x-cache'), vector: res.headers.get('x-search-vector'), live: liveIds(html), key, value }
    if (value) break
  }
  if (!got.value) console.error(`  ${query}: no stored value (vector ${got.vector})`)
  return got
}

// ---------------------------------------------------------------- --rebuild: a bare name's window with its recent side
const wrangler = (args) => execFileSync('npx', ['wrangler', ...args], { cwd: site, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 })
const lit = (x) => (typeof x === 'number' ? String(x) : `'${String(x).replace(/'/g, "''")}'`)
/** D1 over `wrangler d1 execute --remote` (reads only): the statement with its bindings written in. */
const remoteDb = {
  prepare: (text) => {
    const st = (args) => ({
      bind: (...a) => st(a),
      all: async () => {
        const sql = text.replace(/\?(\d+)/g, (_, n) => lit(args[Number(n) - 1]))
        return { results: JSON.parse(wrangler(['d1', 'execute', 'fashiontube', '--remote', '--json', '--command', sql]))[0].results }
      },
    })
    return st([])
  },
}
let remote = null
async function rebuildWin(saved) {
  const v = saved.value.v
  if (!bareName(saved.query, v.entity) || !v.win) return v.win
  const keep = join(o.rebuild, `${encodeURIComponent(saved.query.toLowerCase())}.recent.json`)
  let got = existsSync(keep) ? JSON.parse(await readFile(keep, 'utf8')) : null
  if (!got) {
    if (!remote) {
      const { build } = await import('esbuild')
      const out = await build({ stdin: { contents: "export * as q from '../src/lib/db.ts'; export { RECENT_N, RECENT_MIN_SEC } from '../src/ai/search.ts'", resolveDir: here, loader: 'ts' }, bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent' })
      const m = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)
      remote = { ...m, walk: unpackWalk(JSON.parse(wrangler(['kv', 'key', 'get', 'sr:walk:v1', '--binding', 'RL', '--remote'])).v) }
    }
    const { q, RECENT_N, RECENT_MIN_SEC, walk } = remote
    const rows = walk.rows.filter((r) => (r.duration_sec ?? 0) >= RECENT_MIN_SEC)
    const byRid = new Map(rows.map((r) => [r.rid, r.video_id]))
    const ranked = []
    for (let i = 0; i < rows.length; i += 1700) {
      const list = rows.slice(i, i + 1700).map((r) => r.rid)
      const sql = `SELECT CAST(rowid AS TEXT) AS rid, rank FROM video_fts WHERE video_fts MATCH ${lit(q.searchMatch(saved.query))} AND +rowid IN (SELECT value FROM json_each('[${list.join(',')}]')) ORDER BY rank LIMIT ${RECENT_N * 2}`
      ranked.push(...JSON.parse(wrangler(['d1', 'execute', 'fashiontube', '--remote', '--json', '--command', sql]))[0].results)
    }
    const inWin = new Set(v.win.cards.map((c) => c.video_id))
    const ids = ranked.sort((a, b) => a.rank - b.rank).slice(0, RECENT_N * 2).map((r) => byRid.get(String(r.rid))).filter((id) => id && !inWin.has(id)).slice(0, RECENT_N)
    const cards = await q.videosByIds(remoteDb, ids, { listedOnly: true, extra: q.SEARCH_EXTRA })
    const tagged = (await q.taggedAmongStmt(remoteDb, v.entity.slug, [...inWin, ...ids].slice(0, 150)).all()).results.map((r) => r.video_id)
    got = { cards, tagged }
    await mkdir(o.rebuild, { recursive: true })
    await writeFile(keep, JSON.stringify(got))
  }
  // the saved window is already without duplicates and labels' names; the season signal does not apply to a bare name
  const cards = withRecent(v.win.cards, got.cards.map(withoutFacts))
  const p = prepareWindow(cards, { concept: isConceptQuery(v.entity?.type), entity: v.entity, signals: searchSignals(saved.query, v.entity, new Set(got.tagged)) })
  return { ...p, start: 0, size: v.win.size, fill: [] }
}

/** A saved search in the order of the code here, for an English reader (the search route's reader, logic.ts searchReader; ages
 *  counted from when the value was saved). */
function englishTop(saved, n = 10, win = saved.value?.v?.win) {
  const v = saved.value?.v
  if (!v) return []
  const reader = searchReader('en', saved.query, v.entity, saved.at)
  return (win ? readerPage(win, reader) : v.videos).slice(0, n)
}

const YEAR_MS = 365.25 * 86_400_000
function shares(cards, at, query) {
  const n = cards.length || 1
  const old = cards.filter((c) => c.published_at && at - Date.parse(c.published_at) > 5 * YEAR_MS).length
  const foreign = cards.filter((c) => !readable(c.channel_language, 'en', queryLangs(query))).length
  const short = cards.filter((c) => (c.duration_sec ?? 0) > 0 && c.duration_sec < 180).length
  return { old: old / n, foreign: foreign / n, short: short / n, n: cards.length }
}
const pct = (x) => `${Math.round(x * 100)}%`.padStart(4)
const len = (s) => (s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : 'live')

const dir = o.dump || o.offline
if (o.dump) await mkdir(o.dump, { recursive: true })
const report = { at: new Date().toISOString(), source: o.offline ? `offline ${o.offline}` : `fetch ${o.base}`, groups: {}, queries: [] }
for (const [group, queries] of Object.entries(GROUPS)) {
  const sum = { old: 0, foreign: 0, short: 0, q: 0 }
  console.log(`\n## ${group}`)
  for (const query of queries) {
    if (o.only && !o.only.has(query.toLowerCase())) continue
    let saved
    const prior = o.dump && o.resume && existsSync(file(o.dump, query)) ? JSON.parse(await readFile(file(o.dump, query), 'utf8')) : null
    if (prior?.value) saved = prior
    else if (o.dump) {
      saved = await fetchOne(query)
      await writeFile(file(o.dump, query), JSON.stringify(saved))
      await sleep(3500)
    } else {
      if (!existsSync(file(dir, query))) continue
      saved = JSON.parse(await readFile(file(dir, query), 'utf8'))
    }
    const top = englishTop(saved, 10, o.rebuild && saved.value ? await rebuildWin(saved) : saved.value?.v?.win)
    const s = shares(top, saved.at, query)
    const same = saved.live?.length && top.length ? top.every((c, i) => saved.live[i] === c.video_id) : null
    console.log(`\n${query}   old ${pct(s.old)} · foreign ${pct(s.foreign)} · short ${pct(s.short)}${o.dump ? `   (live page ${same ? 'same order' : same === false ? 'DIFFERS' : 'not read'}, ${saved.cache ?? '?'}, vector ${saved.vector ?? '?'})` : ''}`)
    top.forEach((c, i) =>
      console.log(`  ${String(i + 1).padStart(2)}. ${(c.published_at ?? '').slice(0, 4)} ${len(c.duration_sec).padStart(7)} ${String(c.channel_language ?? '-').padEnd(5)} ${c.tier ?? '-'}  ${String(c.title ?? '').slice(0, 62)} | ${c.channel_name ?? ''}`),
    )
    report.queries.push({ group, query, ...s, top: top.map((c) => ({ id: c.video_id, year: (c.published_at ?? '').slice(0, 4), sec: c.duration_sec, lang: c.channel_language, tier: c.tier, title: c.title, channel: c.channel_name })) })
    if (group !== 'guards') {
      sum.old += s.old
      sum.foreign += s.foreign
      sum.short += s.short
      sum.q++
    }
  }
  if (sum.q) report.groups[group] = { queries: sum.q, old: sum.old / sum.q, foreign: sum.foreign / sum.q, short: sum.short / sum.q }
}
console.log('\n## shares of the top 10 (mean over the group\'s queries)\ngroup       queries  >5 years  not English  < 3 min')
for (const [g, s] of Object.entries(report.groups)) console.log(`${g.padEnd(12)}${String(s.queries).padStart(7)}  ${pct(s.old).padStart(8)}  ${pct(s.foreign).padStart(11)}  ${pct(s.short).padStart(7)}`)
if (o.json) await writeFile(o.json, JSON.stringify(report, null, 1))
