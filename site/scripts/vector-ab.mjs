#!/usr/bin/env node
// Production A/B of the embedding profiles: q256 (qwen3-embedding-0.6b, index fashiontube-videos-q256) against g256
// (embeddinggemma-2, fashiontube-videos-g256), each ordered by exact cosine (what the site reads since vec-score.ts) and by
// Vectorize's approximate scores (what it read before), on the deployed site. It decides the AI_EMBED_READ flip.
// It ran for the 11-15 flip. q256 left the code on 11-26 (POST /admin/search-debug no longer knows it): for the next
// switch, put the old and the new profile's ids in PROFILES (and the pairs in `versus`) below.
//
//   cd site && node scripts/vector-ab.mjs --site https://<your site> --out <the embed-bench --out dir>   run (judgments reused from there)
//   node scripts/vector-ab.mjs --out <dir> --reuse                                  report again from <dir>/ab-hits.json
//
// For each of the benchmark's 36 queries and 6 off-topic queries (imported from embed-bench.mjs), both profiles:
// POST /admin/search-debug?q=…&profile=…&text=1 (no cache, no cap; the exact order and the approximate order, both
// scores, each video's embedding text). The top 8 of every order are judged by the benchmark's judge (embed-bench.mjs:
// the same prompt, model --judge-model (default Mistral Small 3.1; the site's own answer models are refused), the same
// judgment cache in <out>/judge.jsonl, one call at a time, at most 6 a minute), then printed: relevance@8 (mean judge
// score 0–2 of the top 8), P@8 (share related or better), top-1 relevant, wins / losses / ties per query, overall, by
// language, named / conceptual and cross-language; and the score distribution by judge score with the off-topic peaks,
// on both scales, to set the floors.
// Reads only (the admin debug route; the site embeds each query once, ~$0.0000001). Judge spend: ~$0.1 for ~1,000 new
// pairs, capped by --budget (default $0.50). Tokens: FASHIONTUBE_ADMIN_TOKEN (the site's admin bearer) and CF_AI_TOKEN
// (Workers AI, the judge), from the environment, never printed.
// Flags: --site URL (the deployed site; required unless --reuse) · --out DIR · --judge-rpm N (≤ 6) · --budget USD · --only id,id (some queries)
import fs from 'node:fs'
import path from 'node:path'
import {
  QUERIES, OFF_TOPIC, F, OUT, JUDGE_MODEL, JUDGE_RPM, LEGACY_JUDGE, judgeKey, legacyJudgeKey, judgeMany, assertJudgeAllowed, readJsonl, cut, usd, flags, spent,
} from './embed-bench.mjs'

const SITE = String(flags.site || '').replace(/\/$/, '')
const TOP = 8
const PROFILES = ['q256', 'g256']
const ORDERS = ['exact', 'approx']
const HITS = path.join(OUT, 'ab-hits.json')
const RESULT = path.join(OUT, 'ab-results.json')
const die = (m) => {
  console.error('vector-ab:', m)
  process.exit(1)
}
if (JUDGE_RPM > 6) die('--judge-rpm at most 6 (the judge shares the account per-minute limit)')
if (!SITE && !flags.reuse) die('usage: node scripts/vector-ab.mjs --site https://<your site> --out DIR [--reuse] (no default site)')

const only = flags.only ? new Set(String(flags.only).split(',')) : null
const queries = [
  ...QUERIES.filter((q) => !only || only.has(q.id)).map((q) => ({ ...q, off: false })),
  ...(only ? [] : OFF_TOPIC.map((q, i) => ({ id: `off-${i + 1}`, lang: 'off', type: 'off', q, off: true, cross: false }))),
]
const judgeText = (text) => cut(text ?? '', 600)

/** One debug call; the admin token stays in the header, never in a message. */
async function debug(q, profile) {
  const token = process.env.FASHIONTUBE_ADMIN_TOKEN
  if (!token) die('FASHIONTUBE_ADMIN_TOKEN is not set')
  const url = `${SITE}/admin/search-debug?q=${encodeURIComponent(q)}&profile=${profile}&text=1`
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }))
    const body = await res.text()
    if (res.ok) return JSON.parse(body)
    if (attempt >= 3) throw new Error(`search-debug ${profile} "${q}": ${res.status} ${body.slice(0, 160)}`)
    await new Promise((r) => setTimeout(r, 3000 * attempt))
  }
}

async function collect() {
  const out = { site: SITE, at: new Date().toISOString(), runs: {} }
  for (const q of queries) {
    for (const p of PROFILES) {
      const d = await debug(q.q, p)
      out.runs[`${p}|${q.id}`] = {
        floor: d.floor, approx_floor: d.approx_floor, order: d.order, kept: d.kept, ms: d.ms, exact_in_budget: d.exact_in_budget,
        exact: d.matches.slice(0, 24).map(({ id, exact, approx, title, channel, text }) => ({ id, exact, approx, title, channel, text })),
        approx: d.approx_order.slice(0, 24).map(({ id, exact, approx, title, channel, text }) => ({ id, exact, approx, title, channel, text })),
      }
      process.stdout.write(`\r  ${Object.keys(out.runs).length}/${queries.length * PROFILES.length} search-debug calls`)
    }
  }
  process.stdout.write('\n')
  fs.writeFileSync(HITS, JSON.stringify(out))
  return out
}

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN)
const pct = (a, p) => {
  if (!a.length) return NaN
  const s = [...a].sort((x, y) => x - y)
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))]
}
const f0 = (x) => (Number.isFinite(x) ? String(Math.round(x)) : '–')
const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : '–')
const f3 = (x) => (Number.isFinite(x) ? x.toFixed(3) : '–')
const pc = (x) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : '–')
function table(head, rows) {
  return [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n')
}

async function main() {
  if (!process.env.CF_AI_TOKEN && !flags.reuse) die('CF_AI_TOKEN is not set (Workers AI, for the judge)')
  const data = flags.reuse ? JSON.parse(fs.readFileSync(HITS, 'utf8')) : await collect()
  const configs = PROFILES.flatMap((p) => ORDERS.map((o) => ({ name: `${p}-${o}`, p, o })))
  const hitsOf = (c, q) => (data.runs[`${c.p}|${q.id}`]?.[c.o] ?? []).slice(0, TOP)

  // judge every (query, video) pair any config shows in its top 8 (cache first)
  const jcache = new Map()
  for (const r of readJsonl(F.judge)) if (r.k != null && r.s != null) jcache.set(r.k, { s: r.s, m: r.m ?? LEGACY_JUDGE })
  const lookup = (q, text) => jcache.get(judgeKey(q, text)) ?? jcache.get(legacyJudgeKey(q, text)) ?? null
  const need = new Map()
  for (const q of queries.filter((x) => !x.off))
    for (const c of configs)
      for (const h of hitsOf(c, q)) {
        const text = judgeText(h.text)
        if (!h.text) continue
        if (!lookup(q.q, text)) need.set(judgeKey(q.q, text), { q: q.q, id: h.id, text, key: judgeKey(q.q, text) })
      }
  if (need.size) {
    assertJudgeAllowed()
    console.log(`judging ${need.size} new (query, video) pairs with ${JUDGE_MODEL} (${JUDGE_RPM} calls/min, ~${Math.ceil(need.size / 20 / JUDGE_RPM)} min)`)
    await judgeMany([...need.values()], jcache)
  }
  const score = (q, h) => (h.text ? (lookup(q.q, judgeText(h.text))?.s ?? null) : null)

  // per query, per config: rel@8, P@8, top-1 relevant
  const per = {}
  let unjudged = 0
  for (const c of configs) {
    per[c.name] = {}
    for (const q of queries.filter((x) => !x.off)) {
      const s = hitsOf(c, q).map((h) => score(q, h))
      unjudged += s.filter((x) => x == null).length
      const j = s.filter((x) => x != null)
      per[c.name][q.id] = { rel: mean(j), p: j.length ? j.filter((x) => x >= 1).length / j.length : NaN, top1: s[0] == null ? NaN : s[0] >= 1 ? 1 : 0, n: s.length }
    }
  }
  const groups = [
    ['all', () => true],
    ...['en', 'zh', 'ja', 'fr', 'ko'].map((l) => [l, (q) => q.lang === l]),
    ['named', (q) => q.type === 'named'],
    ['conceptual', (q) => q.type === 'concept'],
    ['cross-language', (q) => q.cross],
  ]
  const real = queries.filter((x) => !x.off)
  const L = []
  L.push(`# Vector A/B on ${data.site}, ${data.at}`)
  L.push('')
  L.push(`${real.length} queries, top ${TOP} of each order judged by ${JUDGE_MODEL} (cache: ${F.judge}). Spend this run ${usd(spent())}.${unjudged ? ` ${unjudged} hits not judged (no text or the judge failed): left out of the means.` : ''}`)
  L.push('')
  L.push('rel@8 = mean judge score of the top 8 (0 unrelated, 1 related, 2 exactly what was asked) · P@8 = share related or better · top-1 = share of queries whose first hit is related or better.')
  L.push('')
  for (const [g, fn] of groups) {
    const qs = real.filter(fn)
    if (!qs.length) continue
    L.push(`**${g}** (n=${qs.length})`)
    L.push('')
    L.push(table(['config', 'rel@8', 'P@8', 'top-1'], configs.map((c) => {
      const v = qs.map((q) => per[c.name][q.id])
      return [c.name, f2(mean(v.map((x) => x.rel).filter(Number.isFinite))), pc(mean(v.map((x) => x.p).filter(Number.isFinite))), pc(mean(v.map((x) => x.top1).filter(Number.isFinite)))]
    })))
    L.push('')
  }
  const versus = [['g256-exact', 'q256-exact'], ['g256-exact', 'q256-approx'], ['q256-exact', 'q256-approx'], ['g256-exact', 'g256-approx']]
  L.push('Wins / losses / ties per query on rel@8 (a vs b; a difference under 0.01 is a tie):')
  L.push('')
  L.push(table(['a vs b', 'wins', 'losses', 'ties', 'mean Δ rel@8', 'biggest losses'], versus.map(([a, b]) => {
    let w = 0
    let l = 0
    let t = 0
    const d = []
    for (const q of real) {
      const x = per[a][q.id].rel - per[b][q.id].rel
      if (!Number.isFinite(x)) continue
      d.push([x, q.q])
      if (x > 0.01) w++
      else if (x < -0.01) l++
      else t++
    }
    const worst = d.filter(([x]) => x < -0.01).sort((p, q) => p[0] - q[0]).slice(0, 3).map(([x, s]) => `${s} (${f2(x)})`).join('; ')
    return [`${a} vs ${b}`, w, l, t, f2(mean(d.map(([x]) => x))), worst || '–']
  })))
  L.push('')

  // floors: scores by judge score (top 8 of the exact order, both scales), off-topic peaks, kept counts
  L.push('Scores of the judged top-8 hits (exact order), by judge score, and the off-topic queries\' best hits:')
  L.push('')
  const floorRows = []
  for (const p of PROFILES) {
    for (const scale of ['exact', 'approx']) {
      const rel = []
      const unrel = []
      for (const q of real)
        for (const h of (data.runs[`${p}|${q.id}`]?.exact ?? []).slice(0, TOP)) {
          const s = score(q, h)
          const v = h[scale]
          if (s == null || v == null) continue
          ;(s >= 1 ? rel : unrel).push(v)
        }
      const off = queries.filter((x) => x.off).map((q) => {
        const r = data.runs[`${p}|${q.id}`]
        const list = scale === 'exact' ? (r?.exact ?? []) : (r?.approx ?? [])
        return Math.max(...list.map((h) => h[scale]).filter((x) => x != null))
      }).filter(Number.isFinite)
      const r0 = data.runs[`${p}|${real[0]?.id}`]
      const floor = scale === 'exact' ? r0?.floor : r0?.approx_floor
      // the cut that best separates related from unrelated (Youden: share of related kept − share of unrelated kept)
      let best = { cut: NaN, j: -Infinity }
      for (const cutAt of [...new Set([...rel, ...unrel])]) {
        const j = rel.filter((x) => x >= cutAt).length / (rel.length || 1) - unrel.filter((x) => x >= cutAt).length / (unrel.length || 1)
        if (j > best.j) best = { cut: cutAt, j }
      }
      floorRows.push([`${p} ${scale}`, f3(floor), `${f3(pct(rel, 0.1))} / ${f3(pct(rel, 0.5))}`, `${f3(pct(unrel, 0.5))} / ${f3(pct(unrel, 0.9))}`, `${f3(Math.max(...off))} (${off.map(f3).join(', ')})`, f3(best.cut),
        `${pc(rel.filter((x) => x >= floor).length / (rel.length || 1))} / ${pc(unrel.filter((x) => x >= floor).length / (unrel.length || 1))}`])
    }
  }
  L.push(table(['profile, scale', 'floor now', 'related p10 / p50', 'unrelated p50 / p90', 'off-topic best (each)', 'best cut', 'kept at floor: related / unrelated'], floorRows))
  L.push('')
  const ms = (p, k) => real.map((q) => data.runs[`${p}|${q.id}`]?.ms?.[k]).filter((x) => x != null)
  L.push(`Stage timings on the site (ms, median / p90 over ${real.length} queries; the debug route waits for the exact stage, the read path gives it AI_VECTOR_EXACT_MS):`)
  L.push('')
  L.push(table(['profile', 'embed', 'approx query', 'exact query', 'tail (getByIds)', 'exact within budget'], PROFILES.map((p) => [
    p, ...['embed', 'approx', 'exact', 'tail'].map((k) => `${f0(pct(ms(p, k), 0.5))} / ${f0(pct(ms(p, k), 0.9))}`),
    pc(mean(real.map((q) => (data.runs[`${p}|${q.id}`]?.exact_in_budget ? 1 : 0)))),
  ])))
  const report = L.join('\n') + '\n'
  console.log(report)
  fs.writeFileSync(RESULT, JSON.stringify({ at: data.at, site: data.site, judge: JUDGE_MODEL, per, report }, null, 1))
  console.log(`hits: ${HITS} · results: ${RESULT}`)
}

main().catch((e) => {
  console.error(`vector-ab: ${e.message}`)
  console.error(`  spent this run: ${usd(spent())}`)
  process.exit(1)
})
