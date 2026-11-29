#!/usr/bin/env node
// Embedding model bench for FashionTube search: which Workers AI embedding model (and how many dimensions) should
// back the Vectorize index. Measurement only: it reads the local D1 copy READ-ONLY, calls the Cloudflare REST API
// (Workers AI), and writes only under --out. It never touches the site, Vectorize, git or production.
//
//   cd site && node scripts/embed-bench.mjs all --out /some/dir          everything below, in order
//   node scripts/embed-bench.mjs catalog   live list of embedding models the account can call (+ schema facts)
//   node scripts/embed-bench.mjs sample    3,000 listed long videos from the local D1 copy (stratified + query pools)
//   node scripts/embed-bench.mjs latency   single-query and batch-32 latency per model, plus a network baseline
//                                          (appends a run; run it again 30+ min later to see if slowness is steady)
//   node scripts/embed-bench.mjs quality   embed sample + queries (cached), top 8 per query, judge, write the report
//   node scripts/embed-bench.mjs report    rebuild report.md / results.json from the caches (no model calls)
//
// Flags
//   --out DIR          where everything goes (default $EMBED_BENCH_OUT or <tmp>/fashiontube-embed-bench)
//   --models a,b       registry keys below or any Workers AI id ("@cf/vendor/model"; adapter read from its schema)
//                      default qwen3-0.6b,bge-m3,gemma-300m,gemma-2
//   --dims native,256  Matryoshka cuts to test for every model (default: per-model list in REGISTRY)
//   --sample 3000      sample size;  --pool 8  keyword-matched videos added per query;  --seed fashiontube-1
//   --resample         rebuild the sample even if sample.json exists (default: reuse it, so runs stay comparable)
//   --db PATH          local D1 sqlite file (default: largest .sqlite under site/.wrangler/state/v3/d1)
//   --rounds 20 --gap 1.5 --batches 5     latency: single-query calls per model, seconds between calls, batch calls
//   --budget 0.50      USD of model calls allowed in ONE invocation (neurons reported by the API x $0.011 / 1k)
//   --judge-batch 20   pairs per judge call;  --judge-check 60  pairs re-judged to measure the judge's consistency
//   --judge-rpm 6      judge calls per minute, one at a time (capped at 10: the judge model allows 20/min per account
//                      and the live site's AI answers use the same model)
//   --base qwen3-0.6b@256   config the others are compared with;  --qpm 150000  queries per month (cost lines)
//   --vectors 1075000  videos to (re-)embed and store (862k long + 213k Shorts)
//
// Caches (under --out): cache/<model>.jsonl embeddings keyed by sha1(model id, query/doc, instruction or prefix,
// text); judge.jsonl judgments keyed by sha1(prompt version, query, video text), whichever judge made them (each line
// records it). Judge: --judge-model (default mistral-small-3.1-24b); the site's own answer models are refused. A re-run, or a new
// model added with --models, only pays for what is not cached. Account and token from the environment variables
// CF_ACCOUNT_ID and CF_AI_TOKEN (the token is never printed). Video text: buildEmbedText imported from
// src/ai/embed-text.ts (not a port), with the same
// columns as selectTodo in src/ai/embed.ts; the qwen3 request shape (profile q256) and the Gemma prompts are imported
// (scripts/vector-ab.mjs imports the queries, the judge and its cache from here: importing runs no command)
// from src/ai/embed-model.ts. (Production's g256 profile asks the server for 256 dims; here gemma-2 returns its native
// 768 and every cut is made locally, which gives the same vectors: cosine 0.99996 on 11-15.)
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildEmbedText } from '../src/ai/embed-text.ts'
import { EMBED_DIMS, GEMMA_DOC_PREFIX, GEMMA_QUERY_PREFIX } from '../src/ai/embed-model.ts'
import { estTokens } from '../src/ai/text.ts'

// ---------------------------------------------------------------------------------------------------- setup
process.removeAllListeners('warning')
process.on('warning', (w) => {
  if (w.name !== 'ExperimentalWarning') console.warn(String(w))
})

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SITE = path.resolve(HERE, '..')
const argv = process.argv.slice(2)
const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'help'
const flags = {}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (!a.startsWith('--')) continue
  const eq = a.indexOf('=')
  if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1)
  else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[a.slice(2)] = argv[++i]
  else flags[a.slice(2)] = true
}
const num = (v, d) => (v === undefined || v === true || !Number.isFinite(Number(v)) ? d : Number(v))
const OUT = path.resolve(String(flags.out || process.env.EMBED_BENCH_OUT || path.join(os.tmpdir(), 'fashiontube-embed-bench')))
const SAMPLE_N = num(flags.sample, 3000)
const POOL_N = num(flags.pool, 8)
const SEED = String(flags.seed || 'fashiontube-1')
const BUDGET = num(flags.budget, 0.5)
const JUDGE_BATCH = num(flags['judge-batch'], 20)
const JUDGE_RPM = Math.min(10, num(flags['judge-rpm'], 6)) // never more than half of the model's 20/min account limit
const JUDGE_CHECK = num(flags['judge-check'], 60)
const QPM = num(flags.qpm, 150_000)
const VECTORS = num(flags.vectors, 1_075_000)
const CURRENT_VECTORS = 862_173
const BASE_CFG = String(flags.base || `qwen3-0.6b@${EMBED_DIMS}`)
const SEARCH_TIMEOUT_MS = 2000 // SEARCH_VECTOR_TIMEOUT_MS in src/ai/search.ts: slower query embeddings make /search keyword-only
const CURRENT_FLOOR = 0.55 // DEFAULT_SEARCH_VECTOR_MIN_SCORE in src/ai/search.ts, set for qwen3 @256 on the full index

// The Cloudflare account that runs the Workers AI calls. Required, like CF_AI_TOKEN, by every command that calls the
// API (checked in authHeaders()), so `help`, `report` and the imports by vector-ab.mjs work without it.
const ACCOUNT = (process.env.CF_ACCOUNT_ID || '').trim()
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai`
const USD_PER_NEURON = 0.011 / 1000 // Workers AI: $0.011 per 1,000 neurons
// Judge: a chat model the live site does not use. The first 880 judgments (11-15) were made by LEGACY_JUDGE, which
// is also the site's answer model (20 requests/min per account, shared): it must not be used again.
const JUDGE_MODEL = String(flags['judge-model'] || '@cf/mistralai/mistral-small-3.1-24b-instruct')
const LEGACY_JUDGE = '@cf/deepseek-ai/deepseek-v4.1-flash-1017'
const SITE_MODELS_FIXED = ['@cf/deepseek-ai/deepseek-v4.1-flash-1017', '@cf/qwen/qwen3-30b-a3b-fp8']
const JUDGE_V = 'j1'
const TOPK = 8
// Production embedding rate (videos per minute, measured on the live embedding job) for re-embed time estimates.
const PROD_RATE = [1300, 1800]

fs.mkdirSync(path.join(OUT, 'cache'), { recursive: true })
const F = {
  sample: path.join(OUT, 'sample.json'),
  catalog: path.join(OUT, 'catalog.json'),
  latency: path.join(OUT, 'latency.jsonl'),
  spend: path.join(OUT, 'spend.jsonl'),
  judge: path.join(OUT, 'judge.jsonl'),
  results: path.join(OUT, 'results.json'),
  report: path.join(OUT, 'report.md'),
  notes: path.join(OUT, 'recommendation.md'),
  errors: path.join(OUT, 'errors.jsonl'),
}

const sha1 = (s) => createHash('sha1').update(s).digest('hex')
const hnum = (s) => parseInt(sha1(s).slice(0, 8), 16)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const die = (m) => {
  console.error('embed-bench:', m)
  process.exit(1)
}
const appendJsonl = (file, obj) => fs.appendFileSync(file, JSON.stringify(obj) + '\n')
function readJsonl(file) {
  if (!fs.existsSync(file)) return []
  const out = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      /* a line cut by an interrupted run: skip */
    }
  }
  return out
}
async function pool(items, n, fn) {
  const out = new Array(items.length)
  let i = 0
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
      while (i < items.length) {
        const k = i++
        out[k] = await fn(items[k], k)
      }
    }),
  )
  return out
}
function mulberry32(a) {
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pct = (arr, p) => {
  if (!arr.length) return null
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]
}
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null)
const r2 = (x) => (x == null || !Number.isFinite(x) ? '–' : x.toFixed(2))
const r3 = (x) => (x == null || !Number.isFinite(x) ? '–' : x.toFixed(3))
const ms0 = (x) => (x == null ? '–' : String(Math.round(x)))
const usd = (x) => (x == null || !Number.isFinite(x) ? '–' : x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`)
const pctStr = (x) => (x == null || !Number.isFinite(x) ? '–' : `${Math.round(x * 100)}%`)
const fmtET = (iso) =>
  new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) + ' ET'
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
const clean = (s) => (s ?? '').replace(LONE, '').trim() || '-'
const md = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
function table(head, rows) {
  return [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n')
}

// ---------------------------------------------------------------------------------------------------- spend
let spentUsd = 0
function spend(model, neurons) {
  if (!(neurons > 0)) return
  const u = neurons * USD_PER_NEURON
  spentUsd += u
  appendJsonl(F.spend, { ts: new Date().toISOString(), cmd, model, neurons, usd: u })
}
function checkBudget() {
  if (spentUsd > BUDGET) throw new Error(`budget reached: $${spentUsd.toFixed(4)} spent in this run (--budget ${BUDGET})`)
}

// ---------------------------------------------------------------------------------------------------- REST API
function authHeaders() {
  if (!ACCOUNT) die('CF_ACCOUNT_ID is not set (the id of the Cloudflare account that runs Workers AI; `npx wrangler whoami` shows it)')
  const t = process.env.CF_AI_TOKEN
  if (!t) die('CF_AI_TOKEN is not set (a Cloudflare API token with Workers AI read/run)')
  return { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }
}
/** One REST call. Never throws; never logs headers. */
async function api(pathname, body, { timeoutMs = 60_000, model = '' } = {}) {
  const t0 = performance.now()
  let res = null
  let text = ''
  let err = null
  try {
    res = await fetch(API + pathname, { method: body ? 'POST' : 'GET', headers: authHeaders(), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) })
    text = await res.text()
  } catch (e) {
    err = e
  }
  const ms = performance.now() - t0
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* not json */
  }
  const neurons = Number(res?.headers.get('cf-ai-neurons')) || Number(json?.result?.usage?.neurons) || 0
  if (model) spend(model, neurons)
  const ok = !!res?.ok && json?.success !== false && !err
  const error = ok ? null : err ? String(err.name === 'TimeoutError' ? `timeout ${timeoutMs} ms` : err.message || err) : `${res?.status} ${json?.errors?.[0]?.message || text.slice(0, 160)}`
  return { ok, status: res?.status ?? 0, ms, json, result: json?.result, neurons, error }
}

/** Vectors (+ billed tokens) out of any of the envelopes Workers AI embedding models answer with. */
function parseVectors(result, n) {
  let rows = Array.isArray(result?.data) ? result.data : Array.isArray(result?.response) ? result.response : null
  if (rows && rows.length && rows[0] && !Array.isArray(rows[0]) && typeof rows[0] === 'object' && 'embedding' in rows[0])
    rows = [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((r) => r.embedding)
  if (!rows || rows.length !== n || !rows.every((r) => Array.isArray(r) && r.length > 0)) throw new Error(`expected ${n} vectors, got ${Array.isArray(rows) ? rows.length : 'none'}`)
  const u = result?.usage?.prompt_tokens
  const m = result?.meta?.cost_metric_name_1 === 'input_tokens' ? result.meta.cost_metric_value_1 : undefined
  const tokens = u != null && Number.isFinite(Number(u)) ? Number(u) : m != null && Number.isFinite(Number(m)) ? Number(m) : null
  return { vectors: rows, tokens }
}

// ---------------------------------------------------------------------------------------------------- models
// the task line the q256 profile sent with qwen3 queries (the profile left src/ai/embed-model.ts on 11-26)
const QUERY_INSTRUCTION = 'Given a fashion video search query, retrieve videos whose title and description match it'
const GEMMA_Q = GEMMA_QUERY_PREFIX // 'task: search result | query: '
const GEMMA_D = GEMMA_DOC_PREFIX // 'title: none | text: '
/**
 * Known models. body(kind, texts) is the request; tag(kind) goes into the cache key (instruction / prefix), so a
 * changed instruction or prefix is a cache miss. Facts from the live catalog + schema (11-15) and the model pages.
 */
const REGISTRY = {
  'qwen3-0.6b': {
    id: '@cf/qwen/qwen3-embedding-0.6b',
    native: 1024,
    dims: [1024, 512, 256],
    mrl: 'yes, trained (Qwen3-Embedding: custom output size 32–1024); no dimensions parameter, we cut',
    langs: '100+ (Qwen3 model card)',
    input: '{documents} or {queries, instruction}; schema maxItems 32; 8,192-token context',
    price: 0.0118,
    current: true,
    // as the q256 profile sent them: documents plain, queries with the instruction (Workers AI adds Qwen3's prefix)
    body: (kind, t) => (kind === 'query' ? { queries: t.map(clean), instruction: QUERY_INSTRUCTION } : { documents: t.map(clean) }),
    tag: (kind) => (kind === 'query' ? `instruction:${QUERY_INSTRUCTION}` : 'document'),
  },
  'bge-m3': {
    id: '@cf/baai/bge-m3',
    native: 1024,
    dims: [1024],
    mrl: 'no (fixed 1024-dim dense vector; not trained for truncation)',
    langs: '100+ (BGE-M3 paper)',
    input: '{text: string[]}; schema maxItems 100; 60,000-token context (catalog); no query instruction',
    price: 0.0118,
    body: (kind, t) => ({ text: t.map(clean) }),
    tag: () => 'plain',
  },
  'gemma-300m': {
    id: '@cf/google/embeddinggemma-300m',
    native: 768,
    dims: [768, 256],
    mrl: 'yes, trained (768/512/256/128, model card); no dimensions parameter, we cut',
    langs: '100+ (model page)',
    input: '{text: string[]}; schema maxItems 100; prompt prefixes added by us (task: search result | query: … / title: none | text: …)',
    price: null,
    deprecated: '2026-11-20',
    body: (kind, t) => ({ text: t.map((x) => (kind === 'query' ? GEMMA_Q : GEMMA_D) + clean(x)) }),
    tag: (kind) => (kind === 'query' ? GEMMA_Q : GEMMA_D),
  },
  'gemma-2': {
    id: '@cf/google/embeddinggemma-2',
    native: 768,
    dims: [768, 512, 256],
    mrl: 'yes, trained; dimensions param 128/256/512/768 (checked 11-15: server 256 = our cut of 768, cosine 1.0000)',
    langs: '100+ (Google); multimodal (text, image, video, audio)',
    input: '{input: string[], dimensions?}; OpenAI-style output; no maxItems in schema (200 per call worked); prompt prefixes added by us',
    price: 0.0017,
    body: (kind, t) => ({ input: t.map((x) => (kind === 'query' ? GEMMA_Q : GEMMA_D) + clean(x)) }),
    tag: (kind) => (kind === 'query' ? GEMMA_Q : GEMMA_D),
  },
}
const DEFAULT_MODELS = ['qwen3-0.6b', 'bge-m3', 'gemma-300m', 'gemma-2']

/** Adapter for a model that is not in REGISTRY, read from its live schema (input field; no prefixes). */
async function genericModel(id) {
  const r = await api(`/models/schema?model=${encodeURIComponent(id)}`)
  if (!r.ok) throw new Error(`schema for ${id}: ${r.error}`)
  const props = schemaInputProps(r.result?.input)
  const probe = await api(`/run/${id}`, props.has('input') ? { input: ['probe'] } : props.has('documents') ? { documents: ['probe'] } : { text: ['probe'] }, { model: id })
  if (!probe.ok) throw new Error(`probe ${id}: ${probe.error}`)
  const native = parseVectors(probe.result, 1).vectors[0].length
  const qwenStyle = props.has('queries') && props.has('documents')
  return {
    id,
    native,
    dims: [native],
    mrl: 'unknown (not in the registry: native size only unless --dims says otherwise)',
    langs: 'see model page',
    input: `fields: ${[...props].join(', ')}`,
    price: null,
    body: (kind, t) =>
      qwenStyle ? (kind === 'query' ? { queries: t.map(clean), instruction: QUERY_INSTRUCTION } : { documents: t.map(clean) }) : props.has('input') ? { input: t.map(clean) } : { text: t.map(clean) },
    tag: (kind) => (qwenStyle && kind === 'query' ? `instruction:${QUERY_INSTRUCTION}` : kind),
  }
}

async function resolveModels() {
  const list = String(flags.models || DEFAULT_MODELS.join(',')).split(',').map((s) => s.trim()).filter(Boolean)
  const out = []
  for (const k of list) {
    let m = REGISTRY[k] ? { key: k, ...REGISTRY[k] } : null
    if (!m) {
      const known = Object.entries(REGISTRY).find(([, v]) => v.id === k)
      m = known ? { key: known[0], ...known[1] } : { key: k.replace(/^@cf\//, '').replace(/[^\w.-]+/g, '-'), ...(await genericModel(k)) }
    }
    if (flags.dims) {
      m.dims = [...new Set(String(flags.dims).split(',').map((d) => (d.trim() === 'native' ? m.native : Number(d))).filter((d) => d > 0 && d <= m.native))]
    }
    out.push(m)
  }
  return out
}

// ---------------------------------------------------------------------------------------------------- queries
const CJK = /([぀-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ])/g
/** FTS5 phrase for CJK text, split per character like the exporter (src/lib/db.ts ftsQuery). */
const cj = (s) => `"${s.replace(CJK, ' $1 ').trim().replace(/\s+/g, ' ')}"`
const Q = (id, lang, type, q, pool, cross = false) => ({ id, lang, type, q, pool, cross })
const OFFICE_HEAT = '("summer" OR "hot weather" OR "heat") AND ("office" OR "work outfit" OR "work outfits" OR "workwear")'
const BAGS_BY_HAND = '("bag" OR "bags" OR "handbag"*) AND ("handmade" OR "hand made" OR "craftsmanship" OR "artisan"* OR "atelier" OR "how it s made")'
/**
 * 36 test queries: 18 English, 8 Traditional Chinese, 5 Japanese, 3 French, 2 Korean; 18 named, 18 conceptual.
 * pool = FTS5 expression on the local copy; up to --pool of its matches join the sample so every query has some
 * candidates in a 3,000-video corpus (named queries would otherwise often have none). Same corpus for every model.
 * cross = the query's language differs from most of the videos that answer it.
 */
const QUERIES = [
  Q('en-margiela-tabi', 'en', 'named', 'Maison Margiela Tabi boots', '"margiela" AND "tabi"'),
  Q('en-rick-owens', 'en', 'named', 'Rick Owens', '"rick owens"'),
  Q('en-chanel-couture-24', 'en', 'named', 'Chanel haute couture spring summer 2024', '"chanel" AND "couture" AND ("2024" OR "ss24")'),
  Q('en-dior-fw19', 'en', 'named', 'Dior fall winter 2019 runway show', '"dior" AND ("fw19" OR "aw19" OR "fall winter 2019" OR "fall 2019" OR "autumn winter 2019" OR "fw 2019")'),
  Q('en-mcqueen-savage', 'en', 'named', 'Alexander McQueen Savage Beauty exhibition', '"mcqueen" AND ("savage beauty" OR "exhibition" OR "museum")'),
  Q('en-yohji-interview', 'en', 'named', 'Yohji Yamamoto interview', '"yohji"'),
  Q('en-smocking', 'en', 'named', 'smocking technique', '"smocking"'),
  Q('en-french-seam', 'en', 'named', 'how to sew a French seam', '"french seam" OR "french seams"'),
  Q('en-pillow-talk', 'en', 'named', 'Charlotte Tilbury Pillow Talk lipstick', '"pillow talk" OR "tilbury"'),
  Q('en-unfinished', 'en', 'concept', 'clothes that look unfinished on purpose', '"deconstruct"* OR "raw edge" OR "raw hem" OR "unfinished"'),
  Q('en-office-heat', 'en', 'concept', 'what to wear to the office when it is hot', OFFICE_HEAT),
  Q('en-bags-by-hand', 'en', 'concept', 'how luxury bags are made by hand', BAGS_BY_HAND),
  Q('en-1920s', 'en', 'concept', "why did women's clothes change so much in the 1920s", '"1920s" OR "flapper"'),
  Q('en-street-fw', 'en', 'concept', 'what people wear on the street during fashion week', '"street style"'),
  Q('en-oily-skin', 'en', 'concept', 'makeup that lasts all day on oily skin', '"oily skin" OR "long lasting" OR "long wear"'),
  Q('en-small-wardrobe', 'en', 'concept', 'a small wardrobe where everything goes together, on a budget', '"capsule wardrobe" OR "minimalist wardrobe" OR "capsule"'),
  Q('en-cheap-clothes-planet', 'en', 'concept', 'how bad are cheap clothes for the environment', '"fast fashion" OR "sustainab"*'),
  Q('en-suit-fit', 'en', 'concept', "how a man's suit should fit", '"suit" AND ("fit" OR "fitting" OR "tailor"*)'),
  Q('zh-chanel-couture', 'zh', 'named', '香奈兒高級訂製服', '"chanel" AND "couture"', true),
  Q('zh-kawakubo', 'zh', 'named', '川久保玲', `"kawakubo" OR "comme des garcons" OR ${cj('川久保玲')}`, true),
  Q('zh-qipao', 'zh', 'named', '旗袍', `"qipao" OR "cheongsam" OR ${cj('旗袍')}`),
  Q('zh-yohji', 'zh', 'named', '山本耀司 訪談', `"yohji" OR ${cj('山本耀司')}`, true),
  Q('zh-office-heat', 'zh', 'concept', '夏天上班怎麼穿才不會熱', `(${OFFICE_HEAT}) OR (${cj('夏')} AND ${cj('上班')})`, true),
  Q('zh-bags-by-hand', 'zh', 'concept', '精品包包是怎麼手工做出來的', `(${BAGS_BY_HAND}) OR (${cj('包')} AND ${cj('手工')})`, true),
  Q('zh-lipstick-skin', 'zh', 'concept', '適合黃皮膚的口紅顏色', `("lipstick" AND ("olive" OR "warm" OR "skin tone" OR "undertone")) OR ${cj('口紅')} OR ${cj('口红')}`),
  Q('zh-japan-vintage', 'zh', 'concept', '日本的古著文化', `("vintage" AND "japan"*) OR ${cj('古着')} OR ${cj('古著')}`, true),
  Q('ja-cdg', 'ja', 'named', 'コム デ ギャルソン', `"comme des garcons" OR ${cj('ギャルソン')}`),
  Q('ja-kitsuke', 'ja', 'named', '着物の着付け', `"kitsuke" OR ${cj('着付け')} OR ("kimono" AND "how to")`),
  Q('ja-paris-ss24', 'ja', 'named', 'パリコレ 2024 春夏', `${cj('パリコレ')} OR ("paris" AND ("ss24" OR "spring summer 2024" OR "spring 2024"))`),
  Q('ja-kireime', 'ja', 'concept', '大人の上品なきれいめコーデ', `${cj('きれいめ')} OR ${cj('上品')}`),
  Q('ja-rainy-day', 'ja', 'concept', '雨の日でもおしゃれに見える服装', `${cj('雨の日')} OR ("rainy day" AND "outfit"*)`),
  Q('fr-jacquemus', 'fr', 'named', 'défilé Jacquemus', '"jacquemus"'),
  Q('fr-chic-budget', 'fr', 'concept', "comment s'habiller avec élégance sans se ruiner", '("chic" OR "elegant"* OR "elegance") AND ("budget" OR "pas cher" OR "petit prix" OR "cheap")'),
  Q('fr-couture-history', 'fr', 'concept', "l'histoire de la haute couture", '"couture" AND ("histoire" OR "history")', true),
  Q('ko-jennie-chanel', 'ko', 'named', '제니 샤넬', '("jennie" AND "chanel") OR "제니"', true),
  Q('ko-summer-daily', 'ko', 'concept', '여름 데일리룩 코디', '"데일리룩" OR "여름코디" OR ("summer" AND "outfit"*)'),
]
/** Queries about nothing in the library: their hits show how high an unrelated cosine gets. */
const OFF_TOPIC = ['bitcoin price prediction', 'kubernetes tutorial for beginners', 'iphone 17 pro camera review', 'how to fix a leaking kitchen faucet', '比特幣價格走勢', 'qzxv wplk mrtg']

// ---------------------------------------------------------------------------------------------------- catalog
function schemaInputProps(input) {
  const props = new Set()
  const walk = (s, depth) => {
    if (!s || typeof s !== 'object' || depth > 3) return
    if (s.properties && depth <= 2) for (const k of Object.keys(s.properties)) props.add(k)
    for (const key of ['oneOf', 'anyOf', 'allOf']) if (Array.isArray(s[key])) for (const x of s[key]) walk(x, depth + 1)
  }
  walk(input, 0)
  props.delete('requests')
  return props
}
function schemaMaxItems(input) {
  const s = JSON.stringify(input ?? {})
  const vals = [...s.matchAll(/"maxItems":(\d+)/g)].map((m) => Number(m[1]))
  return vals.length ? Math.max(...vals) : null
}
function schemaDims(input) {
  const s = JSON.stringify(input ?? {})
  const m = /"dimensions":\{[^}]*"enum":\[([\d,]+)\]/.exec(s)
  return m ? m[1].split(',').map(Number) : null
}

async function cmdCatalog() {
  const found = new Map()
  for (const q of ['task=Text%20Embeddings', 'task=Multimodal%20Embeddings', 'search=embed']) {
    const r = await api(`/models/search?per_page=100&${q}`)
    if (!r.ok) die(`model search: ${r.error}`)
    for (const m of r.result ?? []) if (/embed/i.test(m.task?.name ?? '') || /embed/i.test(m.name)) found.set(m.name, m)
  }
  const rows = []
  for (const m of found.values()) {
    const prop = (id) => m.properties?.find((p) => p.property_id === id)?.value
    const sch = await api(`/models/schema?model=${encodeURIComponent(m.name)}`)
    const input = sch.result?.input
    const reg = Object.entries(REGISTRY).find(([, v]) => v.id === m.name)
    const priceProp = prop('price')
    const price = Array.isArray(priceProp) ? priceProp.find((p) => /input/.test(p.unit))?.price ?? null : null
    rows.push({
      name: m.name,
      task: m.task?.name,
      created: m.created_at,
      description: (m.description ?? '').replace(/\s+/g, ' ').slice(0, 220),
      price_per_m_input: price ?? reg?.[1].price ?? null,
      context_window: prop('context_window') ?? prop('max_input_tokens') ?? null,
      output_dimensions: prop('output_dimensions') ?? reg?.[1].native ?? null,
      deprecation: prop('planned_deprecation_date') ?? null,
      beta: prop('beta') === 'true',
      input_fields: [...schemaInputProps(input)],
      schema_max_items: schemaMaxItems(input),
      dimensions_param: schemaDims(input),
      registry_key: reg?.[0] ?? null,
      mrl: reg?.[1].mrl ?? null,
      langs: reg?.[1].langs ?? (/japanese/i.test(m.description) ? 'Japanese' : /-en-/.test(m.name) ? 'English only' : null),
    })
  }
  rows.sort((a, b) => a.name.localeCompare(b.name))
  const cat = { fetched_at: new Date().toISOString(), account: ACCOUNT, models: rows }
  fs.writeFileSync(F.catalog, JSON.stringify(cat, null, 2))
  console.log(`catalog: ${rows.length} embedding models -> ${F.catalog}`)
  for (const r of rows) console.log(`  ${r.name.padEnd(36)} ${String(r.price_per_m_input ?? '?').padEnd(7)} dims ${r.output_dimensions ?? '?'}  ${r.deprecation ? 'deprecates ' + r.deprecation : ''}${r.beta ? ' beta' : ''}`)
  return cat
}

// ---------------------------------------------------------------------------------------------------- sample
const KIND = {
  runway: 'runway', backstage: 'runway', interview: 'interview', podcast: 'interview', tutorial: 'tutorial', grwm: 'tutorial',
  history: 'history', lecture: 'history', documentary: 'history', street_style: 'street', red_carpet: 'street', event: 'street',
  review: 'review', haul: 'review', tryon: 'review', campaign: 'campaign', lookbook: 'campaign', fashion_film: 'campaign', vlog: 'vlog', news: 'news',
}
const kindOf = (contentType, tier) => (tier === 'I' || tier === 'Y' ? 'beauty' : KIND[contentType] ?? 'other')
/** Language mix of the random part (the library is 58% English; other languages are lifted so each has enough). */
const LANG_SHARE = { en: 0.45, ja: 0.1, ko: 0.07, zh: 0.08, es: 0.05, fr: 0.05, it: 0.03, pt: 0.03, de: 0.03, ru: 0.02, multi: 0.04, other: 0.05 }
const langOf = (l) => {
  const x = String(l ?? '').toLowerCase().split(/[-_]/)[0]
  return x in LANG_SHARE ? x : 'other'
}

function findDb() {
  if (flags.db) return path.resolve(String(flags.db))
  const dir = path.join(SITE, '.wrangler/state/v3/d1/miniflare-D1DatabaseObject')
  if (!fs.existsSync(dir)) die(`no local D1 copy under ${dir} (pass --db)`)
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite')
    .map((f) => ({ f: path.join(dir, f), size: fs.statSync(path.join(dir, f)).size }))
    .sort((a, b) => b.size - a.size)
  if (!files.length) die(`no .sqlite file in ${dir}`)
  return files[0].f
}

async function buildSample() {
  const { DatabaseSync } = await import('node:sqlite')
  const dbPath = findDb()
  const db = new DatabaseSync(dbPath, { readOnly: true })
  console.log(`sample: reading ${dbPath} (read-only)`)
  const poolOf = new Map()
  const poolStats = {}
  const poolStmt = db.prepare(
    `SELECT v.video_id FROM video_fts f JOIN videos v ON v.video_id = f.video_id
     WHERE video_fts MATCH ? AND v.is_short = 0 AND v.channel_only = 0 LIMIT 20000`,
  )
  for (const q of QUERIES) {
    let ids = []
    try {
      ids = poolStmt.all(q.pool).map((r) => r.video_id)
    } catch (e) {
      console.warn(`  pool ${q.id}: ${e.message}`)
    }
    const picked = ids.sort((a, b) => hnum(`${SEED}|pool|${q.id}|${a}`) - hnum(`${SEED}|pool|${q.id}|${b}`)).slice(0, POOL_N)
    poolStats[q.id] = { matches: ids.length, picked: picked.length }
    for (const id of picked) poolOf.set(id, [...(poolOf.get(id) ?? []), q.id])
  }
  // every listed long video, bucketed by kind x language
  const cells = new Map()
  const kindCount = {}
  let total = 0
  for (const r of db
    .prepare(`SELECT v.video_id, v.content_type, v.tier, c.language FROM videos v JOIN channels c ON c.channel_id = v.channel_id WHERE v.is_short = 0 AND v.channel_only = 0`)
    .iterate()) {
    const k = kindOf(r.content_type, r.tier)
    const l = langOf(r.language)
    const key = `${k}|${l}`
    if (!cells.has(key)) cells.set(key, [])
    cells.get(key).push(r.video_id)
    kindCount[k] = (kindCount[k] ?? 0) + 1
    total++
  }
  const R = Math.max(0, SAMPLE_N - poolOf.size)
  const sq = Object.fromEntries(Object.entries(kindCount).map(([k, n]) => [k, Math.sqrt(n)]))
  const sqSum = Object.values(sq).reduce((a, b) => a + b, 0)
  const order = (id) => hnum(`${SEED}|${id}`)
  const chosen = new Set()
  for (const [key, ids] of cells) {
    const [k, l] = key.split('|')
    const quota = Math.round(R * (sq[k] / sqSum) * LANG_SHARE[l])
    ids.sort((a, b) => order(a) - order(b))
    let n = 0
    for (const id of ids) {
      if (n >= quota) break
      if (poolOf.has(id)) continue
      chosen.add(id)
      n++
    }
  }
  if (chosen.size !== R) {
    // rounding and small cells: fill from (or trim to) the overall random order
    const all = [...cells.values()].flat().sort((a, b) => order(a) - order(b))
    if (chosen.size < R) for (const id of all) {
      if (chosen.size >= R) break
      if (!poolOf.has(id)) chosen.add(id)
    }
    else {
      const keep = [...chosen].sort((a, b) => order(a) - order(b)).slice(0, R)
      chosen.clear()
      for (const id of keep) chosen.add(id)
    }
  }
  const ids = [...new Set([...poolOf.keys(), ...chosen])]
  // the same columns as selectTodo (src/ai/embed.ts), so buildEmbedText sees what production sees
  const one = db.prepare(
    `SELECT v.video_id, v.title, substr(v.description, 1, 1500) AS description, v.published_at, v.tier,
       v.summary_en, v.summary_zh, v.facts, v.channel_id, c.name AS channel_name, c.language AS channel_language, v.content_type
     FROM videos v JOIN channels c ON c.channel_id = v.channel_id WHERE v.video_id = ?`,
  )
  const rows = []
  for (const id of ids) {
    const r = one.get(id)
    if (!r) continue
    rows.push({
      video_id: r.video_id,
      title: r.title ?? '',
      channel_name: r.channel_name ?? '',
      lang: langOf(r.channel_language),
      kind: kindOf(r.content_type, r.tier),
      content_type: r.content_type,
      tier: r.tier,
      published_at: r.published_at,
      pool: poolOf.get(id) ?? [],
      text: buildEmbedText(r),
    })
  }
  db.close()
  const sample = { created: new Date().toISOString(), db: path.basename(dbPath), seed: SEED, n: SAMPLE_N, pool_n: POOL_N, listed_long_videos: total, pool_stats: poolStats, rows }
  fs.writeFileSync(F.sample, JSON.stringify(sample))
  console.log(`sample: ${rows.length} videos (${poolOf.size} from query pools, ${chosen.size} stratified) of ${total} listed long videos -> ${F.sample}`)
  const thin = Object.entries(poolStats).filter(([, s]) => s.picked < Math.min(POOL_N, 3))
  if (thin.length) console.log(`  thin pools: ${thin.map(([k, s]) => `${k}=${s.matches}`).join(', ')}`)
  return sample
}

async function loadSample({ build = true } = {}) {
  if (!flags.resample && fs.existsSync(F.sample)) {
    const s = JSON.parse(fs.readFileSync(F.sample, 'utf8'))
    if (s.n === SAMPLE_N && s.seed === SEED && s.pool_n === POOL_N) return s
    if (!build) return s
  }
  if (!build) return null
  return buildSample()
}

// ---------------------------------------------------------------------------------------------------- embeddings
const f32ToB64 = (v) => {
  const f = Float32Array.from(v)
  return Buffer.from(f.buffer).toString('base64')
}
const b64ToF32 = (s) => {
  const b = Buffer.from(s, 'base64')
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
}
function truncNorm(v, d) {
  const o = new Float32Array(d)
  let s = 0
  for (let i = 0; i < d; i++) {
    o[i] = v[i]
    s += v[i] * v[i]
  }
  const n = Math.sqrt(s) || 1
  for (let i = 0; i < d; i++) o[i] /= n
  return o
}

class EmbedCache {
  constructor(model) {
    this.model = model
    this.file = path.join(OUT, 'cache', `${model.id.replace(/^@cf\//, '').replace(/[^\w.-]+/g, '_')}.jsonl`)
    this.map = new Map()
    for (const r of readJsonl(this.file)) if (r.k && r.v) this.map.set(r.k, { v: b64ToF32(r.v), t: r.t ?? null, n: r.n ?? 0 })
  }
  key(kind, text) {
    return sha1(JSON.stringify([this.model.id, kind, this.model.tag(kind), text]))
  }
  get(kind, text) {
    return this.map.get(this.key(kind, text))
  }
  put(kind, text, v, t, n) {
    const k = this.key(kind, text)
    const e = { v: Float32Array.from(v), t, n }
    this.map.set(k, e)
    appendJsonl(this.file, { k, v: f32ToB64(v), t, n })
  }
}

/** One embedding call for texts; returns vectors or throws. */
async function embedCall(model, kind, texts, timeoutMs = 90_000) {
  checkBudget()
  const r = await api(`/run/${model.id}`, model.body(kind, texts), { timeoutMs, model: model.id })
  if (!r.ok) throw new Error(r.error)
  const p = parseVectors(r.result, texts.length)
  return { ...p, neurons: r.neurons, ms: r.ms }
}

/** Embeds what is not cached (batches of 32, retries, then one by one). Returns the texts that failed. */
async function ensureEmbeddings(model, cache, kind, texts, { fetch = true, concurrency = 3 } = {}) {
  const missing = [...new Set(texts.filter((t) => !cache.get(kind, t)))]
  if (!missing.length || !fetch) return missing
  console.log(`  ${model.key}: embedding ${missing.length} ${kind === 'query' ? 'queries' : 'documents'}`)
  const failed = []
  const batches = []
  for (let i = 0; i < missing.length; i += 32) batches.push(missing.slice(i, i + 32))
  let done = 0
  await pool(batches, concurrency, async (batch) => {
    let lastErr = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await embedCall(model, kind, batch)
        const t = r.tokens != null ? r.tokens / batch.length : null
        batch.forEach((txt, i) => cache.put(kind, txt, r.vectors[i], t, r.neurons / batch.length))
        done += batch.length
        if (batches.length > 4 && done % 320 < batch.length) console.log(`    ${done}/${missing.length}`)
        return
      } catch (e) {
        lastErr = e
        if (/budget reached/.test(e.message)) throw e
        appendJsonl(F.errors, { ts: new Date().toISOString(), model: model.key, kind, n: batch.length, attempt, est_tokens: batch.reduce((a, t) => a + estTokens(t), 0), max_chars: Math.max(...batch.map((t) => t.length)), error: String(e.message).slice(0, 200) })
        await sleep(2000 * (attempt + 1) ** 2)
      }
    }
    // the batch keeps failing: one by one, so a single bad text does not sink the rest (as in embed.ts)
    for (const txt of batch) {
      let ok = false
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        try {
          const r = await embedCall(model, kind, [txt])
          cache.put(kind, txt, r.vectors[0], r.tokens, r.neurons)
          ok = true
        } catch (e) {
          if (/budget reached/.test(e.message)) throw e
          await sleep(1500)
        }
      }
      if (!ok) failed.push(txt)
    }
    if (failed.length) console.warn(`    ${model.key}: ${failed.length} texts failed (${String(lastErr?.message).slice(0, 120)})`)
  })
  return failed
}

// ---------------------------------------------------------------------------------------------------- latency
async function cmdLatency() {
  const models = await resolveModels()
  const rounds = num(flags.rounds, 20)
  const gap = num(flags.gap, 1.5) * 1000
  const batches = num(flags.batches, 5)
  const run = new Date().toISOString()
  const rnd = mulberry32(hnum(run))
  const sample = await loadSample({ build: false })
  const docs = sample?.rows?.map((r) => r.text) ?? QUERIES.map((q) => q.q)
  console.log(`latency run ${run} (${fmtET(run)}): ${rounds} rounds x [edge, api, ${models.map((m) => m.key).join(', ')}], then ${batches} batch-32 calls per model`)
  // warm up DNS / TLS / connection pool once, not recorded (a Worker's connection to AI is warm too)
  await fetch('https://api.cloudflare.com/client/v4/').catch(() => {})
  await api('/models/search?per_page=1&search=bge-m3')
  const recs = []
  const rec = (r) => {
    const x = { run, ts: new Date().toISOString(), ...r }
    recs.push(x)
    appendJsonl(F.latency, x)
  }
  const shuffle = (a) => {
    const b = [...a]
    for (let i = b.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1))
      ;[b[i], b[j]] = [b[j], b[i]]
    }
    return b
  }
  for (let i = 0; i < rounds; i++) {
    for (const t of shuffle(['edge', 'api', ...models.map((m) => m.key)])) {
      if (t === 'edge') {
        // unauthenticated GET on the API host: network + this machine's proxy only
        const t0 = performance.now()
        let status = 0
        let error = null
        try {
          const r = await fetch('https://api.cloudflare.com/client/v4/', { signal: AbortSignal.timeout(30_000) })
          status = r.status
          await r.text()
        } catch (e) {
          error = String(e.message || e)
        }
        rec({ target: 'edge', kind: 'baseline', ms: performance.now() - t0, ok: !error, status, error })
      } else if (t === 'api') {
        // authenticated, trivial API call (catalog lookup): network + proxy + API gateway
        const r = await api('/models/search?per_page=1&search=bge-m3', null, { timeoutMs: 30_000 })
        rec({ target: 'api', kind: 'baseline', ms: r.ms, ok: r.ok, status: r.status, error: r.error })
      } else {
        const m = models.find((x) => x.key === t)
        const q = `${QUERIES[Math.floor(rnd() * QUERIES.length)].q} ${Math.floor(rnd() * 900 + 100)}` // unique text: no cache can answer
        checkBudget()
        const r = await api(`/run/${m.id}`, m.body('query', [q]), { timeoutMs: 30_000, model: m.id })
        let ok = r.ok
        let error = r.error
        if (ok) {
          try {
            parseVectors(r.result, 1)
          } catch (e) {
            ok = false
            error = e.message
          }
        }
        rec({ target: m.key, kind: 'query', ms: r.ms, ok, status: r.status, error, neurons: r.neurons })
      }
      await sleep(gap)
    }
    process.stdout.write(`  round ${i + 1}/${rounds}\r`)
  }
  for (let b = 0; b < batches; b++) {
    for (const m of shuffle(models)) {
      const start = Math.floor(rnd() * Math.max(1, docs.length - 32))
      const texts = docs.slice(start, start + 32)
      checkBudget()
      const r = await api(`/run/${m.id}`, m.body('document', texts), { timeoutMs: 60_000, model: m.id })
      let ok = r.ok
      let error = r.error
      if (ok) {
        try {
          parseVectors(r.result, texts.length)
        } catch (e) {
          ok = false
          error = e.message
        }
      }
      rec({ target: m.key, kind: 'batch', n: texts.length, ms: r.ms, ok, status: r.status, error, neurons: r.neurons })
      await sleep(gap)
    }
  }
  console.log('')
  const s = summarizeLatency(recs)[run]
  for (const [k, v] of Object.entries(s)) console.log(`  ${k.padEnd(18)} n=${v.n} err=${v.errors} p50=${ms0(v.p50)} p90=${ms0(v.p90)} max=${ms0(v.max)} ms`)
  console.log(`  spent this run: ${usd(spentUsd)}`)
}

function summarizeLatency(recs) {
  const out = {}
  for (const r of recs) {
    const key = `${r.target}:${r.kind}`
    out[r.run] ??= {}
    out[r.run][key] ??= { all: [], ok: [], errors: 0, errs: [] }
    const c = out[r.run][key]
    c.all.push(r.ms)
    if (r.ok) c.ok.push(r.ms)
    else {
      c.errors++
      if (c.errs.length < 3) c.errs.push(String(r.error).slice(0, 80))
    }
  }
  for (const run of Object.values(out))
    for (const [k, c] of Object.entries(run)) run[k] = { n: c.all.length, errors: c.errors, errs: c.errs, p50: pct(c.ok, 0.5), p90: pct(c.ok, 0.9), max: c.ok.length ? Math.max(...c.ok) : null, min: c.ok.length ? Math.min(...c.ok) : null }
  return out
}

// ---------------------------------------------------------------------------------------------------- judge
const JUDGE_SYS = `You rate search results for FashionTube, a site that lists fashion and beauty videos from YouTube.
For each numbered video, rate how well it matches the search query:
2 = exactly what was asked: someone who typed this query would be glad to get this video.
1 = related: same subject area or a partial match (for example the right designer but a different topic, or the right topic but not the specific thing asked for).
0 = unrelated, or only a loose word match.
The query and the video may be in different languages. Judge the meaning, not the language: a video in another language can be a 2.
Reply with JSON only, one score per video in the order given: {"scores":[...]}`
const judgeText = (row) => cut(row.text, 600)
/** Judgments are keyed by (prompt version, salt, query, video text), not by judge, so a judgment stays valid when the
 *  default judge changes; each line records its judge in `m`. */
const judgeKey = (q, text, salt = '') => sha1(JSON.stringify([JUDGE_V, salt, q, text]))
/** Lines written before 11-15 23:45 UTC were keyed with the judge model in front (all by LEGACY_JUDGE). */
const legacyJudgeKey = (q, text, salt = '') => sha1(JSON.stringify([LEGACY_JUDGE, JUDGE_V, salt, q, text]))

/** Models the live site calls for answers (wrangler.jsonc AI_CF_MODEL / AI_CF_FALLBACK_MODEL): never used as judge. */
function siteModels() {
  try {
    const w = fs.readFileSync(path.join(SITE, 'wrangler.jsonc'), 'utf8')
    return [...w.matchAll(/"AI_CF_(?:FALLBACK_)?MODEL"\s*:\s*"([^"]+)"/g)].map((m) => m[1])
  } catch {
    return []
  }
}
function assertJudgeAllowed() {
  const site = new Set([...siteModels(), ...SITE_MODELS_FIXED])
  if (site.has(JUDGE_MODEL)) die(`${JUDGE_MODEL} serves the live site's AI answers (shared per-minute limit): pick another --judge-model`)
}

function judgeBody(messages, n) {
  // DeepSeek V4.x think by default: switch it off. Other chat models: plain OpenAI-style chat.
  if (/deepseek-v4/.test(JUDGE_MODEL)) return { messages, reasoning_effort: 'none', temperature: 0, max_completion_tokens: 40 + 8 * n, response_format: { type: 'json_object' } }
  return { messages, temperature: 0, max_tokens: 40 + 8 * n }
}

async function judgeCall(q, texts) {
  checkBudget()
  const user = `Query: ${q}\n\n` + texts.map((t, i) => `[${i + 1}]\n${t}`).join('\n\n')
  const messages = [
    { role: 'system', content: JUDGE_SYS },
    { role: 'user', content: user },
  ]
  const r = await api(`/run/${JUDGE_MODEL}`, judgeBody(messages, texts.length), { timeoutMs: 90_000, model: JUDGE_MODEL })
  if (!r.ok) throw new Error(r.error)
  const res = r.result
  let content = res?.choices?.[0]?.message?.content ?? res?.response ?? ''
  if (typeof content !== 'string') content = JSON.stringify(content)
  // the first "scores": [...] in the reply (some chat models add a second object or a sentence after the JSON)
  const m = /"scores"\s*:\s*\[([^\]]*)\]/.exec(content)
  const scores = m ? m[1].split(',').map((x) => x.trim()).filter(Boolean) : JSON.parse(content)?.scores
  if (!Array.isArray(scores) || scores.length !== texts.length) throw new Error(`judge: expected ${texts.length} scores, got ${JSON.stringify(scores).slice(0, 80)}`)
  return scores.map((s) => {
    const n = Number(s)
    if (!(n === 0 || n === 1 || n === 2)) throw new Error(`judge: bad score ${s}`)
    return n
  })
}

/** Judges items [{q, text, key}] grouped per query; fills cache map key -> score; batches that fail are split. */
async function judgeMany(items, cache, salt = '') {
  const groups = []
  const byQ = new Map()
  for (const it of items) {
    if (!byQ.has(it.q)) byQ.set(it.q, [])
    byQ.get(it.q).push(it)
  }
  for (const list of byQ.values()) for (let i = 0; i < list.length; i += JUDGE_BATCH) groups.push(list.slice(i, i + JUDGE_BATCH))
  let done = 0
  // One call at a time, at most JUDGE_RPM call starts a minute: the judge model is a Workers-Paid model limited to
  // 20 requests/min per account, and the live site's AI answers (AI_CF_MODEL) use the same model on the same account.
  let nextAt = 0
  const paced = async (fn) => {
    const wait = nextAt - Date.now()
    if (wait > 0) await sleep(wait)
    nextAt = Date.now() + 60_000 / JUDGE_RPM
    return fn()
  }
  const run = async (g) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const s = await paced(() => judgeCall(g[0].q, g.map((x) => x.text)))
        g.forEach((x, i) => {
          cache.set(x.key, { s: s[i], m: JUDGE_MODEL })
          appendJsonl(F.judge, { k: x.key, s: s[i], m: JUDGE_MODEL, v: 2, salt, q: x.q, id: x.id })
        })
        return
      } catch (e) {
        if (/budget reached/.test(e.message)) throw e
        const limited = /rate limit|429|3021/i.test(e.message)
        appendJsonl(F.errors, { ts: new Date().toISOString(), model: JUDGE_MODEL, kind: 'judge', n: g.length, attempt, error: String(e.message).slice(0, 200) })
        if (limited) {
          console.warn(`    judge rate-limited: waiting 60 s`)
          await sleep(60_000)
        } else if (attempt >= 1) break
      }
    }
    if (g.length > 1) {
      const h = Math.ceil(g.length / 2)
      await run(g.slice(0, h))
      await run(g.slice(h))
    } else console.warn(`    judge failed for one pair (${g[0].q} / ${g[0].id})`)
  }
  for (const g of groups) {
    await run(g)
    done += g.length
    if (groups.length > 4 && done % 100 < g.length) console.log(`    judged ${done}/${items.length}`)
  }
}

// ---------------------------------------------------------------------------------------------------- quality
async function cmdQuality({ fetch = true, judge = true }) {
  const sample = await loadSample({ build: fetch })
  if (!sample) die(`no sample in ${OUT}: run "sample" first`)
  const models = await resolveModels()
  const rows = sample.rows
  const docTexts = rows.map((r) => r.text)
  const qTexts = [...QUERIES.map((q) => q.q), ...OFF_TOPIC]
  const caches = new Map()
  const failedDocs = new Set()
  console.log(`quality: ${rows.length} videos, ${QUERIES.length} queries + ${OFF_TOPIC.length} off-topic, models ${models.map((m) => m.key).join(', ')}`)
  for (const m of models) {
    const c = new EmbedCache(m)
    caches.set(m.key, c)
    const fq = await ensureEmbeddings(m, c, 'query', qTexts, { fetch })
    if (fq.length) die(`${m.key}: ${fq.length} queries have no embedding${fetch ? ' (model errors)' : ' (run "quality" to fetch)'}`)
    const fd = await ensureEmbeddings(m, c, 'document', docTexts, { fetch })
    for (const t of fd) failedDocs.add(t)
  }
  // the corpus every model is judged on: videos with a vector from every model
  const corpus = rows.filter((r) => !failedDocs.has(r.text))
  const byId = new Map(corpus.map((r) => [r.video_id, r]))
  // configs: model x dims (Matryoshka cut + re-normalize, as truncateNormalize in embed-model.ts)
  const configs = []
  for (const m of models) for (const d of m.dims) configs.push({ name: `${m.key}@${d}`, model: m, dims: d, cut: d < m.native })
  const hits = {} // cfg -> qid -> [{id, score}]
  const offStats = {} // cfg -> {all scores stats, top8 scores}
  const qAll = [...QUERIES.map((q) => ({ id: q.id, q: q.q, off: false })), ...OFF_TOPIC.map((q, i) => ({ id: `off-${i + 1}`, q, off: true }))]
  for (const cfg of configs) {
    const c = caches.get(cfg.model.key)
    const N = corpus.length
    const d = cfg.dims
    const M = new Float32Array(N * d)
    corpus.forEach((r, i) => M.set(truncNorm(c.get('document', r.text).v, d), i * d))
    hits[cfg.name] = {}
    const offAll = []
    const offTop = []
    for (const q of qAll) {
      const qv = truncNorm(c.get('query', q.q).v, d)
      const scores = new Float32Array(N)
      for (let i = 0; i < N; i++) {
        let s = 0
        const o = i * d
        for (let j = 0; j < d; j++) s += M[o + j] * qv[j]
        scores[i] = s
      }
      const idx = Array.from({ length: N }, (_, i) => i).sort((a, b) => scores[b] - scores[a]).slice(0, TOPK)
      hits[cfg.name][q.id] = idx.map((i) => ({ id: corpus[i].video_id, score: scores[i] }))
      if (q.off) {
        for (let i = 0; i < N; i++) offAll.push(scores[i])
        offTop.push(...idx.map((i) => scores[i]))
      }
    }
    const mu = mean(offAll)
    const sd = Math.sqrt(mean(offAll.map((x) => (x - mu) ** 2)))
    offStats[cfg.name] = { mu, sd, top: offTop }
  }
  // judge every (query, video) pair that any config put in its top 8 (judgments from any judge count: see judgeKey)
  const jcache = new Map() // key -> {s, m}
  for (const r of readJsonl(F.judge)) if (r.k != null && r.s != null) jcache.set(r.k, { s: r.s, m: r.m ?? LEGACY_JUDGE })
  const lookup = (q, text, salt = '') => jcache.get(judgeKey(q, text, salt)) ?? jcache.get(legacyJudgeKey(q, text, salt)) ?? null
  const need = new Map()
  for (const cfg of configs)
    for (const q of QUERIES)
      for (const h of hits[cfg.name][q.id]) {
        const text = judgeText(byId.get(h.id))
        const key = judgeKey(q.q, text)
        if (!lookup(q.q, text)) need.set(key, { q: q.q, id: h.id, text, key })
      }
  if (need.size && judge && fetch) {
    assertJudgeAllowed()
    console.log(`  judging ${need.size} new (query, video) pairs with ${JUDGE_MODEL} (${JUDGE_RPM} calls/min)`)
    await judgeMany([...need.values()], jcache)
  } else if (need.size) console.warn(`  ${need.size} pairs not judged yet (run "quality"); they count as missing`)
  const scoreOf = (q, id) => lookup(q.q, judgeText(byId.get(id)))?.s ?? null
  const judgedBy = {}
  {
    const seen = new Set()
    for (const cfg of configs)
      for (const q of QUERIES)
        for (const h of hits[cfg.name][q.id]) {
          const k = `${q.id}|${h.id}`
          if (seen.has(k)) continue
          seen.add(k)
          const j = lookup(q.q, judgeText(byId.get(h.id)))
          const m = j ? j.m : 'not judged'
          judgedBy[m] = (judgedBy[m] ?? 0) + 1
        }
  }
  // judge checks on a fixed random subset of pairs: (a) re-rated by the current judge (a different model than the
  // first judge = cross-judge agreement; the same model = regrouping consistency), (b) any older "check" ratings.
  const judgeChecks = []
  if (JUDGE_CHECK > 0) {
    const pairs = []
    const seen = new Set()
    for (const cfg of configs)
      for (const q of QUERIES)
        for (const h of hits[cfg.name][q.id]) {
          const k = `${q.id}|${h.id}`
          if (seen.has(k)) continue
          seen.add(k)
          pairs.push({ q, id: h.id })
        }
    const pick = pairs.sort((a, b) => hnum(`check|${a.q.id}|${a.id}`) - hnum(`check|${b.q.id}|${b.id}`)).slice(0, JUDGE_CHECK)
    const salt = `check:${JUDGE_MODEL}`
    const items = pick.map((p) => {
      const text = judgeText(byId.get(p.id))
      return { q: p.q.q, id: p.id, text, key: judgeKey(p.q.q, text, salt), first: lookup(p.q.q, text) }
    })
    const todo = items.filter((x) => !jcache.has(x.key))
    if (todo.length && judge && fetch) {
      assertJudgeAllowed()
      console.log(`  judge check: re-rating ${todo.length} pairs with ${JUDGE_MODEL}`)
      await judgeMany(todo, jcache, salt)
    }
    const agree = (list, second) => {
      const both = list.filter((x) => x.first && second(x))
      if (!both.length) return null
      const a = both.map((x) => x.first.s)
      const b = both.map((x) => second(x).s)
      return {
        first: [...new Set(both.map((x) => x.first.m))].join(', '),
        second: [...new Set(both.map((x) => second(x).m))].join(', '),
        n: both.length,
        exact: a.filter((v, i) => v === b[i]).length / both.length,
        relevantAgree: a.filter((v, i) => v >= 1 === b[i] >= 1).length / both.length,
        meanFirst: mean(a),
        meanSecond: mean(b),
      }
    }
    const cur = agree(items, (x) => jcache.get(x.key) ?? null)
    if (cur) judgeChecks.push(cur)
    const old = agree(items, (x) => jcache.get(legacyJudgeKey(x.q, x.text, 'check')) ?? null)
    if (old) judgeChecks.push(old)
  }
  // metrics
  const gain = (s) => 2 ** s - 1
  const ideal = {}
  for (const q of QUERIES) {
    const ids = new Set()
    for (const cfg of configs) for (const h of hits[cfg.name][q.id]) ids.add(h.id)
    ideal[q.id] = [...ids].map((id) => scoreOf(q, id) ?? 0).sort((a, b) => b - a).slice(0, TOPK)
  }
  const dcg = (ss) => ss.reduce((a, s, i) => a + gain(s) / Math.log2(i + 2), 0)
  const perQ = {} // cfg -> qid -> metrics
  let missing = 0
  for (const cfg of configs) {
    perQ[cfg.name] = {}
    for (const q of QUERIES) {
      const ss = hits[cfg.name][q.id].map((h) => {
        const s = scoreOf(q, h.id)
        if (s == null) missing++
        return s ?? 0
      })
      const idcg = dcg(ideal[q.id])
      perQ[cfg.name][q.id] = { rel8: mean(ss), p8: ss.filter((s) => s >= 1).length / ss.length, top1: ss[0] >= 1 ? 1 : 0, top1exact: ss[0] === 2 ? 1 : 0, ndcg8: idcg > 0 ? dcg(ss) / idcg : 0 }
    }
  }
  const agg = (cfgName, filter) => {
    const qs = QUERIES.filter(filter)
    const m = qs.map((q) => perQ[cfgName][q.id])
    return { n: qs.length, rel8: mean(m.map((x) => x.rel8)), p8: mean(m.map((x) => x.p8)), top1: mean(m.map((x) => x.top1)), top1exact: mean(m.map((x) => x.top1exact)), ndcg8: mean(m.map((x) => x.ndcg8)) }
  }
  const metrics = {}
  const SPLITS = {
    all: () => true,
    en: (q) => q.lang === 'en',
    zh: (q) => q.lang === 'zh',
    ja: (q) => q.lang === 'ja',
    fr: (q) => q.lang === 'fr',
    ko: (q) => q.lang === 'ko',
    named: (q) => q.type === 'named',
    concept: (q) => q.type === 'concept',
    cross: (q) => q.cross,
    'non-en': (q) => q.lang !== 'en',
  }
  for (const cfg of configs) metrics[cfg.name] = Object.fromEntries(Object.entries(SPLITS).map(([k, f]) => [k, agg(cfg.name, f)]))
  // paired bootstrap over queries: difference with the base config
  const base = configs.find((c) => c.name === BASE_CFG)?.name ?? configs[0].name
  const boot = {}
  for (const cfg of configs) {
    const rnd = mulberry32(hnum(`boot|${cfg.name}`))
    const dRel = QUERIES.map((q) => perQ[cfg.name][q.id].rel8 - perQ[base][q.id].rel8)
    const dNd = QUERIES.map((q) => perQ[cfg.name][q.id].ndcg8 - perQ[base][q.id].ndcg8)
    const bs = (arr) => {
      const means = []
      for (let b = 0; b < 2000; b++) {
        let s = 0
        for (let i = 0; i < arr.length; i++) s += arr[Math.floor(rnd() * arr.length)]
        means.push(s / arr.length)
      }
      return { mean: mean(arr), lo: pct(means, 0.025), hi: pct(means, 0.975) }
    }
    boot[cfg.name] = { rel8: bs(dRel), ndcg8: bs(dNd) }
  }
  // relevance floor
  const floors = {}
  const baseOff = offStats[base]
  const z = baseOff && baseOff.sd > 0 ? (CURRENT_FLOOR - baseOff.mu) / baseOff.sd : null
  for (const cfg of configs) {
    const by = { 2: [], 1: [], 0: [] }
    for (const q of QUERIES) for (const h of hits[cfg.name][q.id]) {
      const s = scoreOf(q, h.id)
      if (s != null) by[s].push(h.score)
    }
    const off = offStats[cfg.name]
    const offPeak = Math.max(...off.top)
    const samplePeakFloor = Math.ceil(offPeak * 100) / 100
    const fullIndexFloor = z != null ? Math.round((off.mu + z * off.sd) * 100) / 100 : null
    const rel = [...by[2], ...by[1]]
    const keep = (arr, t) => (arr.length ? arr.filter((x) => x >= t).length / arr.length : null)
    // best single cut on the sample (Youden J: relevant kept minus unrelated-or-off-topic kept)
    const neg = [...by[0], ...off.top]
    let youden = { t: null, j: -1 }
    for (let t = 0.1; t <= 0.95; t += 0.01) {
      const j = keep(rel, t) - keep(neg, t)
      if (j > youden.j) youden = { t: Math.round(t * 100) / 100, j }
    }
    const stats = (a) => ({ n: a.length, p10: pct(a, 0.1), p25: pct(a, 0.25), p50: pct(a, 0.5), p75: pct(a, 0.75), p90: pct(a, 0.9), max: a.length ? Math.max(...a) : null, min: a.length ? Math.min(...a) : null })
    floors[cfg.name] = {
      exact: stats(by[2]),
      related: stats(by[1]),
      unrelated: stats(by[0]),
      offtopic: stats(off.top),
      offtopic_all_docs: { mu: off.mu, sd: off.sd },
      sample_peak_floor: samplePeakFloor,
      full_index_floor: fullIndexFloor,
      youden,
      keep_at_full_floor: fullIndexFloor == null ? null : { relevant: keep(rel, fullIndexFloor), exact: keep(by[2], fullIndexFloor), unrelated: keep(by[0], fullIndexFloor) },
      keep_at_sample_floor: { relevant: keep(rel, samplePeakFloor), exact: keep(by[2], samplePeakFloor), unrelated: keep(by[0], samplePeakFloor) },
    }
  }
  // tokens + neurons per video (as billed, from the cache) -> one-time re-embed cost
  const perModel = {}
  for (const m of models) {
    const c = caches.get(m.key)
    const es = corpus.map((r) => c.get('document', r.text)).filter(Boolean)
    const toks = es.map((e) => e.t).filter((t) => t != null)
    const neur = es.map((e) => e.n).filter((n) => n > 0)
    const tokPerDoc = toks.length ? mean(toks) : mean(corpus.map((r) => estTokens(r.text)))
    const neurPerDoc = neur.length ? mean(neur) : null
    perModel[m.key] = {
      id: m.id,
      tokens_per_video: tokPerDoc,
      tokens_source: toks.length ? 'billed (usage)' : 'estimate (estTokens)',
      neurons_per_video: neurPerDoc,
      reembed_usd_by_tokens: m.price != null ? (tokPerDoc * VECTORS * m.price) / 1e6 : null,
      reembed_usd_by_neurons: neurPerDoc != null ? neurPerDoc * VECTORS * USD_PER_NEURON : null,
      reembed_hours: [VECTORS / PROD_RATE[1] / 60, VECTORS / PROD_RATE[0] / 60],
    }
  }
  const res = { generated: new Date().toISOString(), out: OUT, sample: { n: rows.length, corpus: corpus.length, failed: failedDocs.size, pool_stats: sample.pool_stats, seed: sample.seed, created: sample.created }, base, configs: configs.map((c) => ({ name: c.name, model: c.model.id, dims: c.dims, cut: c.cut })), metrics, perQ, boot, floors, perModel, judgeChecks, judgedBy, judge_missing: missing, z_full_index: z }
  // raw hits with titles, for people checking the judge
  res.hits = {}
  for (const cfg of configs) {
    res.hits[cfg.name] = {}
    for (const q of qAll)
      res.hits[cfg.name][q.id] = hits[cfg.name][q.id].map((h) => {
        const r = byId.get(h.id)
        const qq = QUERIES.find((x) => x.id === q.id)
        return { id: h.id, score: Math.round(h.score * 10000) / 10000, judge: qq ? scoreOf(qq, h.id) : null, title: r.title, channel: r.channel_name, lang: r.lang }
      })
  }
  res.queries = QUERIES
  res.off_topic = OFF_TOPIC
  writeReport(res, models, rows, corpus)
  console.log(`  spent this run: ${usd(spentUsd)}; report -> ${F.report}`)
}

// ---------------------------------------------------------------------------------------------------- report
function vectorizeMonthly(n, d, qpm = QPM) {
  // developers.cloudflare.com/vectorize/platform/pricing: ((queries + stored) x dims) x $0.01/M beyond 50M included
  // + stored x dims x $0.05/100M beyond 10M included
  const queried = Math.max(0, (qpm + n) * d - 50e6) * (0.01 / 1e6)
  const stored = Math.max(0, n * d - 10e6) * (0.05 / 1e8)
  return queried + stored
}

function writeReport(res, models, rows, corpus) {
  const L = []
  const catalog = fs.existsSync(F.catalog) ? JSON.parse(fs.readFileSync(F.catalog, 'utf8')) : null
  const latRecs = readJsonl(F.latency)
  const lat = summarizeLatency(latRecs)
  const runs = Object.keys(lat).sort()
  const spendAll = readJsonl(F.spend)
  const spendTotal = spendAll.reduce((a, r) => a + (r.usd || 0), 0)
  const cfgs = res.configs.map((c) => c.name)
  const lastRun = runs.length ? lat[runs[runs.length - 1]] : null
  const baseP50 = (run) => run?.['edge:baseline']?.p50 ?? null

  L.push(`# Embedding models for FashionTube search`)
  L.push('')
  L.push(`Generated ${fmtET(res.generated)} by \`site/scripts/embed-bench.mjs\`. Sample: ${res.sample.corpus.toLocaleString()} listed long videos from the local D1 copy, ${QUERIES.length} queries + ${OFF_TOPIC.length} off-topic. Judgments: ${Object.entries(res.judgedBy).map(([m, n]) => `${n} pairs by \`${m}\``).join(', ')}. Model spend recorded in this folder: ${usd(spendTotal)} (all runs).`)
  L.push('')
  L.push('## Summary')
  L.push('')
  L.push(
    table(
      ['config', 'rel@8 (0–2)', 'P@8', 'top-1 relevant', 'nDCG@8', `Δ rel@8 vs ${res.base} [95% CI]`, 'query p50 ms (last run)', 'floor (full-index est.)', `Vectorize $/mo (${(VECTORS / 1e6).toFixed(2)}M)`, 're-embed $'],
      cfgs.map((name) => {
        const m = res.metrics[name].all
        const b = res.boot[name].rel8
        const cfg = res.configs.find((c) => c.name === name)
        const key = name.split('@')[0]
        const pm = res.perModel[key]
        return [
          `**${name}**`,
          r2(m.rel8),
          pctStr(m.p8),
          pctStr(m.top1),
          r2(m.ndcg8),
          name === res.base ? '—' : `${b.mean >= 0 ? '+' : ''}${r2(b.mean)} [${r2(b.lo)}, ${r2(b.hi)}]`,
          ms0(lastRun?.[`${key}:query`]?.p50),
          r2(res.floors[name].full_index_floor),
          usd(vectorizeMonthly(VECTORS, cfg.dims)),
          usd(pm.reembed_usd_by_tokens ?? pm.reembed_usd_by_neurons),
        ]
      }),
    ),
  )
  L.push('')
  L.push(`rel@8 = mean judge score of the top 8 (0 unrelated, 1 related, 2 exactly what was asked); P@8 = share of the top 8 judged related or better; top-1 relevant = share of queries whose first hit is related or better; nDCG@8 against the best 8 judged videos for the query. The CI is a paired bootstrap over the ${QUERIES.length} queries: an interval that contains 0 means the sample cannot tell the two apart.`)
  L.push('')
  if (fs.existsSync(F.notes)) {
    L.push(fs.readFileSync(F.notes, 'utf8').trim())
    L.push('')
  }

  // catalog
  L.push('## 1. Catalog (live)')
  L.push('')
  if (catalog) {
    L.push(`Fetched ${fmtET(catalog.fetched_at)} from \`/ai/models/search\` and \`/ai/models/schema\` on the account; Matryoshka and language notes from the model pages.`)
    L.push('')
    L.push(
      table(
        ['model', 'task', '$ / M input tokens', 'context', 'dims', 'Matryoshka', 'input / max batch', 'languages', 'status', 'benched'],
        catalog.models.map((m) => [
          `\`${m.name}\``,
          m.task ?? '',
          m.price_per_m_input ?? '?',
          m.context_window ?? '?',
          m.dimensions_param ? `${m.output_dimensions} (param: ${m.dimensions_param.join('/')})` : m.output_dimensions ?? '?',
          md(m.mrl ?? (m.dimensions_param ? 'dimensions param' : '?')),
          md(`${m.input_fields.join(', ')}${m.schema_max_items ? `; max ${m.schema_max_items}` : ''}`),
          md(m.langs ?? '?'),
          [m.deprecation ? `deprecates ${m.deprecation}` : '', m.beta ? 'beta' : ''].filter(Boolean).join(', ') || 'GA',
          models.some((x) => x.id === m.name) ? 'yes' : 'no',
        ]),
      ),
    )
    L.push('')
    L.push('Not benched: the `bge-*-en-v1.5` models are English-only and 512-token; `plamo-embedding-1b` is Japanese-only. A new model is added with `--models <key or @cf id>` (unknown ids get an adapter from their schema).')
  } else L.push('(run `catalog` first)')
  L.push('')

  // latency
  L.push('## 2. Latency (REST API from this machine)')
  L.push('')
  L.push('Each run: 20 rounds; in each round one call per target in random order, about 1.5 s apart (so each model is called every ~8–15 s); then 5 batch calls of 32 sample documents per model. Every query text is unique (a 3-digit suffix), so no cache can answer. `edge` = unauthenticated GET on api.cloudflare.com (network + this machine\'s proxy); `api` = a trivial authenticated API call (`/ai/models/search?per_page=1`, network + proxy + API gateway + a catalog lookup; it came out slower than some model calls, so it is shown but not subtracted). **net = model time − edge p50** is the closest this machine gets to what a Worker sees (a Worker skips this machine\'s network and the public API gateway). Connection warmed up before measuring. `net > 2 s` counts single-query calls (or errors) that would miss the 2 s vector timeout of the /search page (SEARCH_VECTOR_TIMEOUT_MS) even without this machine\'s network, i.e. first-time searches that fall back to keywords only.')
  L.push('')
  for (const run of runs) {
    const s = lat[run]
    const b = baseP50(s)
    L.push(`**Run ${fmtET(run)}** — edge p50 ${ms0(b)} ms (p90 ${ms0(s['edge:baseline']?.p90)}, max ${ms0(s['edge:baseline']?.max)}); api p50 ${ms0(s['api:baseline']?.p50)} ms (p90 ${ms0(s['api:baseline']?.p90)}, max ${ms0(s['api:baseline']?.max)})`)
    L.push('')
    const keys = [...new Set(Object.keys(s).map((k) => k.split(':')[0]))].filter((k) => k !== 'edge' && k !== 'api')
    L.push(
      table(
        ['model', 'query n', 'err', 'p50', 'p90', 'max', 'net p50', `net > ${SEARCH_TIMEOUT_MS / 1000} s`, 'batch-32 n', 'err', 'p50', 'p90', 'max'],
        keys.map((k) => {
          const qq = s[`${k}:query`] ?? {}
          const bb = s[`${k}:batch`] ?? {}
          const slow = b == null ? null : latRecs.filter((r) => r.run === run && r.target === k && r.kind === 'query' && (!r.ok || r.ms - b > SEARCH_TIMEOUT_MS)).length
          return [k, qq.n ?? 0, qq.errors ?? 0, ms0(qq.p50), ms0(qq.p90), ms0(qq.max), ms0(qq.p50 != null && b != null ? qq.p50 - b : null), slow == null ? '–' : `${slow}/${qq.n}`, bb.n ?? 0, bb.errors ?? 0, ms0(bb.p50), ms0(bb.p90), ms0(bb.max)]
        }),
      ),
    )
    const errs = keys.flatMap((k) => [...(s[`${k}:query`]?.errs ?? []), ...(s[`${k}:batch`]?.errs ?? [])].map((e) => `${k}: ${e}`))
    if (errs.length) L.push('', `Errors: ${md(errs.slice(0, 6).join('; '))}`)
    L.push('')
  }
  if (!runs.length) L.push('(no latency run yet)\n')

  // quality
  L.push('## 3. Retrieval quality')
  L.push('')
  const splitTable = (keys, labels) =>
    table(
      ['config', ...keys.map((k, i) => `${labels[i]} (n=${res.metrics[cfgs[0]][k].n}) rel@8 / top-1`)],
      cfgs.map((name) => [name, ...keys.map((k) => `${r2(res.metrics[name][k].rel8)} / ${pctStr(res.metrics[name][k].top1)}`)]),
    )
  L.push('By language of the query:')
  L.push('')
  L.push(splitTable(['en', 'zh', 'ja', 'fr', 'ko', 'non-en'], ['English', 'Trad. Chinese', 'Japanese', 'French', 'Korean', 'all non-English']))
  L.push('')
  L.push('Named (designer, house + season, technique, garment) vs conceptual, and cross-language (query language differs from most of the videos that answer it):')
  L.push('')
  L.push(splitTable(['named', 'concept', 'cross'], ['named', 'conceptual', 'cross-language']))
  L.push('')
  L.push(
    `Per-language cells are small (French 3, Korean 2 queries): read them as anecdotes. Judge checks on a fixed random subset: ${res.judgeChecks.length ? res.judgeChecks.map((c) => `${c.n} pairs first rated by \`${c.first}\`, rated again by \`${c.second}\`${c.first === c.second ? ' in a different grouping' : ''}: same score ${pctStr(c.exact)}, same relevant/unrelated call ${pctStr(c.relevantAgree)} (mean score ${r2(c.meanFirst)} vs ${r2(c.meanSecond)})`).join('; ') + '.' : 'not measured.'}${res.judge_missing ? ` ${res.judge_missing} hits have no judgment and count as 0.` : ''}`,
  )
  L.push('')

  // disagreements
  L.push('### Where the models disagree most')
  L.push('')
  const spread = QUERIES.map((q) => {
    const v = cfgs.map((c) => res.perQ[c][q.id].rel8)
    return { q, spread: Math.max(...v) - Math.min(...v) }
  })
    .sort((a, b) => b.spread - a.spread)
    .slice(0, 6)
  for (const { q, spread: sp } of spread) {
    L.push(`**"${md(q.q)}"** (${q.lang}, ${q.type}${q.cross ? ', cross-language' : ''}; spread of rel@8 ${r2(sp)}). Cells: [judge score] title · channel`)
    L.push('')
    L.push(
      table(
        ['config', 'rel@8', '#1', '#2', '#3'],
        cfgs.map((c) => [c, r2(res.perQ[c][q.id].rel8), ...res.hits[c][q.id].slice(0, 3).map((h) => md(`[${h.judge ?? '?'}] ${cut(h.title, 70)} · ${cut(h.channel, 24)}`))]),
      ),
    )
    L.push('')
  }

  // floor
  L.push('## 4. Relevance floor')
  L.push('')
  L.push(
    `Cosine of the top-8 hits, by judge score, and of the top-8 hits of the ${OFF_TOPIC.length} off-topic queries (${OFF_TOPIC.map((x) => `"${x}"`).join(', ')}). In a ${res.sample.corpus.toLocaleString()}-video sample the nearest neighbour of a nonsense query scores lower than in the 862k index (fewer near misses), so the sample's off-topic peak understates the floor. **Full-index estimate**: the current floor ${CURRENT_FLOOR} for ${res.base} sits z = ${r2(res.z_full_index)} standard deviations above the mean cosine of off-topic queries against all sample videos; the same z on each model's own distribution gives its estimate. Verify any new floor with \`POST /admin/search-debug\` after a switch.`,
  )
  L.push('')
  L.push(
    table(
      ['config', 'exact (2) p10 / p50', 'related (1) p10 / p50', 'unrelated (0) p50 / p90', 'off-topic p50 / max', 'sample-peak floor', 'Youden cut', 'full-index floor', 'kept at that floor: relevant / exact / unrelated'],
      cfgs.map((c) => {
        const f = res.floors[c]
        const k = f.keep_at_full_floor
        return [c, `${r3(f.exact.p10)} / ${r3(f.exact.p50)}`, `${r3(f.related.p10)} / ${r3(f.related.p50)}`, `${r3(f.unrelated.p50)} / ${r3(f.unrelated.p90)}`, `${r3(f.offtopic.p50)} / ${r3(f.offtopic.max)}`, r2(f.sample_peak_floor), r2(f.youden.t), `**${r2(f.full_index_floor)}**`, k ? `${pctStr(k.relevant)} / ${pctStr(k.exact)} / ${pctStr(k.unrelated)}` : '–']
      }),
    ),
  )
  L.push('')

  // cost
  L.push('## 5. Cost')
  L.push('')
  L.push(`Re-embedding ${VECTORS.toLocaleString()} videos (862k long + 213k Shorts). Tokens per video measured on the sample (each model's own tokenizer; Gemma counts include the "title: none | text: " prefix). Time at the production rate of ${PROD_RATE[0]}–${PROD_RATE[1]} videos/min (measured with qwen3; the batch-32 latency above shows whether another model would be slower), and the default daily cap AI_EMBED_DAILY_MAX 60,000 would stretch it to ${Math.ceil(VECTORS / 60000)} days unless raised.`)
  L.push('')
  L.push(
    table(
      ['model', 'tokens / video', 'source', '$ / M tokens', 'one-time re-embed $ (tokens x price)', '(neurons x $0.011/1k)', 'hours at prod rate'],
      models.map((m) => {
        const pm = res.perModel[m.key]
        return [m.key, Math.round(pm.tokens_per_video), pm.tokens_source, m.price ?? 'not listed', usd(pm.reembed_usd_by_tokens), usd(pm.reembed_usd_by_neurons), `${pm.reembed_hours[0].toFixed(0)}–${pm.reembed_hours[1].toFixed(0)} h`]
      }),
    ),
  )
  L.push('')
  L.push(`Vectorize per month (pricing page formula, Workers Paid included amounts subtracted), at ${QPM.toLocaleString()} queries a month (the SEARCH_VECTOR_DAILY_MAX cap of 5,000/day):`)
  L.push('')
  const dimsSet = [...new Set(res.configs.map((c) => c.dims))].sort((a, b) => a - b)
  L.push(table(['dims', `${CURRENT_VECTORS.toLocaleString()} vectors (today)`, `${VECTORS.toLocaleString()} vectors`], dimsSet.map((d) => [d, usd(vectorizeMonthly(CURRENT_VECTORS, d)), usd(vectorizeMonthly(VECTORS, d))])))
  L.push('')
  L.push(`Query embeddings are negligible at any of these prices (~25 tokens each). A full re-embed also stamps every row in D1 (about ${(VECTORS / 1e6).toFixed(2)}M row writes, ~$1 at $1/M rows written) and needs a new Vectorize index next to the old one until the switch.`)
  L.push('')

  // method
  L.push('## 6. Method and limits')
  L.push('')
  const kinds = {}
  const langs = {}
  for (const r of corpus) {
    kinds[r.kind] = (kinds[r.kind] ?? 0) + 1
    langs[r.lang] = (langs[r.lang] ?? 0) + 1
  }
  const poolCount = corpus.filter((r) => r.pool.length).length
  L.push(`- **Sample.** ${res.sample.corpus.toLocaleString()} of the listed long videos (is_short = 0, channel_only = 0) in the local D1 copy, seed \`${res.sample.seed}\`. ${poolCount} come from per-query keyword pools (up to ${POOL_N} random FTS matches per query, so each query has candidates; the FTS expressions are in the script) and the rest are stratified: kind (content_type, beauty = tiers I/Y) by square root of its size, language by a fixed mix (45% English). Same corpus for every model. Kinds: ${Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')}. Languages: ${Object.entries(langs).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')}.${res.sample.failed ? ` ${res.sample.failed} videos dropped because a model refused them.` : ''}`)
  L.push(`- **Text.** \`buildEmbedText\` imported from \`src/ai/embed-text.ts\` (not a port), fed the same columns as \`selectTodo\` in \`src/ai/embed.ts\` (description cut to 1,500 chars first). qwen3 requests are built as the q256 profile of \`src/ai/embed-model.ts\` built them (removed 11-26) (instruction: "${QUERY_INSTRUCTION}"). bge-m3: plain text both sides. Gemma: Google's prompts, "${GEMMA_Q}…" for queries and "${GEMMA_D}…" for videos.`)
  L.push(`- **Dimensions.** Matryoshka cuts take the first d components of the native vector and re-normalize (same as \`truncateNormalize\`). bge-m3 is not trained for truncation, so only native 1024 is tested.`)
  L.push(`- **Judge.** A chat model with reasoning off, 10–20 videos per call (${JUDGE_BATCH} now), all from one query, at most ${JUDGE_RPM} calls a minute, one at a time, shown the same text the models embed (cut to 600 chars), never told which model found them. It is a model, not a person: the side-by-side titles above are there to check it.`)
  L.push(`- **What this cannot show.** Absolute numbers on 862k videos (more near neighbours, higher scores, more competition for the top 8); 36 queries give wide intervals (see the CI column); latency from this machine is not latency from a Worker. Relative differences between models on the same corpus, queries and judge are what this measures.`)
  L.push('')
  L.push(`Raw data: \`${F.results}\` (per-query hits with titles, scores, judgments; metrics; floors; costs) and \`${F.latency}\` (every latency call).`)
  fs.writeFileSync(F.report, L.join('\n') + '\n')
  res.latency = lat
  res.spend_total_usd = spendTotal
  fs.writeFileSync(F.results, JSON.stringify(res, null, 1))
}

// ---------------------------------------------------------------------------------------------------- shared
// For scripts/vector-ab.mjs (the production A/B): the same queries, judge prompt, judgment keys and cache, pacing and
// budget. Its flags (--out, --judge-model, --judge-rpm, --budget) are read here from the same command line.
export { QUERIES, OFF_TOPIC, F, OUT, JUDGE_MODEL, JUDGE_RPM, LEGACY_JUDGE, judgeKey, legacyJudgeKey, judgeMany, assertJudgeAllowed, readJsonl, cut, usd, flags }
export const spent = () => spentUsd

// ---------------------------------------------------------------------------------------------------- main
async function main() {
  try {
    switch (cmd) {
      case 'catalog':
        await cmdCatalog()
        break
      case 'sample':
        flags.resample ??= true
        await buildSample()
        break
      case 'latency':
        await cmdLatency()
        break
      case 'quality':
        await cmdQuality({ fetch: true, judge: true })
        break
      case 'report':
        await cmdQuality({ fetch: false, judge: false })
        break
      case 'all':
        await cmdCatalog()
        await loadSample()
        await cmdLatency()
        await cmdQuality({ fetch: true, judge: true })
        break
      default:
        console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(0, 30).filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'))
    }
  } catch (e) {
    console.error(`embed-bench: ${e.message}`)
    console.error(`  spent this run: ${usd(spentUsd)}`)
    process.exit(1)
  }
  if (cmd !== 'help') console.log(`out: ${OUT}`)
}
// a command only when run as a script (not when imported by vector-ab.mjs)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
