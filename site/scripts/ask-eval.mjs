#!/usr/bin/env node
// Re-runnable eval of "Ask FashionTube" (the agent behind /ask): sends a fixed question set to a server and writes the
// answers as JSON + a readable Markdown summary, so prompt and routing changes can be judged question by question.
//
//   node scripts/ask-eval.mjs --base http://127.0.0.1:8801 --out /tmp/ask/after [--lang en] [--only 1,4,7] [--no-web]
//   node scripts/ask-eval.mjs --base https://fashiontube.org --out /tmp/ask/prod
//   node scripts/ask-eval.mjs --base http://127.0.0.1:8801 --out /tmp/ask/before --endpoint agent   (older servers)
//
// Default endpoint: POST /admin/agent-debug?q=&lang=[&web=0] with "Authorization: Bearer $FASHIONTUBE_ADMIN_TOKEN"
// (the token comes from the environment and is never printed): no Turnstile, quota or cache; returns the payload plus
// route, library strength, per-stage timings and tokens. Tokens still count toward the day's AI budget.
// --endpoint agent: POST /api/agent (non-stream JSON), for servers without the debug route (no strength, no stages;
// subject to the per-IP limit and the single-question cache).
// Each run costs real model and web calls on a real server: about $0.002-0.008 per question.
// Output: <out>.json (everything) and <out>.md (per question: route, web used, strength, ms, headline, body, blocks,
// videos, Shorts, entities, play link, follow-ups).
import { writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

export const QUESTIONS = [
  'Where can I buy vintage Helmut Lang in Tokyo?',
  'Is a Hermès Birkin a good investment in 2026?',
  'What should I wear to a winter wedding in Scotland?',
  'Best white T-shirts under $50?',
  'How do I find my size in Japanese denim brands?',
  '小個子梨形身材冬天怎麼穿顯高？',
  'Who is the creative director of Gucci now, and how was his first show received?',
  'What are the key trends for spring 2027?',
  'When is the next Paris couture week?',
  'What is the difference between haute couture and ready-to-wear?',
  "Why was Dior's New Look controversial in 1947?",
  "What is deconstruction in Margiela's work?",
  "Compare Phoebe Philo's Céline with Hedi Slimane's Celine.",
  'How is a Hermès Kelly bag made?',
  "How do I take care of a cashmere sweater so it doesn't pill?",
  'How do I tie a silk scarf five ways?',
  "I'm getting into Japanese fashion, where do I start?",
  'Teach me pattern cutting from zero, 30 minutes a day.',
  "Show me Alexander McQueen's best runway shows.",
  'What is hot in fashion this week?',
  'Tell me about the channel SHOWstudio.',
  '山本耀司とコム・デ・ギャルソンの違いは？',
  '香奈兒現任創意總監是誰？他的第一場秀怎麼樣？',
  "Quelle est l'histoire du tailleur Bar de Dior ?",
  "What's the bitcoin price today?",
]

function args(argv) {
  const o = { base: 'http://127.0.0.1:8801', out: '', lang: 'en', only: null, web: true, endpoint: 'debug', timeout: 90000 }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    const v = () => argv[++i]
    if (a === '--base') o.base = v().replace(/\/+$/, '')
    else if (a === '--out') o.out = v()
    else if (a === '--lang') o.lang = v()
    else if (a === '--only') o.only = new Set(v().split(',').map((x) => Number(x.trim())).filter((n) => n > 0))
    else if (a === '--no-web') o.web = false
    else if (a === '--endpoint') o.endpoint = v()
    else if (a === '--timeout') o.timeout = Number(v()) || o.timeout
    else if (a === '--help' || a === '-h') {
      console.log('usage: node scripts/ask-eval.mjs --base URL --out PATH_PREFIX [--lang en] [--only 1,2] [--no-web] [--endpoint debug|agent]')
      process.exit(0)
    } else throw new Error(`unknown argument ${a}`)
  }
  if (!o.out) throw new Error('--out is required (path prefix for .json and .md)')
  return o
}

async function askOne(o, q) {
  const t0 = Date.now()
  let res
  if (o.endpoint === 'stream') {
    // the /ask page's own path: POST /api/agent as an event stream; times as the viewer sees them
    res = await fetch(`${o.base}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ messages: [{ role: 'user', content: q }], lang: o.lang, stream: true }),
      signal: AbortSignal.timeout(o.timeout),
    })
    if (!res.ok) return { q, wall: Date.now() - t0, data: { error: `http_${res.status}`, status: res.status } }
    const events = []
    let buf = ''
    for await (const chunk of res.body) {
      buf += Buffer.from(chunk).toString('utf8')
      let cut
      while ((cut = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, cut).trim()
        buf = buf.slice(cut + 1)
        if (line.startsWith('{')) events.push(JSON.parse(line))
      }
    }
    const done = events.find((e) => e.t === 'done')
    const first = events.find((e) => e.t === 'delta')
    const data = done ? { ...done } : { error: events.find((e) => e.t === 'error')?.error ?? 'no_done' }
    data.stream = { first_event: events[0]?.ms, first_delta: first?.ms, done: done?.ms, kinds: [...new Set(events.map((e) => e.t))] }
    if (data.timings && first) data.timings.first_text ??= first.ms
    return { q, wall: Date.now() - t0, data }
  }
  if (o.endpoint === 'agent') {
    res = await fetch(`${o.base}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: q }], lang: o.lang }),
      signal: AbortSignal.timeout(o.timeout),
    })
  } else {
    const token = process.env.FASHIONTUBE_ADMIN_TOKEN
    if (!token) throw new Error('FASHIONTUBE_ADMIN_TOKEN is not set')
    const u = new URL(`${o.base}/admin/agent-debug`)
    u.searchParams.set('q', q)
    u.searchParams.set('lang', o.lang)
    if (!o.web) u.searchParams.set('web', '0')
    res = await fetch(u, { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(o.timeout) })
  }
  const wall = Date.now() - t0
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = { error: 'not_json', status: res.status, text: text.slice(0, 300) }
  }
  if (!res.ok) data = { error: data.error ?? `http_${res.status}`, status: res.status, ...data }
  return { q, wall, data }
}

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

function blockMd(b) {
  const t = b.title ? ` — ${b.title}` : ''
  switch (b.type) {
    case 'facts':
      return [`  - facts${t}`, ...(b.rows ?? []).map((r) => `    - ${r.k}: ${r.v}`)].join('\n')
    case 'steps':
      return [`  - steps${t}`, ...(b.items ?? []).map((r, i) => `    ${i + 1}. **${r.title}** ${r.text}`)].join('\n')
    case 'list':
      return [`  - list${t}`, ...(b.items ?? []).map((r) => `    - **${r.name}** ${r.note ?? ''}`)].join('\n')
    case 'compare':
      return [`  - compare${t}: ${b.a} vs ${b.b}`, ...(b.rows ?? []).map((r) => `    - ${r.k}: ${r.a} | ${r.b}`)].join('\n')
    case 'timeline':
      return [`  - timeline${t}`, ...(b.items ?? []).map((r) => `    - ${r.when}: ${r.what}`)].join('\n')
    default:
      return `  - ${b.type}`
  }
}

function md(o, runs) {
  const out = [`# Ask eval · ${new Date().toISOString()} · ${o.base} · lang ${o.lang}${o.web ? '' : ' · web off'} · endpoint ${o.endpoint}`, '']
  const rows = runs.map((r, i) => {
    const d = r.data
    const dbg = d.debug ?? {}
    const route = dbg.route ?? d.timings?.route ?? ''
    const web = d.web?.length ? `yes (${d.web.length})` : dbg.web_used ? 'yes' : 'no'
    const strength = dbg.strength != null ? String(dbg.strength) : ''
    const tok = d.usage ? (d.usage.tokens_in ?? 0) + (d.usage.tokens_out ?? 0) + (d.usage.tokens_web ?? 0) : ''
    const ft = d.timings?.first_text ?? ''
    return `| ${i + 1} | ${oneLine(r.q).slice(0, 48)} | ${route} | ${web} | ${strength} | ${d.kind ?? ''} | ${ft} | ${d.timings?.total ?? r.wall} | ${tok} | ${d.error ? `ERROR ${d.error}` : (d.videos?.length ?? 0)} |`
  })
  out.push('| # | question | route | web | strength | kind | first text ms | total ms | tokens | videos |', '|---|---|---|---|---|---|---|---|---|---|', ...rows, '')
  runs.forEach((r, i) => {
    const d = r.data
    const dbg = d.debug ?? {}
    out.push(`## ${i + 1}. ${r.q}`, '')
    if (d.error) {
      out.push(`ERROR ${d.error} (${d.status ?? ''}) ${d.text ?? ''}`, '')
      return
    }
    const meta = [
      `route **${dbg.route ?? d.timings?.route ?? '?'}**`,
      `kind ${d.kind ?? '-'}`,
      `web ${d.web?.length ? d.web.length + ' sources' : 'no'}`,
      dbg.strength != null ? `strength ${dbg.strength}` : '',
      `first text ${d.timings?.first_text ?? '?'} ms`,
      `total ${d.timings?.total ?? '?'} ms (wall ${r.wall} ms)`,
      d.usage ? `tokens in ${d.usage.tokens_in} out ${d.usage.tokens_out}${d.usage.tokens_web ? ` web ${d.usage.tokens_web}` : ''}${d.usage.tokens_embed ? ` embed ${d.usage.tokens_embed}` : ''}` : '',
      d.usage?.model_calls != null ? `model calls ${d.usage.model_calls}` : '',
      d.degraded ? 'DEGRADED' : '',
    ].filter(Boolean)
    out.push(meta.join(' · '), '')
    if (dbg.stages) out.push(`stages: ${Object.entries(dbg.stages).map(([k, v]) => `${k} ${v}`).join(' · ')}`, '')
    if (d.steps?.length) out.push(`steps: ${d.steps.map((s) => `${s.tool}${s.args?.query ? ` "${s.args.query}"` : s.args?.topic ? ` "${s.args.topic}"` : ''} (${s.n})`).join(' → ')}`, '')
    out.push(`**${oneLine(d.headline) || '(no headline)'}**`, '')
    out.push(String(d.body ?? d.answer ?? '').trim(), '')
    if (d.blocks?.length) out.push('blocks:', ...d.blocks.map(blockMd), '')
    if (d.videos?.length) out.push(`videos (${d.cited ? 'cited' : 'NOT cited'}):`, ...d.videos.map((v, k) => `  ${k + 1}. ${oneLine(v.title)} — ${v.channel ?? ''} [${v.video_id}]`), '')
    if (d.shorts?.length) out.push('shorts:', ...d.shorts.map((v) => `  - ${oneLine(v.title)} — ${v.channel ?? ''} [${v.video_id}]`), '')
    if (d.library?.hits?.length) out.push(`library bridge: ${d.library.hits.map((h) => `${h.term} (${h.videos.length})`).join(', ')}`, '')
    if (d.library?.misses?.length) out.push(`not in library: ${d.library.misses.join(', ')}`, '')
    if (d.entities?.length) out.push(`entities: ${d.entities.map((e) => `${e.name} (${e.type}, ${e.count})`).join(', ')}`, '')
    if (d.play) out.push(`play: ${d.play.url} · ${d.play.n} videos · ${d.play.minutes} min`, '')
    if (d.web?.length) out.push(`web: ${d.web.map((s) => `${s.letter} ${s.site}${s.date ? ` ${s.date}` : ''}`).join(' · ')}`, '')
    if (d.next?.length) out.push(`next: ${d.next.join(' | ')}`, '')
  })
  return out.join('\n')
}

async function main() {
  const o = args(process.argv)
  await mkdir(dirname(o.out), { recursive: true })
  const list = QUESTIONS.map((q, i) => ({ q, i: i + 1 })).filter((x) => !o.only || o.only.has(x.i))
  const runs = []
  for (const { q, i } of list) {
    process.stdout.write(`${i}. ${q.slice(0, 60)} … `)
    let r
    try {
      r = await askOne(o, q)
    } catch (err) {
      r = { q, wall: 0, data: { error: String(err?.message ?? err).slice(0, 200) } }
    }
    runs.push(r)
    const d = r.data
    console.log(d.error ? `ERROR ${d.error}` : `${d.debug?.route ?? d.timings?.route ?? ''} ${r.wall} ms, ${d.videos?.length ?? 0} videos${d.web?.length ? `, ${d.web.length} web` : ''}`)
  }
  await writeFile(`${o.out}.json`, JSON.stringify({ at: new Date().toISOString(), base: o.base, lang: o.lang, web: o.web, endpoint: o.endpoint, runs }, null, 2))
  await writeFile(`${o.out}.md`, md(o, runs))
  console.log(`\nwrote ${o.out}.json and ${o.out}.md`)
}

// run only as a script (tests and checks import QUESTIONS)
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(String(err?.message ?? err))
    process.exit(1)
  })
}
