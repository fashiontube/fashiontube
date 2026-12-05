// Agent access (src/access/): the MCP protocol handling, argument checks and clamping, result shaping (no view counts,
// both links, excerpt length), the rate limits and demand counters, the tools' reads against a real SQLite copy of the
// schema, and the routes (switch, CORS, Origin, body cap, 429, the HTTP mirror).
// D1 is faked with node:sqlite (migrations/ applied to an in-memory database, a small fixture inserted), KV with a Map.
// The modules import the Worker code base (extensionless imports, JSX), so they are bundled with esbuild (a wrangler
// dependency) into memory first, as src/ai/vector.test.mjs does. Run: node --test src/access/*.test.mjs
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
      "export * from './protocol.ts'",
      "export { checkArgs, TOOLS, TOOL_NAMES, INSTRUCTIONS, videoIdOf, tiersOf, MAX_RESULTS } from './defs.ts'",
      "export { videoOut, channelOut, allKeys, EXCERPT_MAX } from './shape.ts'",
      "export { takeCall, recordUse, flush, resetLimitState, usageReport, wantedTerm, agentLimits, useKey, wantedKey, ipKey } from './limits.ts'",
      "export { runSearch, runVideo, runName, runChannel, runListChannels, runNew, runPath, runGuide, guideCounts, resolveChannel } from './data.ts'",
      "export { accessRouter, originOk, readCapped, MAX_BODY } from './router.tsx'",
      "export { openapi } from './openapi.ts'",
      "export { MCP_URL } from './page.tsx'",
      "export { llmsWithoutAgents, LLMS_PAUSED } from './llms.ts'",
      "export { accessOn } from './switch.ts'",
      "export { Hono } from 'hono'",
      "export { channelFilter } from '../ai/retrieve.ts'",
      "export { ftsRowid } from '../ingest/label.ts'",
      "export { CHANNEL_AMONG_MAX, SEARCH_FILTER_CAP, TIER_WALK_MAX, searchVideoIds } from '../lib/db.ts'",
      "export { channelMatches, keywordWindowIds, RECENT_N, searchLongVideos, SEARCH_VECTOR_ALONE_MS, SEARCH_VECTOR_TIMEOUT_MS, tierMatches } from '../ai/search.ts'",
      "export { tierWalk, tierWalkKey } from '../search/data.ts'",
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

// ---------------------------------------------------------------- fakes

const DAY = 86_400_000
const ago = (days) => new Date(Date.now() - days * DAY).toISOString().replace(/\.\d{3}Z$/, 'Z')
const CH = (x) => `UC${x.repeat(22)}`

/** D1 on node:sqlite: prepare/bind/all/first/run and batch; counts the statements run. */
function fakeD1() {
  const db = new DatabaseSync(':memory:')
  const dir = join(here, '..', '..', 'migrations')
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) db.exec(readFileSync(join(dir, f), 'utf8'))
  const stats = { n: 0 }
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => {
      stats.n++
      return { results: db.prepare(sql).all(...args).map((r) => ({ ...r })), success: true }
    },
    first: async (col) => {
      stats.n++
      const r = db.prepare(sql).get(...args)
      return r ? (col ? r[col] : { ...r }) : null
    },
    run: async () => {
      stats.n++
      db.prepare(sql).run(...args)
      return { success: true }
    },
  })
  return { d1: { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) }, db, stats }
}

function fakeKv(init = {}) {
  const m = new Map(Object.entries(init))
  return {
    m,
    get: async (k, type) => {
      const v = m.get(k)
      if (v == null) return null
      return type === 'json' ? JSON.parse(v) : v
    },
    put: async (k, v) => void m.set(k, v),
  }
}

const LONG_DESC = `Chanel by Virginie Viard, the full Fall/Winter 2024 show in Paris. https://example.com/link ${'Tweed, pearls and the Grand Palais. '.repeat(30)}`

function seed(db) {
  const ch = db.prepare(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score, subscribers, site_videos, kind, language, why, why_en) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
  ch.run(CH('a'), '@runwayone', 'Runway One', 'P', 0, 95, 1000, 4, 'official', 'en', '秀场', 'Full runway shows since 1990.')
  ch.run(CH('b'), '@histclass', 'History Class', 'B', 1, 70, 999_999_999, 2, 'pro', 'en', '历史', 'Fashion history lectures.')
  ch.run(CH('c'), '@craftlab', 'Craft Lab', 'C', 0, 80, 5, 1, 'creator', 'en', '工艺', null)
  ch.run(CH('d'), '@bigsubs', 'Big Subs', 'P', 1, 50, 1_000_000_000, 1, 'creator', 'en', null, 'Runway reviews.')
  const v = db.prepare(`INSERT INTO videos (video_id, channel_id, title, description, published_at, duration_sec, view_count, tier, band_rank, content_type, shelf, facts, is_short, channel_only, fashion_relevance, label_v, cats, live_status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'none')`)
  // rowid = ftsRowid(video id), as the exporter and the daily update write every FTS row (the channel filter relies on it)
  const fts = { run: (id, title, desc) => ftsIns.run(BigInt(M.ftsRowid(id)), id, title, desc) }
  const ftsIns = db.prepare(`INSERT INTO video_fts (rowid, video_id, title, description, summary_en, summary_zh) VALUES (?,?,?,?,'','')`)
  const rows = [
    ['AAAAAAAAAA1', 'a', 'Chanel Fall Winter 2024 Runway Show', LONG_DESC, ago(2), 900, 'P', 0, 'runway', 'runway', 'Chanel; Virginie Viard; FW24', 0, 0],
    ['AAAAAAAAAA2', 'b', 'The History of the Chanel Jacket', 'How the tweed jacket became a classic.', ago(40), 1500, 'B', 1, 'history', 'history', 'Chanel; Coco Chanel; tweed jacket', 0, 0],
    ['AAAAAAAAAA3', 'c', 'How to sew a French seam', 'A clean seam for sheer fabrics.', ago(5), 600, 'C', 0, 'tutorial', 'craft', 'french seam', 0, 0],
    ['AAAAAAAAAA4', 'a', 'Chanel backstage #shorts', 'Backstage.', ago(1), 40, 'P', 0, 'backstage', null, 'Chanel', 1, 0],
    ['AAAAAAAAAA5', 'a', 'Chanel live shopping', 'Shop now.', ago(1), 3600, 'P', 0, 'event', null, 'Chanel', 0, 1],
    ['AAAAAAAAAA6', 'd', 'Raf Simons Prada review', 'A review of the Prada show.', ago(3), 800, 'P', 1, 'review', null, 'Raf Simons; Prada; Miuccia Prada', 0, 0],
    ['AAAAAAAAAA7', 'b', 'Raf Simons interview 1999 archive', 'An interview.', ago(400), 1800, 'B', 1, 'interview', 'interviews', 'Raf Simons', 0, 0],
    ['AAAAAAAAAA8', 'a', 'Dior SS25 runway', 'The Dior show.', ago(10), 700, 'P', 0, 'runway', 'runway', 'Dior; SS25', 0, 0],
  ]
  for (const r of rows) {
    v.run(r[0], CH(r[1]), r[2], r[3], r[4], r[5], 123_456_789, r[6], r[7], r[8], r[9], r[10], r[11], r[12], 3, 'v2', 'apparel')
    fts.run(r[0], r[2], r[3])
  }
  const e = db.prepare(`INSERT INTO entities (slug, type, name, count, facets) VALUES (?,?,?,?,?)`)
  e.run('chanel', 'house', 'Chanel', 4, null)
  e.run('raf-simons', 'designer', 'Raf Simons', 2, JSON.stringify({ t: { designer: 2, house: 5, ref: 9 } }))
  e.run('prada', 'house', 'Prada', 1, null)
  e.run('french-seam', 'technique', 'french seam', 1, null)
  e.run('fw24', 'season', 'FW24', 1, null)
  e.run('coco-chanel', 'person', 'Coco Chanel', 1, null)
  e.run('virginie-viard', 'designer', 'Virginie Viard', 1, null)
  const ve = db.prepare(`INSERT INTO video_entities (slug, video_id, type, role) VALUES (?,?,?,?)`)
  for (const [s, id, t, role] of [
    ['chanel', 'AAAAAAAAAA1', 'house', null],
    ['chanel', 'AAAAAAAAAA2', 'house', null],
    ['chanel', 'AAAAAAAAAA4', 'house', null],
    ['chanel', 'AAAAAAAAAA5', 'house', null],
    ['virginie-viard', 'AAAAAAAAAA1', 'designer', 'creative_director'],
    ['fw24', 'AAAAAAAAAA1', 'season', null],
    ['coco-chanel', 'AAAAAAAAAA2', 'person', 'other'],
    ['raf-simons', 'AAAAAAAAAA6', 'designer', null],
    ['raf-simons', 'AAAAAAAAAA7', 'designer', null],
    ['prada', 'AAAAAAAAAA6', 'house', null],
    ['french-seam', 'AAAAAAAAAA3', 'technique', null],
  ])
    ve.run(s, id, t, role)
}

/** More videos for one test: [id, channel letter, title, description, facts, format, tier, fts title?, evergreen?];
 *  channels e–h are made on first use. All band 1 and fashion relevance 3, so the keyword search's order decides. */
function addVideos(db, rows) {
  const ch = db.prepare(`INSERT OR IGNORE INTO channels (channel_id, handle, name, tier, band_rank, score, site_videos, kind, language) VALUES (?,?,?,?,1,60,1,'creator','en')`)
  const v = db.prepare(`INSERT INTO videos (video_id, channel_id, title, description, published_at, duration_sec, view_count, tier, band_rank, content_type, shelf, facts, is_short, channel_only, fashion_relevance, label_v, cats, live_status, evergreen)
    VALUES (?,?,?,?,?,600,1,?,1,?,NULL,?,0,0,3,'v2','apparel','none',?)`)
  // rowid = ftsRowid(video id), as the exporter and the daily update write every FTS row (the channel filter relies on it)
  const fts = { run: (id, title, desc) => ftsIns.run(BigInt(M.ftsRowid(id)), id, title, desc) }
  const ftsIns = db.prepare(`INSERT INTO video_fts (rowid, video_id, title, description, summary_en, summary_zh) VALUES (?,?,?,?,'','')`)
  rows.forEach(([id, c, title, desc, facts, format, tier = 'P', ftsTitle, evergreen = null], i) => {
    ch.run(CH(c), `@chan${c}`, `Channel ${c.toUpperCase()}`, tier)
    v.run(id, CH(c), title, desc, ago(30 + i), tier, format, facts, evergreen)
    fts.run(id, ftsTitle ?? title, desc)
  })
}

/** A data context: fresh SQLite + KV; waitUntil promises collected. */
function world(vars = {}, more = []) {
  const { d1, db, stats } = fakeD1()
  seed(db)
  if (more.length) addVideos(db, more)
  const kv = fakeKv()
  const pending = []
  const env = { DB: d1, RL: kv, AI_PROVIDER: 'mock', ...vars }
  const ctx = { env, host: '127.0.0.1', now: Date.now(), waitUntil: (p) => void pending.push(p) }
  return { env, kv, db, stats, ctx, settle: () => Promise.all(pending.splice(0)) }
}

const FORBIDDEN = /view|like|subscriber/i
const noYouTubeStats = (v) => {
  const bad = [...M.allKeys(v)].filter((k) => FORBIDDEN.test(k))
  assert.deepEqual(bad, [], `no YouTube statistics in ${JSON.stringify(v).slice(0, 200)}`)
}
const videosIn = (v, acc = []) => {
  if (Array.isArray(v)) v.forEach((x) => videosIn(x, acc))
  else if (v && typeof v === 'object') {
    if (typeof v.id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(v.id) && 'title' in v) acc.push(v)
    Object.values(v).forEach((x) => videosIn(x, acc))
  }
  return acc
}
const linksOk = (v) => {
  for (const x of videosIn(v)) {
    assert.equal(x.url, `https://fashiontube.org/${x.short ? 'shorts' : 'v'}/${x.id}`)
    assert.equal(x.youtube, x.short ? `https://www.youtube.com/shorts/${x.id}` : `https://www.youtube.com/watch?v=${x.id}`)
    if (x.excerpt) assert.ok(x.excerpt.length <= M.EXCERPT_MAX)
  }
}

// ---------------------------------------------------------------- protocol (a fake host)

const host = (over = {}) => ({
  serverInfo: { name: 'fashiontube', title: 'FashionTube', version: '1.0.0' },
  instructions: 'test instructions',
  tools: M.TOOLS,
  listTtlMs: 3_600_000,
  callTool: async (name, args) => ({ kind: 'result', structured: { name, args } }),
  ...over,
})
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' } }
const JSON_HDR = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
async function call(body, headers = {}, h = host(), method = 'POST') {
  const r = await M.handleMcpHttp({ method, headers: new Headers({ ...JSON_HDR, ...headers }), body: typeof body === 'string' ? body : JSON.stringify(body) }, h)
  return { ...r, json: r.body ? JSON.parse(r.body) : null }
}
const modern = (method, params = {}, extra = {}) => [
  { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: META } },
  { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...extra },
]

test('initialize: same legacy version back, else the latest legacy; instructions and server info; no session id', async () => {
  for (const [asked, got] of [['2025-06-18', '2025-06-18'], ['2025-03-26', '2025-03-26'], ['2025-11-25', '2025-11-25'], ['2024-11-05', '2025-11-25'], ['2026-07-28', '2025-11-25']]) {
    const r = await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: asked, capabilities: {}, clientInfo: { name: 'x', version: '1' } } })
    assert.equal(r.status, 200)
    assert.equal(r.json.result.protocolVersion, got, asked)
    assert.equal(r.json.result.instructions, 'test instructions')
    assert.deepEqual(r.json.result.capabilities, { tools: { listChanged: false } })
    assert.equal(r.json.result.serverInfo.name, 'fashiontube')
    assert.ok(!Object.keys(r.headers).some((k) => /session/i.test(k)))
  }
  const bad = await call({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} })
  assert.equal(bad.json.error.code, -32602)
})

test('notifications and client responses: 202 with no body; ping and tools/list (legacy)', async () => {
  const n = await call({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-06-18' })
  assert.equal(n.status, 202)
  assert.equal(n.body, null)
  assert.equal((await call({ jsonrpc: '2.0', id: 9, result: {} })).status, 202)
  assert.deepEqual((await call({ jsonrpc: '2.0', id: 3, method: 'ping' })).json, { jsonrpc: '2.0', id: 3, result: {} })
  const l = await call({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, { 'mcp-protocol-version': '2025-11-25' })
  assert.equal(l.status, 200)
  assert.equal(l.json.result.tools.length, 8)
  assert.equal(l.json.result.resultType, undefined, 'legacy results carry no resultType')
  for (const t of l.json.result.tools) {
    assert.match(t.name, /^[a-z_]{1,128}$/)
    assert.equal(t.inputSchema.type, 'object')
    assert.equal(t.annotations.readOnlyHint, true)
  }
})

test('modern 2026-07-28: server/discover, tools/list, tools/call with resultType, cache hints and serverInfo', async () => {
  const d = await call(...modern('server/discover'))
  assert.equal(d.status, 200)
  assert.equal(d.json.result.resultType, 'complete')
  assert.deepEqual(d.json.result.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'])
  assert.equal(d.json.result.instructions, 'test instructions')
  assert.equal(d.json.result.cacheScope, 'public')
  assert.ok(d.json.result.ttlMs > 0)
  assert.equal(d.json.result._meta['io.modelcontextprotocol/serverInfo'].name, 'fashiontube')
  const l = await call(...modern('tools/list'))
  assert.equal(l.json.result.tools.length, 8)
  assert.equal(l.json.result.ttlMs, 3_600_000)
  const [body, hdr] = modern('tools/call', { name: 'get_name', arguments: { name: 'Chanel' } }, { 'mcp-name': 'get_name' })
  const c = await call(body, hdr)
  assert.equal(c.status, 200)
  assert.equal(c.json.result.resultType, 'complete')
  assert.equal(c.json.result.isError, false)
  assert.deepEqual(c.json.result.structuredContent, { name: 'get_name', args: { name: 'Chanel' } })
  assert.deepEqual(JSON.parse(c.json.result.content[0].text), c.json.result.structuredContent, 'text = the serialized structured content')
  // Mcp-Name in the base64 sentinel form
  const enc = `=?base64?${Buffer.from('get_name').toString('base64')}?=`
  assert.equal((await call(body, { ...hdr, 'mcp-name': enc })).status, 200)
})

test('modern: missing _meta → 400 -32602; header missing or mismatching → 400 -32020; ping removed → 404 -32601', async () => {
  const noMeta = await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' })
  assert.equal(noMeta.status, 400)
  assert.equal(noMeta.json.error.code, -32602)
  const noCaps = await call({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' })
  assert.equal(noCaps.json.error.code, -32602)
  const [b, h] = modern('tools/list')
  for (const [hdr, why] of [
    [{ ...h, 'mcp-method': undefined }, 'no Mcp-Method'],
    [{ ...h, 'mcp-method': 'tools/call' }, 'Mcp-Method differs'],
    [{ ...h, 'mcp-protocol-version': '2025-06-18' }, 'version header differs'],
  ]) {
    const clean = Object.fromEntries(Object.entries(hdr).filter(([, v]) => v !== undefined))
    const r = await call(b, clean)
    assert.equal(r.status, 400, why)
    assert.equal(r.json.error.code, -32020, why)
    assert.equal(r.json.id, 1)
  }
  const noHeader = await call(b, { 'mcp-method': 'tools/list' })
  assert.equal(noHeader.json.error.code, -32020, 'a body that says 2026-07-28 needs the header')
  const [cb, ch] = modern('tools/call', { name: 'get_name', arguments: {} })
  assert.equal((await call(cb, ch)).json.error.code, -32020, 'tools/call needs Mcp-Name')
  assert.equal((await call(cb, { ...ch, 'mcp-name': 'get_video' })).json.error.code, -32020)
  const ping = await call(...modern('ping'))
  assert.equal(ping.status, 404)
  assert.equal(ping.json.error.code, -32601)
  const unk = await call(...modern('resources/list'))
  assert.equal(unk.status, 404)
})

test('versions: an unsupported MCP-Protocol-Version header → 400 -32022 listing the supported ones', async () => {
  const r = await call({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, { 'mcp-protocol-version': '2099-01-01' })
  assert.equal(r.status, 400)
  assert.equal(r.json.error.code, -32022)
  assert.equal(r.json.id, 5)
  assert.deepEqual(r.json.error.data, { supported: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'], requested: '2099-01-01' })
  const m = await call({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: { _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' })
  assert.equal(m.json.error.code, -32020, 'body and header disagree')
})

test('malformed input: JSON parse error, not JSON-RPC, bad id, bad params; unknown method (legacy 200), unknown tool', async () => {
  const p = await call('{"jsonrpc":')
  assert.equal(p.status, 400)
  assert.equal(p.json.error.code, -32700)
  assert.equal('id' in p.json, false, 'no id when it could not be read')
  for (const body of [{ id: 1, method: 'ping' }, 'null', '42', { jsonrpc: '1.0', id: 1, method: 'ping' }]) {
    const r = await call(body)
    assert.equal(r.status, 400)
    assert.equal(r.json.error.code, -32600)
  }
  assert.equal((await call({ jsonrpc: '2.0', id: null, method: 'ping' })).json.error.code, -32600)
  assert.equal((await call({ jsonrpc: '2.0', id: 1.5, method: 'ping' })).json.error.code, -32600)
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 7 })).json.error.code, -32600)
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: [1] })).json.error.code, -32602)
  const u = await call({ jsonrpc: '2.0', id: 'x', method: 'prompts/list' })
  assert.equal(u.status, 200)
  assert.deepEqual(u.json, { jsonrpc: '2.0', id: 'x', error: { code: -32601, message: 'Method not found: prompts/list' } })
  const t = await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'drop_tables', arguments: {} } })
  assert.equal(t.json.error.code, -32602)
  assert.match(t.json.error.message, /Unknown tool/)
  assert.equal((await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_name', arguments: 'x' } })).json.error.code, -32602)
})

test('HTTP: GET / DELETE 405 with Allow; Content-Type 415; Accept without JSON 406', async () => {
  for (const m of ['GET', 'DELETE', 'PUT']) {
    const r = await call('', {}, host(), m)
    assert.equal(r.status, 405)
    assert.equal(r.headers.Allow, 'POST, OPTIONS')
  }
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'content-type': 'application/json; charset=utf-8' })).status, 200)
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, { accept: 'text/event-stream' })).status, 406)
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, { accept: 'application/json;q=0, text/html' })).status, 406)
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, { accept: '*/*' })).status, 200)
  assert.equal(M.acceptsJson('application/json, text/event-stream'), true)
})

test('batches: 2025-03-26 only, initialize never inside one, notifications alone → 202, at most MAX_BATCH', async () => {
  const b = await call([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26' } }])
  assert.equal(b.status, 200)
  assert.deepEqual(b.json.map((x) => x.id), [1, 2])
  assert.equal(b.json[1].error.code, -32600)
  assert.equal((await call([{ jsonrpc: '2.0', method: 'notifications/initialized' }])).status, 202)
  assert.equal((await call([{ jsonrpc: '2.0', id: 1, method: 'ping' }], { 'mcp-protocol-version': '2025-06-18' })).status, 400)
  assert.equal((await call([])).status, 400)
  assert.equal((await call(Array.from({ length: M.MAX_BATCH + 1 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' })))).status, 400)
})

test('tool outcomes: isError result, rate limit → 429 with Retry-After and code 429, a throw → -32603', async () => {
  const e = await call({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_videos', arguments: {} } }, {}, host({ callTool: async () => ({ kind: 'result', isError: true, text: '"query" is required.' }) }))
  assert.equal(e.json.result.isError, true)
  assert.equal(e.json.result.content[0].text, '"query" is required.')
  assert.equal(e.json.result.structuredContent, undefined)
  const l = await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_videos', arguments: { query: 'x' } } }, {}, host({ callTool: async () => ({ kind: 'limited', message: 'slow down', retryAfterS: 42, data: { scope: 'ip_minute' } }) }))
  assert.equal(l.status, 429)
  assert.equal(l.headers['Retry-After'], '42')
  assert.equal(l.json.error.code, 429)
  assert.equal(l.json.error.data.retry_after_s, 42)
  const t = await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_videos', arguments: { query: 'x' } } }, {}, host({ callTool: async () => { throw new Error('boom') } }))
  assert.equal(t.json.error.code, -32603)
})

// ---------------------------------------------------------------- argument checks and clamping

test('arguments: required, clamped, read leniently, enums and dates checked with a message the model can act on', () => {
  const now = Date.parse('2026-11-17T12:00:00Z')
  const ok = (tool, a) => {
    const r = M.checkArgs(tool, a, now)
    assert.equal(r.ok, true, JSON.stringify(r))
    return r.args
  }
  const bad = (tool, a, re) => {
    const r = M.checkArgs(tool, a, now)
    assert.equal(r.ok, false, `${tool} ${JSON.stringify(a)}`)
    if (re) assert.match(r.message, re)
  }
  const s = ok('search_videos', { query: '  Margiela   tabi ', limit: '5', tier: 'p, k', since: '7d', kind: 'Any' })
  assert.deepEqual(s, { query: 'Margiela tabi', tiers: ['P', 'K'], format: undefined, channel: undefined, since: 20261110, until: undefined, kind: 'any', limit: 5 })
  assert.equal(ok('search_videos', { query: 'x', limit: 999 }).limit, 20)
  assert.equal(ok('search_videos', { query: 'x', limit: 0 }).limit, 1)
  assert.equal(ok('search_videos', { query: 'x' }).limit, 10)
  assert.equal(ok('search_videos', { query: 'x'.repeat(500) }).query.length, 200)
  assert.deepEqual(ok('search_videos', { query: 'x', tier: ['a', 'B'] }).tiers, ['A', 'B'])
  assert.equal(ok('search_videos', { query: 'x', format: 'Red Carpet' }).format, 'red_carpet')
  assert.equal(ok('search_videos', { query: 'x', since: '2024-01-05', until: '2024-12-31' }).since, 20240105)
  assert.equal(ok('search_videos', { query: 'x', unknown_key: 1 }).query, 'x', 'unknown keys are ignored')
  bad('search_videos', {}, /"query" is required/)
  bad('search_videos', { query: '   ' }, /required/)
  bad('search_videos', { query: { a: 1 } }, /string/)
  bad('search_videos', { query: 'x', limit: 'ten' }, /whole number/)
  bad('search_videos', { query: 'x', tier: '1' }, /letters A–Z/)
  bad('search_videos', { query: 'x', format: 'opera' }, /one of: runway/)
  bad('search_videos', { query: 'x', since: 'yesterday-ish' }, /YYYY-MM-DD/)
  bad('search_videos', { query: 'x', until: '31/12/2024' }, /YYYY-MM-DD/)
  // a date that does not exist is refused, not read as another day (sweep 2026-11-25: since=2024-13-45 passed)
  for (const d of ['2024-13-45', '2024-02-30', '2023-02-29', '2024-00-10', '2024-1-32']) bad('search_videos', { query: 'x', since: d }, /a day that exists/)
  for (const d of ['2024-13-01', '2024-02-30']) bad('search_videos', { query: 'x', until: d }, /a day that exists/)
  assert.equal(ok('search_videos', { query: 'x', since: '2024-02-29', until: '2024-02-29' }).since, 20240229) // a leap day exists
  assert.equal(ok('search_videos', { query: 'x', since: '2024-1-5' }).since, 20240105)
  bad('search_videos', { query: 'x', kind: 'reels' }, /long, short, any/)

  for (const [input, id] of [
    ['dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30', 'dQw4w9WgXcQ'],
    ['https://youtu.be/dQw4w9WgXcQ?si=abc', 'dQw4w9WgXcQ'],
    ['https://www.youtube.com/shorts/dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
    ['https://fashiontube.org/v/dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
  ])
    assert.equal(ok('get_video', { video: input }).id, id)
  assert.equal(ok('get_video', { url: 'https://youtu.be/dQw4w9WgXcQ' }).id, 'dQw4w9WgXcQ')
  bad('get_video', { video: 'not a video' }, /11-character/)
  bad('get_video', {}, /required/)

  assert.deepEqual(ok('get_name', { name: 'Raf Simons', limit: 50 }), { name: 'Raf Simons', limit: 12 })
  assert.deepEqual(ok('get_channel', { handle: '@vogue' }), { channel: '@vogue', limit: 6 })
  assert.deepEqual(ok('list_channels', { tier: 'p', band: 'Featured' }), { tier: 'P', query: undefined, band: 0, limit: 12 })
  bad('list_channels', {}, /Give "tier"/)
  bad('list_channels', { tier: 'A,B' }, /one letter/)
  assert.deepEqual(ok('whats_new', {}), { days: 7, tier: undefined, shelf: undefined, name: undefined, kind: 'long', limit: 10 })
  assert.equal(ok('whats_new', { days: 90 }).days, 30)
  bad('whats_new', { tier: 'P', shelf: 'runway' }, /at most one/)
  bad('whats_new', { shelf: 'runway', kind: 'short' }, /short/)
  bad('whats_new', { shelf: 'opera' }, /one of/)
  assert.deepEqual(ok('learning_path', { topic: 'tailoring' }), { topic: 'tailoring' })
  bad('learning_path', {}, /topic/)
  assert.deepEqual(ok('library_guide', { anything: 1 }), {})
  assert.equal(M.checkArgs('nope', {}).ok, false)
})

// ---------------------------------------------------------------- result shaping

test('shaping: a whitelist (no view, like or subscriber counts), both links, Shorts links, excerpt capped at 300', () => {
  const row = { video_id: 'AAAAAAAAAA1', title: '  A   title ', published_at: '2026-11-01T10:00:00Z', duration_sec: 3725, view_count: 9e9, like_count: 5, tier: 'P', content_type: 'runway', live_status: 'none', is_short: 0, channel_id: CH('a'), channel_name: 'Runway One', channel_handle: '@runwayone', facts: 'Chanel; FW24', description: 'x '.repeat(2000) }
  const v = M.videoOut(row, { excerpt: 5000, why: 'matches: chanel' })
  noYouTubeStats(v)
  assert.deepEqual(Object.keys(v), ['id', 'title', 'url', 'youtube', 'channel', 'handle', 'published', 'duration', 'format', 'tier', 'labels', 'excerpt', 'why'])
  assert.equal(v.title, 'A title')
  assert.equal(v.duration, '1:02:05')
  assert.equal(v.tier, 'P (Runway)')
  assert.equal(v.published, '2026-11-01')
  assert.ok(v.excerpt.length <= 300)
  linksOk(v)
  const s = M.videoOut({ ...row, is_short: 1, description: null })
  assert.equal(s.short, true)
  assert.equal(s.url, 'https://fashiontube.org/shorts/AAAAAAAAAA1')
  assert.equal(s.youtube, 'https://www.youtube.com/shorts/AAAAAAAAAA1')
  assert.equal(s.excerpt, undefined, 'no excerpt unless asked')
  const up = M.videoOut({ ...row, live_status: 'upcoming', scheduled_start: '2026-12-01T18:00:00Z' })
  assert.equal(up.live, 'upcoming')
  assert.equal(up.starts, '2026-12-01T18:00:00Z')
  const c = M.channelOut({ channel_id: CH('a'), handle: '@runwayone', name: 'Runway One', tier: 'P', band_rank: 0, score: 95, subscribers: 123, video_count: 9, kind: 'official', language: 'en', region: 'fr', site_videos: 40, why: '秀场', why_en: 'Full shows.' })
  noYouTubeStats(c)
  assert.equal(c.url, 'https://fashiontube.org/c/@runwayone')
  assert.equal(c.youtube, `https://www.youtube.com/channel/${CH('a')}`)
  assert.equal(c.band, 'featured')
  assert.equal(c.why, 'Full shows.')
})

// ---------------------------------------------------------------- rate limits and the demand signal

test('limits: per IP per minute, per IP per day, site-wide per day; vars override; 429 data says when', async () => {
  M.resetLimitState()
  const kv = fakeKv()
  const lc = { kv, waitUntil: () => undefined, now: Date.parse('2026-11-17T15:00:10Z') }
  for (let i = 0; i < 30; i++) assert.equal((await M.takeCall(lc, {}, '1.1.1.1')).ok, true)
  const m = await M.takeCall(lc, {}, '1.1.1.1')
  assert.equal(m.ok, false)
  assert.equal(m.scope, 'ip_minute')
  assert.equal(m.retryAfterS, 50)
  assert.match(m.message, /Retry after 50 seconds/)
  assert.equal((await M.takeCall(lc, {}, '2.2.2.2')).ok, true, 'another IP is not affected')
  M.resetLimitState()
  const kv2 = fakeKv({ [M.ipKey('2026-11-17', '3.3.3.3')]: JSON.stringify({ d: 300, m: 0, n: 0 }) })
  const d = await M.takeCall({ ...lc, kv: kv2 }, {}, '3.3.3.3')
  assert.equal(d.scope, 'ip_day')
  assert.equal(d.resetsAt, '2026-11-18T05:00:00.000Z', 'midnight New York')
  assert.equal((await M.takeCall({ ...lc, kv: kv2 }, { AGENT_LIMIT_IP_DAY: '500' }, '3.3.3.3')).ok, true)
  M.resetLimitState()
  const kv3 = fakeKv({ [M.useKey('2026-11-17')]: JSON.stringify({ total: 50_000 }) })
  assert.equal((await M.takeCall({ ...lc, kv: kv3 }, {}, '4.4.4.4')).scope, 'global_day')
  assert.deepEqual(M.agentLimits({ AGENT_LIMIT_IP_MINUTE: '5', AGENT_LIMIT_GLOBAL_DAY: 'x' }), { ipDay: 300, ipMinute: 5, globalDay: 50_000 })
})

test('demand: calls per tool per ET day, errors, and short anonymous searches that found little', async () => {
  M.resetLimitState()
  const kv = fakeKv()
  const lc = { kv, waitUntil: () => undefined, now: Date.parse('2026-11-17T15:00:00Z') }
  M.recordUse(lc, { tool: 'search_videos', via: 'mcp', wanted: { kind: 'search', term: '  Opera   Gloves ' } })
  M.recordUse(lc, { tool: 'search_videos', via: 'http', wanted: { kind: 'search', term: 'mail me at a@b.co' } })
  M.recordUse(lc, { tool: 'get_name', via: 'mcp', wanted: { kind: 'name', term: 'call 5551234567' } })
  M.recordUse(lc, { tool: 'get_name', via: 'mcp', error: true })
  await M.flush(kv)
  const r = await M.usageReport(kv, 2, lc.now)
  assert.deepEqual(r['2026-11-17'], { total: 4, errors: 1, tools: { search_videos: 2, get_name: 1 }, via: { mcp: 3, http: 1 }, wanted: { search: { 'opera gloves': 1 }, name: {}, path: {} } })
  assert.equal(M.wantedTerm('https://x.com'), null)
  M.recordUse(lc, { tool: 'search_videos', via: 'mcp', wanted: { kind: 'search', term: 'opera gloves' } })
  await M.flush(kv)
  const r2 = await M.usageReport(kv, 1, lc.now)
  assert.equal(r2['2026-11-17'].total, 5)
  assert.equal(r2['2026-11-17'].wanted.search['opera gloves'], 2)
})

// ---------------------------------------------------------------- the tools against SQLite

test('search_videos: keyword search, filters, gate, links, no statistics, KV cache, wanted when thin', async () => {
  const w = world()
  const s = (a) => M.runSearch(w.ctx, { tiers: [], kind: 'long', limit: 10, ...a })
  const r = await s({ query: 'chanel' })
  assert.deepEqual(r.data.results.map((x) => x.id), ['AAAAAAAAAA1', 'AAAAAAAAAA2'], 'long, listed videos only (no Short, no channel-only)')
  assert.equal(r.data.search, 'keyword')
  assert.match(r.data.results[0].why, /chanel/)
  assert.deepEqual(r.wanted, { kind: 'search', term: 'chanel' }, 'fewer than 3 found: on the demand list')
  noYouTubeStats(r.data)
  linksOk(r.data)
  assert.ok(r.data.results[0].excerpt.length <= 160)
  assert.ok(!r.data.results[0].excerpt.includes('https://'), 'links are cleaned out of excerpts')
  await w.settle()
  const before = w.stats.n
  await s({ query: '  CHANEL ' })
  assert.equal(w.stats.n, before, 'the same normalized search is served from KV')
  assert.equal((await s({ query: 'chanel', limit: 1 })).data.results.length, 1)
  assert.deepEqual((await s({ query: 'chanel', kind: 'short' })).data.results.map((x) => [x.id, x.short]), [['AAAAAAAAAA4', true]])
  assert.deepEqual((await s({ query: 'chanel', format: 'history' })).data.results.map((x) => x.id), ['AAAAAAAAAA2'])
  assert.deepEqual((await s({ query: 'chanel', until: ago(20).slice(0, 10) })).data.results.map((x) => x.id), ['AAAAAAAAAA2'])
  assert.deepEqual((await s({ query: 'chanel', tiers: ['B'] })).data.results.map((x) => x.id), ['AAAAAAAAAA2'])
  assert.deepEqual((await s({ query: 'chanel', channel: '@histclass' })).data.results.map((x) => x.id), ['AAAAAAAAAA2'])
  const unknownCh = await s({ query: 'chanel', channel: '@nobody' })
  assert.match(unknownCh.data.note, /not in the library/)
  const none = await s({ query: 'bitcoin price prediction' })
  assert.deepEqual(none.data.results, [])
  assert.match(none.data.note, /Nothing in the library/)
  assert.deepEqual(none.wanted, { kind: 'search', term: 'bitcoin price prediction' })
  const zh = await s({ query: '香奈儿 2024' })
  assert.ok(zh.data.results.some((x) => x.id === 'AAAAAAAAAA1'), 'a house written in Chinese also finds the Latin titles')
})

test('search_videos: the videos that lack none of the season, year or name asked for come first; the rest keep their order', async () => {
  const w = world({}, [
    // Chanel FW24 runway: two shows of other seasons rank above the FW24 show by keywords alone
    ['BBBBBBBBBB1', 'e', 'Chanel Fall Winter 2018/19 Runway Show', 'The Chanel runway, years before FW24.', 'Chanel; FW18', 'runway'],
    // (one word more than the row above: the two would tie on keywords, and a tie's order is the FTS rows' order)
    ['BBBBBBBBBB2', 'f', 'CHANEL Haute Couture Spring Summer 2024 Runway', 'Chanel couture runway, some months before FW24.', 'Chanel; Couture SS24', 'runway'],
    ['BBBBBBBBBB3', 'g', 'CHANEL Fall-Winter 2024/25 Ready-to-Wear Show', 'The Chanel FW24 runway in Paris.', 'Chanel; FW24', 'runway'],
    // Prada SS25 review: the SS12 review ranks first by keywords alone
    ['BBBBBBBBBB4', 'e', 'Prada SS12 Review', 'A Prada review, long before SS25.', 'Prada; SS12', 'review'],
    ['BBBBBBBBBB5', 'f', 'Prada Spring Summer 2025 Womenswear', 'A Prada SS25 review of the show.', 'Prada; SS25', 'review'],
    // Chanel FW 2024 written in Chinese (the tool description's example): the FTS text is split per character, as the exporter writes it
    ['BBBBBBBBBB6', 'e', 'ELLE TV-Chanel 2013秋冬秀', 'Chanel 秋冬', 'Chanel; FW13', 'runway', 'P', 'ELLE TV-Chanel 2013 秋 冬 秀'],
    ['BBBBBBBBBB7', 'f', 'Chanel 2014秋冬巴黎時裝週', 'Chanel 秋冬', 'Chanel; FW14', 'runway', 'P', 'Chanel 2014 秋 冬 巴 黎 時 裝 週'],
    ['BBBBBBBBBB8', 'g', 'CHANEL 2024/25秋冬高級成衣系列', 'Chanel 秋冬', 'Chanel', 'runway', 'P', 'CHANEL 2024/25 秋 冬 高 級 成 衣 系 列'],
    ['BBBBBBBBBB9', 'h', '香奈儿2024秋冬大秀', 'Chanel 秋冬', 'Chanel', 'runway', 'P', '香 奈 儿 2024 秋 冬 大 秀'],
  ])
  const ids = async (query) => (await M.runSearch(w.ctx, { query, tiers: [], kind: 'long', limit: 10 })).data.results
  const fw = await ids('Chanel FW24 runway')
  // FW24 in any spelling (2026-11-26, search/season.ts): Fall Winter 2024 and the Chinese 2024 autumn-winter titles are
  // found too, and come first with the FW24 show; the other seasons keep their search order after them
  assert.deepEqual(fw.map((x) => x.id), ['AAAAAAAAAA1', 'BBBBBBBBBB3', 'BBBBBBBBBB9', 'BBBBBBBBBB8', 'BBBBBBBBBB1', 'BBBBBBBBBB2'], 'the FW24 shows first, the others in their search order')
  assert.match(fw[1].why, /matches: fw24/)
  assert.match(fw[4].why, /missing: fw24/)
  const ss = await ids('Prada SS25 review')
  assert.deepEqual(ss.map((x) => x.id), ['BBBBBBBBBB5', 'BBBBBBBBBB4'])
  assert.match(ss[1].why, /missing: ss25/)
  const zh = await ids('香奈儿 2024 秋冬')
  // 2024 + autumn-winter in Chinese is FW24 in any spelling: the English FW24 shows are found with the Chinese ones and
  // lead; the FW13 / FW14 shows are no longer matched, and the shows of other seasons that mention FW24 come last
  assert.deepEqual(zh.map((x) => x.id), ['AAAAAAAAAA1', 'BBBBBBBBBB9', 'BBBBBBBBBB3', 'BBBBBBBBBB8', 'BBBBBBBBBB1', 'BBBBBBBBBB2'], 'the FW24 shows first, each group in its search order')
  assert.match(zh[1].why, /matches: .*2024/, 'a year written against Han characters counts')
  assert.match(zh[4].why, /missing: 2024/)
})

const TRENCH = [
  ['CCCCCCCCCC1', 'e', 'Sew a Trench Coat Part 1', 'Sewing a trench coat.', 'trench coat; sewing', 'tutorial', 'C'],
  ['CCCCCCCCCC2', 'e', 'Sew a Trench Coat Part 2', 'Sewing a trench coat.', 'trench coat; sewing', 'tutorial', 'C'],
  ['CCCCCCCCCC3', 'e', 'Sew a Trench Coat Part 3', 'Sewing a trench coat.', 'trench coat; sewing', 'tutorial', 'C'],
  ['CCCCCCCCCC4', 'f', 'Trench Coat Pattern Drafting', 'Drafting a trench coat pattern.', 'trench coat; pattern making', 'tutorial', 'C'],
  // a history video from a channel outside the history tier, and a documentary that does not date (the History shelf)
  ['CCCCCCCCCC5', 'g', 'The History of the Trench Coat', 'From the trenches of 1914 to the city: the trench coat.', 'trench coat; Burberry', 'history', 'K', undefined, 3],
  ['CCCCCCCCCC6', 'h', 'Trench Coat: From the Trenches to the Runway', 'A documentary on the trench coat.', 'trench coat; Aquascutum', 'documentary', 'S', undefined, 3],
  // an interview on a history-tier channel is an interview, not history
  ['CCCCCCCCCC7', 'i', 'Talking Trench Coats with a Burberry Tailor', 'An interview about the trench coat.', 'trench coat; Burberry', 'interview', 'B'],
  ['CCCCCCCCCC8', 'j', 'Burberry Trench Coat Review', 'Is the trench coat worth it?', 'trench coat; Burberry', 'review', 'W'],
  // found by its description, but not about the trench coat (title and tags): never a step
  ['CCCCCCCCCC9', 'k', 'Why This U.S. Navy Jacket Killed The Peacoat', 'Not a trench coat: the peacoat.', 'peacoat; US Navy', 'history', 'B'],
  ['CCCCCCCCC10', 'l', 'Trench Coat Lookbook', 'Five ways with a trench coat.', 'trench coat', 'lookbook', 'X'],
]

test('learning_path: every step about the topic, staged by what the video is (not its tier), stages left out said, thin said', async () => {
  const run = async (rows, topic = 'the history of the trench coat') => (await M.runPath(world({}, rows).ctx, { topic })).data
  const p = await run(TRENCH)
  const ids = p.steps.map((s) => s.id)
  assert.ok(!ids.includes('CCCCCCCCCC9'), 'the peacoat video is not a step')
  assert.deepEqual(
    p.steps.map((s) => s.stage),
    ['history: where it comes from', 'history: where it comes from', 'craft: how it is made', 'craft: how it is made', 'film or interview: the people behind it', 'criticism: how to look at it', 'more: lookbook'],
  )
  assert.deepEqual(new Set(ids.slice(0, 2)), new Set(['CCCCCCCCCC5', 'CCCCCCCCCC6']), 'history: the K-tier history video and the timeless documentary')
  assert.ok(ids.includes('CCCCCCCCCC4') && ids.filter((id) => /^CCCCCCCCCC[123]$/.test(id)).length === 1, 'craft: one video per channel')
  assert.equal(ids[4], 'CCCCCCCCCC7', 'the interview from a history-tier channel is an interview')
  assert.equal(ids[5], 'CCCCCCCCCC8')
  assert.deepEqual(p.steps.map((s) => s.step), [1, 2, 3, 4, 5, 6, 7])
  assert.equal(p.thin, undefined)
  assert.equal(p.note, undefined)
  linksOk(p)
  noYouTubeStats(p)

  const noReview = await run(TRENCH.filter((r) => ['CCCCCCCCCC1', 'CCCCCCCCCC4', 'CCCCCCCCCC5', 'CCCCCCCCCC7'].includes(r[0])))
  assert.deepEqual(noReview.steps.map((s) => s.stage.split(':')[0]), ['history', 'craft', 'craft', 'film or interview'])
  assert.deepEqual(new Set(noReview.steps.map((s) => s.id)), new Set(['CCCCCCCCCC5', 'CCCCCCCCCC1', 'CCCCCCCCCC4', 'CCCCCCCCCC7']))
  assert.equal(noReview.thin, undefined)
  assert.equal(noReview.note, 'Nothing in the library on this topic for: criticism (left out).')

  const craftOnly = await run([...TRENCH.filter((r) => ['CCCCCCCCCC1', 'CCCCCCCCCC4'].includes(r[0])), ['CCCCCCCCC11', 'n', 'Trench Coat Lining Tutorial', 'Lining a trench coat.', 'trench coat; lining', 'tutorial', 'C']])
  assert.equal(craftOnly.steps.length, 3)
  assert.equal(craftOnly.thin, true, 'three tutorials are not a path')
  assert.match(craftOnly.note, /thin on this topic.*Nothing in the library on this topic for: history, films and interviews, criticism/)

  const none = await M.runPath(world({}, TRENCH).ctx, { topic: 'quantum knitting on Mars' })
  assert.deepEqual(none.data.steps, [])
  assert.equal(none.data.thin, true)
  assert.deepEqual(none.wanted, { kind: 'path', term: 'quantum knitting on Mars' })
})

test("search_videos with a channel: only the channel's FTS rows are ranked; a channel over CHANNEL_AMONG_MAX keeps the plain filter", async () => {
  const w = world()
  const f = await M.channelFilter(w.env.DB, CH('b'))
  assert.equal(f.channelId, CH('b'))
  assert.deepEqual(new Set(f.channelRids), new Set(['AAAAAAAAAA2', 'AAAAAAAAAA7'].map((id) => M.ftsRowid(id))))
  const sqls = []
  const prepare = w.env.DB.prepare
  w.env.DB.prepare = (sql) => (sqls.push(sql), prepare(sql))
  const r = await M.runSearch(w.ctx, { tiers: [], kind: 'long', limit: 10, query: 'chanel', channel: '@histclass' })
  assert.deepEqual(r.data.results.map((x) => x.id), ['AAAAAAAAAA2'])
  assert.ok(sqls.some((s) => /MATCH[\s\S]*\+video_fts\.rowid IN \(SELECT value FROM json_each/.test(s)), 'the keyword statement reads the channel’s rows only')
  // a channel with more videos than the cap: no rowid list (one bounded read of CAP + 1 ids)
  const ins = w.db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, tier, is_short, channel_only, live_status) VALUES (?,?,?,?,'P',0,0,'none')`)
  w.db.exec('BEGIN')
  for (let i = 0; i <= M.CHANNEL_AMONG_MAX; i++) ins.run(`Z${String(i).padStart(10, '0')}`, CH('z'), 'A big channel', ago(1))
  w.db.exec('COMMIT')
  assert.deepEqual(await M.channelFilter(w.env.DB, CH('z')), { channelId: CH('z') })
})

test("the search page inside one channel: the channel's matches in keyword rank order, long videos or Shorts, as the plain statement", async () => {
  const w = world()
  const db = w.env.DB
  const plain = (q, handle, short = false, tier) => M.searchVideoIds(db, q, { handle, tier, short, limit: 72, offset: 0 })
  for (const [q, h] of [['chanel', '@runwayone'], ['chanel', '@histclass'], ['runway', '@runwayone'], ['raf simons', '@histclass']]) {
    const got = await M.channelMatches(db, q, h, { short: false })
    assert.deepEqual(got, await plain(q, h), `${q} in ${h}`)
    assert.ok(got.length > 0, `${q} in ${h} finds something`)
  }
  assert.deepEqual(new Set(await M.channelMatches(db, 'chanel', '@runwayone', { short: false })), new Set(['AAAAAAAAAA1', 'AAAAAAAAAA5']), 'channel-only videos stay in keyword search')
  assert.deepEqual(await M.channelMatches(db, 'chanel', '@runwayone', { short: true }), ['AAAAAAAAAA4'], 'the Shorts row: the channel’s Shorts')
  assert.deepEqual(await M.channelMatches(db, 'chanel', '@runwayone', { short: false, tier: 'B' }), [], 'a tier the channel is not in')
  assert.deepEqual(await M.channelMatches(db, 'chanel', 'runwayone', { short: false }), await M.channelMatches(db, 'chanel', '@runwayone', { short: false }), 'a handle without @')
  assert.equal(await M.channelMatches(db, 'chanel', '@nobody', { short: false }), null, 'no such channel: the plain statement decides')
  assert.deepEqual(await M.keywordWindowIds(db, 'chanel', { handle: '@histclass' }), ['AAAAAAAAAA2'])
})

/** A broad word in a small tier: 2,100 "makeup" videos in tier Y rank above the 30 long videos and 3 Shorts of tier J that
 *  say it in a longer title, so the 2,000 best matches hold none of tier J's. */
function tierWorld() {
  const w = world()
  w.db.exec(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score, site_videos) VALUES ('${CH('j')}', '@industry', 'Industry', 'J', 1, 60, 40), ('${CH('y')}', '@beauty', 'Beauty', 'Y', 1, 60, 2100)`)
  const v = w.db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, is_short, channel_only, live_status) VALUES (?,?,?,?,600,?,1,?,0,'none')`)
  const f = w.db.prepare(`INSERT INTO video_fts (rowid, video_id, title, description, summary_en, summary_zh) VALUES (?,?,?,'','','')`)
  const add = (id, tier, title, short = 0) => {
    v.run(id, CH(tier.toLowerCase()), title, ago(3), tier, short)
    f.run(BigInt(M.ftsRowid(id)), id, title)
  }
  w.db.exec('BEGIN')
  for (let i = 0; i < 2100; i++) add(`Y${String(i).padStart(10, '0')}`, 'Y', `makeup look ${i}`)
  for (let i = 0; i < 30; i++) add(`J${String(i).padStart(10, '0')}`, 'J', `the business of makeup in the industry this year, a report on brands and buyers ${'and more words '.repeat(i % 5)}${i}`)
  for (let i = 0; i < 3; i++) add(`K${String(i).padStart(10, '0')}`, 'J', `industry makeup news short with a longer title ${i}`, 1)
  for (let i = 0; i < 10; i++) add(`L${String(i).padStart(10, '0')}`, 'J', `industry report ${i}`)
  w.db.exec('COMMIT')
  const cache = { kv: w.kv, waitUntil: (p) => void p }
  return { ...w, cache }
}

test('the search page inside one small tier: its videos’ FTS rows only, the same videos in the same order as the uncapped statement; read once into KV', async () => {
  const w = tierWorld()
  const db = w.env.DB
  const uncapped = (q, tier, short) => M.searchVideoIds(db, q, { tier, short, limit: 5000, offset: 0, cap: 0 })
  const walk = await M.tierWalk(db, w.cache, 'J', {})
  assert.equal(walk.big, false)
  assert.equal(walk.rows.length, 43, 'long videos and Shorts of the tier')
  assert.ok(walk.rows.every((r) => r.rid === M.ftsRowid(r.video_id)))
  assert.ok(w.kv.m.has(M.tierWalkKey('J')), 'kept in KV for everyone')
  for (const [q, short] of [['makeup', false], ['makeup', true], ['industry report', false], ['industry', true], ['brands buyers', false]]) {
    const got = await M.tierMatches(db, q, walk, short)
    assert.deepEqual(got, await uncapped(q, 'J', short), `${q} (${short ? 'Shorts' : 'long'})`)
    assert.ok(got.length > 0, `${q} finds something`)
  }
  assert.equal((await M.tierMatches(db, 'makeup', walk, false)).length, 30)
  // the capped statement alone (a large tier, or no walk) finds none of them: tier Y fills the 2,000 best matches
  assert.deepEqual(await M.searchVideoIds(db, 'makeup', { tier: 'J', short: false, limit: 72, offset: 0 }), [])
  assert.equal(await M.tierMatches(db, 'makeup', null, false), null, 'no walk: the capped statement decides')
  assert.equal(await M.tierMatches(db, 'makeup', { at: 0, big: true, rows: [] }, false), null, 'a large tier: the capped statement decides')
  assert.deepEqual(await M.tierMatches(db, 'makeup', { at: 0, big: false, rows: [] }, true), [], 'a tier without Shorts')
  // the second call in this isolate reads neither KV nor D1
  const before = w.stats.n
  w.kv.m.clear()
  assert.deepEqual(await M.tierWalk(db, w.cache, 'J', {}), walk)
  assert.equal(w.stats.n, before)
})

test('the search page with a tier: page by page from the walk and nothing cut; capped without it, and then the page says so', async () => {
  const w = tierWorld()
  const db = w.env.DB
  const ctx = { env: w.env, hostname: '127.0.0.1', waitUntil: () => {} }
  const all =await M.searchVideoIds(db, 'makeup', { tier: 'J', short: false, limit: 5000, offset: 0, cap: 0 })
  const tierWalk = () => M.tierWalk(db, w.cache, 'J', {})
  const sqls = []
  const prepare = db.prepare
  db.prepare = (sql) => (sqls.push(sql), prepare(sql))
  const p1 = await M.searchLongVideos(ctx, 'makeup', { tier: 'J', page: 1, size: 24, tierWalk })
  const p2 = await M.searchLongVideos(ctx, 'makeup', { tier: 'J', page: 2, size: 24, tierWalk })
  assert.deepEqual([...p1.videos, ...p2.videos].map((v) => v.video_id), all)
  assert.equal(p1.partial, undefined)
  assert.equal(p2.partial, undefined, 'the list ends on page 2 because the tier has no more')
  assert.ok(sqls.some((s) => /video_fts MATCH \?1 AND \+rowid IN \(SELECT value FROM json_each/.test(s)), 'the tier’s rows only')
  assert.ok(!sqls.some((s) => /FROM video_fts f JOIN videos v ON v.video_id = f.video_id/.test(s)), 'never the walk over every match')
  assert.deepEqual(await M.keywordWindowIds(db, 'makeup', { tier: 'J', tierWalk }), all.slice(0, 72), 'the late results leave out what the page shows')
  // without the walk (a large tier, or KV and D1 failed): the 2,000 best matches only, and the page says so
  sqls.length = 0
  const capped = await M.searchLongVideos(ctx, 'makeup', { tier: 'J', page: 1, size: 24 })
  assert.deepEqual(capped.videos, [])
  assert.equal(capped.partial, true)
  assert.ok(sqls.some((s) => s.includes(`ORDER BY rank LIMIT ${M.SEARCH_FILTER_CAP}) f`)), 'the capped statement')
  assert.equal((await M.searchLongVideos(ctx, 'industry report', { tier: 'J', page: 1, size: 24 })).partial, undefined, 'fewer matches than the cap: nothing was cut')
  assert.equal((await M.searchLongVideos(ctx, 'makeup', { tier: 'J', page: 1, size: 24, handle: '@nobody' })).partial, undefined, 'no such channel: nothing was cut')
  assert.deepEqual(await M.keywordWindowIds(db, 'makeup', { tier: 'J' }), [], 'capped too')
})

test('a large tier is marked without reading its rows; it takes the capped statement', async () => {
  const w = world()
  const ins = w.db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, tier, is_short, channel_only, live_status) VALUES (?,?,?,?,'V',0,0,'none')`)
  w.db.exec('BEGIN')
  for (let i = 0; i <= M.TIER_WALK_MAX; i++) ins.run(`V${String(i).padStart(10, '0')}`, CH('v'), 'A big tier', ago(1))
  w.db.exec('COMMIT')
  const sqls = []
  const prepare = w.env.DB.prepare
  w.env.DB.prepare = (sql) => (sqls.push(sql), prepare(sql))
  const walk = await M.tierWalk(w.env.DB, { kv: w.kv, waitUntil: () => {} }, 'V', {})
  assert.deepEqual(walk.rows, [])
  assert.equal(walk.big, true)
  assert.ok(!sqls.some((s) => s.includes('SELECT video_id, is_short FROM videos WHERE tier')), 'its rows are never read')
  assert.equal(await M.tierMatches(w.env.DB, 'chanel', walk, false), null)
})

test('the search page: D1 refusing the keyword read is an error (a busy page, nothing stored), not "nothing found"', async () => {
  const w = world()
  const ctx = { env: w.env, hostname: '127.0.0.1', waitUntil: () => {} }
  const page = { page: 1, size: 24 }
  assert.ok((await M.searchLongVideos(ctx, 'chanel', page)).videos.length > 0)
  const prepare = w.env.DB.prepare
  const failWith = (msg) => {
    w.env.DB.prepare = (sql) => {
      const st = prepare(sql)
      if (!/video_fts/.test(sql)) return st
      const fail = async () => {
        throw new Error(msg)
      }
      return { bind: () => ({ all: fail, first: fail, run: fail }), all: fail, first: fail, run: fail }
    }
  }
  failWith('D1_ERROR: D1 DB is overloaded. Too many requests queued.')
  await assert.rejects(M.searchLongVideos(ctx, 'chanel', page), /overloaded/)
  await assert.rejects(M.searchLongVideos(ctx, 'chanel', { ...page, handle: '@runwayone' }), /overloaded/, 'inside one channel too')
  failWith('SQLITE_ERROR: fts5: syntax error')
  assert.deepEqual((await M.searchLongVideos(ctx, 'chanel', page)).videos, [], 'any other error still reads as no hits')
})

test('the search page: a bare name takes its recent matches of 3 minutes or more into the window, every other place', async () => {
  // 80 old clips whose short titles rank first for "chanel", then 3 recent long videos that rank after them
  const old = Array.from({ length: 80 }, (_, i) => [`OLD${String(i).padStart(8, '0')}`, 'e', `Chanel Chanel ${i}`, 'Chanel.', 'Chanel', 'campaign'])
  const fresh = ['NEW00000001', 'NEW00000002', 'NEW00000003']
  const rec = fresh.map((id, i) => [id, 'f', `A long documentary on the house of Chanel and its new designer, part ${i + 1}`, 'The house today, its studio and its new collection.', 'Chanel', 'documentary'])
  const w = world({}, [...old, ...rec])
  // the recent walk (search/data.ts recentWalk): the three new videos, one of them under 3 minutes
  w.db.prepare(`UPDATE videos SET published_at = ? WHERE video_id LIKE 'NEW%'`).run(ago(2))
  w.db.prepare(`UPDATE videos SET duration_sec = 90 WHERE video_id = 'NEW00000003'`).run()
  const walkRows = fresh.map((id, i) => ({ video_id: id, rid: M.ftsRowid(id), published_at: ago(2), duration_sec: i === 2 ? 90 : 600, tier: 'P', channel_id: CH('f') }))
  const walk = async () => ({ at: Date.now(), from: ago(32), rows: walkRows })
  const ctx = { env: w.env, hostname: '127.0.0.1', waitUntil: () => {} }
  const page = { page: 1, size: 24, walk }
  const plain = await M.searchLongVideos(ctx, 'chanel', page)
  assert.ok(!plain.videos.some((v) => v.video_id.startsWith('NEW')), 'keyword rank alone leaves them out of the window')
  const bare = await M.searchLongVideos(ctx, 'chanel', { ...page, bare: async () => true })
  assert.deepEqual(bare.videos.slice(0, 4).map((v) => v.video_id.slice(0, 3)), ['OLD', 'NEW', 'OLD', 'NEW'], 'every other place from the top')
  assert.ok(!bare.videos.some((v) => v.video_id === 'NEW00000003'), 'under 3 minutes: not taken')
  // not a bare name, inside a tier or a channel, or without a walk: the window as before
  assert.deepEqual((await M.searchLongVideos(ctx, 'chanel', { ...page, bare: async () => false })).videos, plain.videos)
  assert.deepEqual((await M.searchLongVideos(ctx, 'chanel', { page: 1, size: 24, bare: async () => true })).videos, plain.videos)
  for (const narrow of [{ tier: 'P' }, { handle: '@chane' }]) {
    const a = await M.searchLongVideos(ctx, 'chanel', { ...page, ...narrow })
    const b = await M.searchLongVideos(ctx, 'chanel', { ...page, ...narrow, bare: async () => true })
    assert.deepEqual(b.videos, a.videos, JSON.stringify(narrow))
  }
  // the recent read failing: the window it was, not an error
  const prepare = w.env.DB.prepare
  w.env.DB.prepare = (sql) => {
    if (/\+rowid IN/.test(sql)) throw new Error('SQLITE_ERROR: something')
    return prepare(sql)
  }
  assert.deepEqual((await M.searchLongVideos(ctx, 'chanel', { ...page, bare: async () => true })).videos, plain.videos)
  assert.equal(M.RECENT_N, 24)
})

/** A Vectorize index of the read profile (g256) whose nearest neighbours are `ids` (exact cosine 1), and an embedding
 *  model that answers after `ms`: a first-time query whose vector is late. */
function lateVectorEnv(w, ms, ids) {
  const unit = Array.from({ length: 256 }, (_, k) => (k === 1 ? 1 : 0))
  const AI = {
    run: async (_model, input) => {
      await new Promise((r) => setTimeout(r, ms))
      return { data: input.input.map((_, index) => ({ index, object: 'embedding', embedding: unit })), usage: { prompt_tokens: 8 } }
    },
  }
  const VEC_G256 = {
    query: async (v, o) => ({ matches: ids.map((id, i) => ({ id, score: 0.9 - i / 100, ...(o.returnValues ? { values: v } : {}) })) }),
    getByIds: async () => [],
  }
  return { ...w.env, AI_PROVIDER: 'auto', AI, VEC_G256 }
}

test('the search page: a sentence the keyword side finds nothing for waits for its late vector hits and lists them; with keyword hits it does not wait', async () => {
  // production 2026-11-29: the first load of a new sentence said "Nothing in the library" and then showed "More matches"
  // under it; its second load (the query vector cached by then) listed 24 videos
  const w = world()
  const ids = ['AAAAAAAAAA1', 'AAAAAAAAAA8', 'AAAAAAAAAA6']
  const late = M.SEARCH_VECTOR_TIMEOUT_MS + 300
  const sentence = 'show me the best runway shows from paris fashion week this year please'
  assert.deepEqual(await M.keywordWindowIds(w.env.DB, sentence, {}), [], 'the keyword side finds nothing (every word is required)')
  const page = { page: 1, size: 24 }
  const run = async (q, ms = late) => {
    const t0 = Date.now()
    const r = await M.searchLongVideos({ env: lateVectorEnv(w, ms, ids), hostname: 'fashiontube.org', waitUntil: () => {} }, q, page)
    return { ...r, ms: Date.now() - t0 }
  }
  const [alone, kw, tooLate] = await Promise.all([run(sentence), run('chanel'), run(sentence, M.SEARCH_VECTOR_ALONE_MS + 300)])
  assert.equal(alone.vector, 'ok', 'the page waited for the vector')
  assert.deepEqual(alone.videos.map((v) => v.video_id).sort(), [...ids].sort(), 'the vector hits are the results')
  // keyword hits on the page: it is painted at the usual timeout, the vector hits come late ("More matches")
  assert.equal(kw.vector, 'timeout')
  assert.ok(kw.videos.length > 0)
  assert.ok(kw.ms < late, `${kw.ms} ms: the page with keyword hits did not wait for the vector`)
  // the wait has its end: later than that, the late results as before
  assert.equal(tooLate.vector, 'timeout')
  assert.deepEqual(tooLate.videos, [])
  assert.ok(tooLate.ms < M.SEARCH_VECTOR_ALONE_MS + 200, `${tooLate.ms} ms`)
})

test('get_video: labels with roles, related, excerpt ≤ 300, not found = 404 answer', async () => {
  const w = world()
  const r = await M.runVideo(w.ctx, { id: 'AAAAAAAAAA1' })
  assert.equal(r.status, undefined)
  const v = r.data
  assert.equal(v.found, true)
  assert.equal(v.url, 'https://fashiontube.org/v/AAAAAAAAAA1')
  assert.ok(v.excerpt.length <= 300 && v.excerpt.length > 100)
  assert.deepEqual(v.names.map((n) => n.name), ['Chanel', 'Virginie Viard', 'FW24'], 'house, designer, season')
  assert.equal(v.names[1].role, 'creative_director')
  assert.deepEqual(v.categories, ['apparel'])
  assert.ok(Array.isArray(v.related))
  noYouTubeStats(v)
  linksOk(v)
  const cm = await M.runVideo(w.ctx, { id: 'AAAAAAAAAA5' })
  assert.equal(cm.data.listed, false, 'a channel-only video says it is not on the feeds')
  const nf = await M.runVideo(w.ctx, { id: 'ZZZZZZZZZZZ' })
  assert.equal(nf.status, 404)
  assert.equal(nf.data.found, false)
})

test('get_name: resolves names, slugs, aliases and Chinese house names; formats, top and newest; not found', async () => {
  const w = world()
  const r = await M.runName(w.ctx, { name: 'Raf Simons', limit: 8 })
  assert.equal(r.data.slug, 'raf-simons')
  assert.equal(r.data.type, 'designer')
  assert.equal(r.data.url, 'https://fashiontube.org/e/raf-simons')
  assert.deepEqual(r.data.also_tagged_as, ['house'], 'ref is never shown, main type left out')
  assert.deepEqual(new Set(r.data.top.map((x) => x.id)), new Set(['AAAAAAAAAA6', 'AAAAAAAAAA7']))
  assert.deepEqual(r.data.newest.map((x) => x.id), ['AAAAAAAAAA6', 'AAAAAAAAAA7'])
  assert.deepEqual(new Set(r.data.formats.map((f) => f.format)), new Set(['review', 'interview']))
  noYouTubeStats(r.data)
  linksOk(r.data)
  assert.equal((await M.runName(w.ctx, { name: 'raf-simons', limit: 1 })).data.top.length, 1)
  assert.equal((await M.runName(w.ctx, { name: '香奈儿', limit: 8 })).data.slug, 'chanel')
  const nf = await M.runName(w.ctx, { name: 'Qzxv Wplk', limit: 8 })
  assert.equal(nf.status, 404)
  assert.equal(nf.data.other_matches, undefined)
  assert.deepEqual(nf.wanted, { kind: 'name', term: 'Qzxv Wplk' })
})

test('get_name: a name found only by one of its words is not found; the parts are offered; filler words around a name are fine', async () => {
  const w = world()
  const e = w.db.prepare(`INSERT INTO entities (slug, type, name, count, facets) VALUES (?,?,?,?,NULL)`)
  e.run('denim', 'material', 'denim', 11455)
  e.run('couture', 'style', 'couture', 106)
  e.run('dior', 'house', 'Dior', 13381)
  e.run('house', 'house', 'House', 3)
  for (const [name, parts] of [
    ['Xyzzy Denim', ['denim']],
    ['Zorblax Couture', ['couture']],
    ['Chanel Prada', ['chanel', 'prada']], // two names are not one
  ]) {
    const r = await M.runName(w.ctx, { name, limit: 8 })
    assert.equal(r.status, 404, name)
    assert.equal(r.data.found, false, name)
    assert.equal(r.data.name, name)
    assert.equal(r.data.slug, undefined, `${name}: no name's data`)
    assert.equal(r.data.top, undefined)
    assert.deepEqual(r.data.other_matches.map((x) => x.slug), parts, name)
    assert.match(r.data.note, /other_matches are names inside it/)
    assert.deepEqual(r.wanted, { kind: 'name', term: name })
  }
  for (const [name, slug] of [
    ['Raf Simons', 'raf-simons'],
    ['raf simons', 'raf-simons'],
    ['raf-simons', 'raf-simons'],
    ['香奈儿', 'chanel'],
    ['Raf Simons designer', 'raf-simons'],
    ['the designer Raf Simons', 'raf-simons'],
    ['House of Dior', 'dior'],
    ['Denim', 'denim'],
  ]) {
    const r = await M.runName(w.ctx, { name, limit: 8 })
    assert.equal(r.status, undefined, name)
    assert.equal(r.data.found, true, name)
    assert.equal(r.data.slug, slug, name)
  }
  const n = await M.runNew(w.ctx, { name: 'Xyzzy Denim', days: 7, kind: 'long', limit: 10 })
  assert.equal(n.status, 404)
  assert.deepEqual(n.data.other_matches.map((x) => x.slug), ['denim'], 'whats_new by name offers the parts too')
})

test('get_channel and list_channels: by handle, id, link or name; best vetted first, never by subscribers', async () => {
  const w = world()
  for (const input of ['@runwayone', 'runwayone', CH('a'), `https://www.youtube.com/channel/${CH('a')}`, 'https://www.youtube.com/@runwayone/videos', 'https://fashiontube.org/c/%40runwayone', 'Runway One']) {
    const r = await M.runChannel(w.ctx, { channel: input, limit: 2 })
    assert.equal(r.data.id, CH('a'), input)
    assert.equal(r.data.recent.length, 2)
  }
  const one = await M.runChannel(w.ctx, { channel: '@runwayone', limit: 6 })
  assert.equal(one.data.why, 'Full runway shows since 1990.')
  assert.ok(one.data.recent.some((x) => x.id === 'AAAAAAAAAA5'), "a channel's own page lists its channel-only videos too")
  noYouTubeStats(one.data)
  assert.equal((await M.runChannel(w.ctx, { channel: '@nobody', limit: 6 })).status, 404)
  const p = await M.runListChannels(w.ctx, { tier: 'P', limit: 12 })
  assert.deepEqual(p.data.channels.map((c) => c.handle), ['@runwayone', '@bigsubs'], 'band and vetting score, not subscribers')
  assert.equal(p.data.total, 2)
  assert.deepEqual((await M.runListChannels(w.ctx, { tier: 'P', band: 1, limit: 12 })).data.channels.map((c) => c.handle), ['@bigsubs'])
  assert.deepEqual((await M.runListChannels(w.ctx, { query: 'class', limit: 12 })).data.channels.map((c) => c.handle), ['@histclass'])
  noYouTubeStats(p.data)
})

test('whats_new: featured, tier, shelf, name, Shorts; within the window, newest first', async () => {
  const w = world()
  const n = (a) => M.runNew(w.ctx, { days: 7, kind: 'long', limit: 10, ...a })
  assert.deepEqual((await n({})).data.results.map((x) => x.id), ['AAAAAAAAAA1', 'AAAAAAAAAA3'])
  assert.deepEqual((await n({ tier: 'P' })).data.results.map((x) => x.id), ['AAAAAAAAAA1', 'AAAAAAAAAA6'])
  assert.deepEqual((await n({ shelf: 'runway', days: 30 })).data.results.map((x) => x.id), ['AAAAAAAAAA1'])
  assert.deepEqual((await n({ name: 'chanel', days: 7 })).data.results.map((x) => x.id), ['AAAAAAAAAA1'])
  const sh = await n({ kind: 'short' })
  assert.deepEqual(sh.data.results.map((x) => x.url), ['https://fashiontube.org/shorts/AAAAAAAAAA4'])
  const empty = await n({ tier: 'Z' })
  assert.match(empty.data.note, /Nothing new/)
  assert.equal((await n({ name: 'qzxv wplk' })).status, 404)
})

test('learning_path and library_guide: no model call; stages; thin topics said so; tier counts', async () => {
  const w = world()
  const p = await M.runPath(w.ctx, { topic: 'chanel jacket' })
  assert.ok(p.data.steps.length >= 1)
  assert.equal(p.data.steps[0].step, 1)
  assert.equal(p.data.steps[0].stage, 'history: where it comes from')
  assert.equal(p.data.thin, true)
  assert.deepEqual(p.wanted, { kind: 'path', term: 'chanel jacket' })
  linksOk(p.data)
  const g = await M.runGuide(w.ctx, { ipDay: 300, ipMinute: 30, globalDay: 50000 })
  assert.equal(g.data.tiers.length, 26)
  assert.deepEqual(g.data.tiers.find((t) => t.tier === 'P'), { tier: 'P', name: 'Runway', channels: 2, videos: 5 })
  assert.equal(g.data.limits.per_ip_per_minute, 30)
  // the counts: the meta row About reads; here it is empty, so the channels the tiers add up to and no video number
  assert.ok(g.data.about.includes(': videos from 4 trusted YouTube channels chosen'), g.data.about)
  assert.deepEqual(M.guideCounts({ videos: 1_245_981, channels: 3874 }, 4), { videos: '1.25 million videos', channels: '3,874 trusted YouTube channels' })
  assert.deepEqual(M.guideCounts({}, 0), { videos: 'videos', channels: 'trusted YouTube channels' })
})

// ---------------------------------------------------------------- routes (switch, CORS, Origin, body cap, mirror)

function app(vars = {}) {
  const w = world(vars)
  const a = new M.Hono()
  // the page's title, head and body (the layout is the site's, not tested here)
  a.route('/', M.accessRouter(async (c, props) => c.html(`<h1>${props.title}</h1>${(await props.head?.toString()) ?? ''}${(await props.children?.toString()) ?? ''}`)))
  a.notFound((c) => c.text('site 404', 404))
  const ex = { waitUntil: (p) => void p.catch(() => undefined), passThroughOnException() {} }
  const req = (path, init = {}, ip = '9.9.9.9') => a.request(path, { ...init, headers: { 'cf-connecting-ip': ip, ...(init.headers ?? {}) } }, w.env, ex)
  return { w, req }
}
const rpc = (body, headers = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) })

test('switch: AGENT_ACCESS unset or "0" = /mcp and /api/v1 answer a clean 404, /agents says it is paused; the admin route still works', async () => {
  M.resetLimitState()
  assert.equal(M.accessOn({}), false)
  assert.equal(M.accessOn({ AGENT_ACCESS: ' 1 ' }), true)
  for (const vars of [{}, { AGENT_ACCESS: '0' }]) {
    const { req } = app({ ...vars, ADMIN_TOKEN: 'tok' })
    const m = await req('/mcp', rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }))
    assert.equal(m.status, 404)
    assert.equal(m.headers.get('cache-control'), 'no-store')
    assert.match((await m.json()).message, /not enabled/)
    for (const path of ['/api/v1/search?q=chanel', '/api/v1/openapi.json', '/api/v1', '/api/v1/videos/AAAAAAAAAA1', '/api/v1/nothing']) {
      const r = await req(path)
      assert.equal(r.status, 404, path)
      assert.equal((await r.json()).error, 'not_found', path)
    }
    assert.equal((await req('/mcp', { method: 'OPTIONS', headers: { origin: 'https://x.example', 'access-control-request-method': 'POST' } })).status, 404, 'no preflight either')
    // a browser that opens /mcp still lands on the page, which says first that the access is paused
    const opened = await req('/mcp', { headers: { accept: 'text/html' } })
    assert.equal(opened.status, 302)
    assert.equal(opened.headers.get('location'), '/agents')
    const page = await req('/agents')
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /<p class="agents__paused" role="note"><strong>Paused:<\/strong> agent access is switched off while YouTube reviews it/)
    assert.match(html, /<meta name="robots" content="noindex"\/>/, 'not indexed while paused')
    const admin = await req('/admin/agent-usage', { method: 'POST', headers: { authorization: 'Bearer tok' } })
    assert.equal(admin.status, 200)
    assert.equal((await admin.json()).on, false)
  }
  // on: the page as before (no notice, indexable)
  const { req } = app({ AGENT_ACCESS: '1' })
  const on = await (await req('/agents')).text()
  assert.ok(!on.includes('<p class="agents__paused"'), 'no notice while on')
  assert.ok(!on.includes('noindex'))
})

test('llms.txt: as the file while the access is on; without the access, and saying it is paused, while it is off', async () => {
  const file = readFileSync(join(here, '..', '..', 'public', 'llms.txt'), 'utf8')
  const off = M.llmsWithoutAgents(file)
  assert.ok(off.includes(M.LLMS_PAUSED))
  for (const gone of ['/mcp', '/api/v1', '/agents', 'agent access', 'MCP server:', '## For AI agents', '## JSON API', 'search_videos', 'the tools']) assert.ok(!off.includes(gone), `${gone} left in: ${off}`)
  // the rest of the file is kept, line for line
  for (const kept of ['# FashionTube', '## Main pages', '## About', '- [Search](https://fashiontube.org/search?q=margiela+tabi)', '- [Privacy](https://fashiontube.org/privacy)']) assert.ok(off.includes(kept), kept)
  assert.ok(file.startsWith(off.split('\n')[0]))
  assert.doesNotMatch(off, /\n{3}/, 'one blank line between blocks')
  // through the route: the file from the assets, by the switch
  const ASSETS = { fetch: async (u) => (new URL(u).pathname === '/llms.txt' ? new Response(file) : new Response('nope', { status: 404 })) }
  for (const [vars, want] of [[{ AGENT_ACCESS: '1' }, file], [{ AGENT_ACCESS: '0' }, off], [{}, off]]) {
    const { req } = app({ ...vars, ASSETS })
    const r = await req('/llms.txt')
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type'), /^text\/plain; charset=utf-8/)
    assert.equal(await r.text(), want)
  }
  const { req } = app({ ASSETS: { fetch: async () => new Response('nope', { status: 404 }) } })
  assert.equal((await req('/llms.txt')).status, 404)
})

test('routes on: MCP over HTTP with CORS, preflight, Origin 403, body cap 413, the HTTP mirror, 429 after 30 a minute', async () => {
  M.resetLimitState()
  const { req } = app({ AGENT_ACCESS: '1', ADMIN_TOKEN: 'tok' })
  const init = await req('/mcp', rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }))
  assert.equal(init.status, 200)
  assert.equal(init.headers.get('access-control-allow-origin'), '*')
  assert.equal(init.headers.get('cache-control'), 'no-store')
  assert.match((await init.json()).result.instructions, /fashion video database/)
  const call = await req('/mcp', rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_videos', arguments: { query: 'chanel', limit: 1 } } }, { 'mcp-protocol-version': '2025-06-18' }))
  const cj = await call.json()
  assert.equal(cj.result.isError, false)
  assert.equal(cj.result.structuredContent.results[0].id, 'AAAAAAAAAA1')
  const badArgs = await (await req('/mcp', rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_videos', arguments: { limit: 3 } } }))).json()
  assert.equal(badArgs.result.isError, true)
  assert.match(badArgs.result.content[0].text, /"query" is required/)
  assert.equal((await req('/mcp/', rpc({ jsonrpc: '2.0', id: 4, method: 'ping' }))).status, 200, 'a trailing slash works too')
  assert.equal((await req('/mcp')).status, 405)
  const pre = await req('/mcp', { method: 'OPTIONS', headers: { origin: 'https://inspector.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type, mcp-protocol-version, mcp-method' } })
  assert.equal(pre.status, 204)
  assert.equal(pre.headers.get('access-control-allow-headers'), 'content-type, mcp-protocol-version, mcp-method')
  assert.equal((await req('/mcp', rpc({ jsonrpc: '2.0', id: 5, method: 'ping' }, { origin: 'http://evil.example' }))).status, 403)
  assert.equal((await req('/mcp', rpc({ jsonrpc: '2.0', id: 5, method: 'ping' }, { origin: 'null' }))).status, 403)
  assert.equal((await req('/mcp', rpc({ jsonrpc: '2.0', id: 5, method: 'ping' }, { origin: 'http://localhost:6274' }))).status, 200)
  assert.equal(M.originOk('https://claude.ai'), true)
  const big = await req('/mcp', rpc({ jsonrpc: '2.0', id: 6, method: 'ping', params: { pad: 'x'.repeat(M.MAX_BODY) } }))
  assert.equal(big.status, 413)
  const stream = new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('x'.repeat(M.MAX_BODY + 10))), c.close()) })
  assert.equal(await M.readCapped(new Request('http://x/', { method: 'POST', body: stream, duplex: 'half' }), M.MAX_BODY), null, 'a chunked body is capped too')

  const s = await req('/api/v1/search?q=chanel&limit=2')
  assert.equal(s.status, 200)
  assert.equal(s.headers.get('access-control-allow-origin'), '*')
  const sj = await s.json()
  assert.equal(sj.results.length, 2)
  noYouTubeStats(sj)
  linksOk(sj)
  assert.equal((await req('/api/v1/search')).status, 400)
  assert.equal((await req('/api/v1/videos/AAAAAAAAAA1')).status, 200)
  assert.equal((await req('/api/v1/videos/ZZZZZZZZZZZ')).status, 404)
  assert.equal((await req('/api/v1/videos/bad')).status, 400)
  assert.equal((await req('/api/v1/names/raf-simons')).status, 200)
  assert.equal((await req('/api/v1/channels/@runwayone')).status, 200)
  assert.equal((await req('/api/v1/channels?tier=P')).status, 200)
  assert.equal((await req('/api/v1/new?shelf=runway&days=30')).status, 200)
  assert.equal((await req('/api/v1/path?topic=chanel')).status, 200)
  assert.equal((await req('/api/v1/guide')).status, 200)
  assert.equal((await req('/api/v1/search?q=x', { method: 'POST' })).status, 405)
  // an unknown endpoint: a JSON 404 that is never kept, with CORS (it fell through to the site's 404 before)
  for (const path of ['/api/v1/nope', '/api/v1/videos', '/api/v1/search/extra']) {
    const nf = await req(path)
    assert.equal(nf.status, 404, path)
    assert.match(nf.headers.get('cache-control') ?? '', /no-store/, path)
    assert.equal(nf.headers.get('access-control-allow-origin'), '*', path)
    assert.equal((await nf.json()).error, 'not_found', path)
  }
  // the HTTP mirror's 400 for an impossible date
  const badDay = await req('/api/v1/search?q=chanel&since=2024-13-45')
  assert.equal(badDay.status, 400)
  assert.match((await badDay.json()).message, /a day that exists/)
  const oa = await (await req('/api/v1/openapi.json')).json()
  assert.equal(oa.openapi, '3.1.0')
  assert.deepEqual(Object.keys(oa.paths).sort(), ['/channels', '/channels/{channel}', '/guide', '/names/{name}', '/new', '/path', '/search', '/videos/{id}'])
  assert.equal((await req('/agents')).status, 200)

  // 30 tool calls a minute from one IP (the calls above count too), then 429 with Retry-After on both surfaces
  let last
  for (let i = 0; i < 31; i++) last = await req('/api/v1/guide', {}, '7.7.7.7')
  assert.equal(last.status, 429)
  assert.ok(Number(last.headers.get('retry-after')) >= 1)
  const lj = await last.json()
  assert.equal(lj.error, 'limit')
  assert.equal(lj.scope, 'ip_minute')
  const lm = await req('/mcp', rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'library_guide', arguments: {} } }), '7.7.7.7')
  assert.equal(lm.status, 429)
  assert.equal((await lm.json()).error.code, 429)
  assert.equal((await req('/mcp', rpc({ jsonrpc: '2.0', id: 10, method: 'tools/list' }), '7.7.7.7')).status, 200, 'only tool calls count')

  const admin = await req('/admin/agent-usage?days=1', { method: 'POST', headers: { authorization: 'Bearer tok' } })
  assert.equal((await admin.json()).on, true)
  assert.equal((await req('/admin/agent-usage', { method: 'POST', headers: { authorization: 'Bearer nope' } })).status, 401)
})

test('/agents: every code block and the address carry data-copy, and the page loads the script that adds their buttons', async () => {
  M.resetLimitState()
  const w = world({ AGENT_ACCESS: '1' })
  const a = new M.Hono()
  let props = null
  a.route('/', M.accessRouter(async (c, p) => ((props = p), c.html(await p.children.toString()))))
  const res = await a.request('/agents', { headers: { 'cf-connecting-ip': '9.9.9.9' } }, w.env, { waitUntil() {}, passThroughOnException() {} })
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.deepEqual(props.scripts, ['/agents.js'])
  // a <pre> is a block someone pastes somewhere: each one sits in a marked block (page.tsx Code), so a new one cannot
  // be added without its button
  const pres = html.match(/<pre[\s>]/g) ?? []
  assert.ok(pres.length >= 6, `code blocks: ${pres.length}`)
  // and the keyboard can reach each one (a long line scrolls sideways inside it)
  assert.equal((html.match(/<pre tabindex="0">/g) ?? []).length, pres.length, 'every <pre> is focusable')
  const marked = html.match(/<div class="codeblock" data-copy=""><pre[\s>]/g) ?? []
  assert.equal(marked.length, pres.length, 'every <pre> is inside <div class="codeblock" data-copy>')
  const address = new RegExp(`<p class="endpoint" data-copy=""><code>${M.MCP_URL.replace(/[.\/]/g, '\\$&')}</code>`)
  assert.match(html, address, 'the address line is marked too')
  assert.equal((html.match(/\sdata-copy[\s>=]/g) ?? []).length, pres.length + 1, 'nothing else is marked')
  // the script picks up exactly that mark
  const js = readFileSync(join(here, '..', '..', 'public', 'agents.js'), 'utf8')
  assert.match(js, /querySelectorAll\('\[data-copy\]'\)/)
})
