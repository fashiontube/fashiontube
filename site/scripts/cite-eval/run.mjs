#!/usr/bin/env node
// Runs the cite-eval question set (questions.json) through a server's POST /admin/agent-debug (web off) and saves the
// whole payloads (with debug.lookups and debug.raw) for analyze.mjs. Model calls are counted in a ledger file and the
// run stops before it could pass --max-calls (a question takes at most 4 calls; MAX_TOOL_CALLS + 1).
//   node scripts/cite-eval/run.mjs --base http://127.0.0.1:8862 --out /tmp/cite/real-before --ledger /tmp/cite/ledger.json --max-calls 120
//   node scripts/cite-eval/run.mjs --base http://127.0.0.1:8861 --out /tmp/cite/mock     (mock model: no ledger needed)
//   --questions FILE: another set (gen-season.mjs writes the wider Shorts-row set)
// The admin token: $CITE_TOKEN, else site/.wrangler/cite-token (a local server's ADMIN_TOKEN; never printed).
import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const o = { base: 'http://127.0.0.1:8861', out: '', only: null, ledger: '', maxCalls: Infinity, perQ: 4, questions: '' }
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  const v = () => process.argv[++i]
  if (a === '--base') o.base = v().replace(/\/+$/, '')
  else if (a === '--out') o.out = v()
  else if (a === '--only') o.only = new Set(v().split(',').map(Number))
  else if (a === '--ledger') o.ledger = v()
  else if (a === '--questions') o.questions = v()
  else if (a === '--max-calls') o.maxCalls = Number(v())
  else throw new Error(`unknown argument ${a}`)
}
if (!o.out) throw new Error('--out is required')
const token = process.env.CITE_TOKEN || (await readFile(join(here, '../../.wrangler/cite-token'), 'utf8')).trim()
const Q = JSON.parse(await readFile(o.questions || join(here, 'questions.json'), 'utf8'))
const ledger = o.ledger && existsSync(o.ledger) ? JSON.parse(await readFile(o.ledger, 'utf8')) : { calls: 0, tokens_in: 0, tokens_out: 0, tokens_embed: 0, runs: [] }
const saveLedger = () => (o.ledger ? writeFile(o.ledger, JSON.stringify(ledger, null, 1)) : null)

const out = []
for (const c of Q) {
  if (o.only && !o.only.has(c.id)) continue
  if (ledger.calls + o.perQ > o.maxCalls) {
    console.log(`STOP before #${c.id}: ledger ${ledger.calls} calls + ${o.perQ} would pass ${o.maxCalls}`)
    break
  }
  const url = `${o.base}/admin/agent-debug?q=${encodeURIComponent(c.q)}&lang=${encodeURIComponent(c.lang)}&web=0`
  const t0 = Date.now()
  let body
  try {
    const r = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(180000) })
    body = await r.json().catch(async () => ({ error: `http_${r.status}` }))
  } catch (err) {
    body = { error: String(err).slice(0, 200) }
  }
  const u = body.usage ?? {}
  // a failed request may still have spent calls; count the worst case when the payload says nothing
  const calls = u.model_calls ?? (body.error ? 1 : 0)
  ledger.calls += calls
  ledger.tokens_in += u.tokens_in ?? 0
  ledger.tokens_out += u.tokens_out ?? 0
  ledger.tokens_embed += u.tokens_embed ?? 0
  ledger.runs.push({ out: o.out, id: c.id, calls })
  await saveLedger()
  out.push({ ...c, ms: Date.now() - t0, res: body })
  console.log(`#${c.id} ${body.error ? `ERROR ${body.error}` : `${body.debug?.route} calls ${calls} videos ${body.videos?.length ?? 0} shorts ${body.shorts?.length ?? 0}`} · ledger ${ledger.calls}`)
}
await writeFile(`${o.out}.json`, JSON.stringify(out, null, 1))
console.log(`saved ${o.out}.json · ledger calls ${ledger.calls} · est $${((ledger.tokens_in * 0.3 + ledger.tokens_out * 1.2) / 1e6).toFixed(4)}`)
