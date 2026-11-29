#!/usr/bin/env node
// Tallies a cite-eval run (run.mjs output) for the two flaws:
//   A  the Shorts row: each Short is judged against the question's subjects (questions.json "subjects", any alias in the
//      title, the labels' names line or the channel) or its topic words, and the question's season (search/season.ts
//      cardSeasons / seasonFit: a Short of another season is a mismatch, one that names no season is counted apart).
//   B  citations: the long videos the lookups showed the model (debug.lookups), judged the same way, against the videos
//      the answer cited; per subject: shown a relevant video, cited one. Marks in the model's reply (debug.raw) that the
//      server dropped are counted too.
// Titles and labels come from a local D1 copy (read-only): --db PATH, else the first big sqlite under
// site/.wrangler/state-cite.
//   node scripts/cite-eval/analyze.mjs /tmp/cite/real-before.json [--db file.sqlite] [--md out.md] [--json out.json]
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cardSeasons, seasonFit } from '../../src/search/season.ts'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null)
const file = argv[0]
let db = opt('--db')
if (!db) {
  const d = join(here, '../../.wrangler/state-cite/v3/d1/miniflare-D1DatabaseObject')
  db = join(d, (await readdir(d)).find((f) => f.startsWith('8421') && f.endsWith('.sqlite')))
}
const sql = new DatabaseSync(db, { readOnly: true })
const rowQ = sql.prepare(`SELECT v.video_id, v.title, v.facts, v.is_short, c.name AS channel FROM videos v LEFT JOIN channels c ON c.channel_id = v.channel_id WHERE v.video_id = ?`)
const rowOf = (id) => rowQ.get(id) ?? { video_id: id, title: '', facts: '', channel: '' }

const norm = (s) => ` ${String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
const has = (hay, w) => {
  const n = norm(w).trim()
  if (!n) return false
  if (!/^[a-z0-9 ]+$/.test(n)) return hay.includes(n)
  // whole Latin words (a Han or Hangul neighbour is a boundary: Dior followed by Chinese); a hashtag writes a two-word name as one
  const whole = (x) => new RegExp(`(?<![\\p{Script=Latin}\\p{N}])${x}s?(?![\\p{Script=Latin}\\p{N}])`, 'u').test(hay)
  return whole(n) || (n.includes(" ") && whole(n.replace(/ /g, '')))
}
const seasonKeys = (code) => (code ? (/^(SS|FW)\d{2}$/.test(code) ? [code, `Couture ${code}`] : [code]) : null)

/** How a video stands to a question: which subjects it is about, its season fit, a topic match. */
function judge(r, c) {
  const hay = norm(`${r.title} | ${r.facts} | ${r.channel}`)
  const subj = (c.subjects ?? []).map((aliases) => aliases.some((a) => has(hay, a)))
  const topic = (c.topic ?? []).some((w) => has(hay, w))
  const keys = seasonKeys(c.season)
  const fit = keys ? seasonFit(keys, cardSeasons(r.title, r.facts)) : 1
  const about = c.subjects?.length ? subj.some(Boolean) : topic
  return { subj, about, fit, ok: about && fit !== -1, exact: about && (!keys || fit === 1) }
}

const runs = JSON.parse(await readFile(file, 'utf8'))
const per = []
for (const c of runs) {
  const res = c.res ?? {}
  if (res.error) {
    per.push({ id: c.id, cat: c.cat, lang: c.lang, error: res.error })
    continue
  }
  // A: Shorts
  const shorts = (res.shorts ?? []).map((s) => ({ id: s.video_id, title: s.title, ...judge(rowOf(s.video_id), c) }))
  // B: what the lookups showed (long videos), what was cited
  const look = (res.debug?.lookups ?? []).join('\n')
  const shownIds = [...new Set([...look.matchAll(/^\[v:([A-Za-z0-9_-]{11})\]/gm)].map((m) => m[1]))]
  const shown = shownIds.map((id) => ({ id, ...judge(rowOf(id), c) }))
  const cited = (res.videos ?? []).map((v) => v.video_id)
  const citedJ = cited.map((id) => ({ id, ...judge(rowOf(id), c) }))
  const nS = c.subjects?.length ?? 0
  const subjShown = Array.from({ length: nS }, (_, k) => shown.some((v) => v.ok && v.subj[k]))
  const subjCited = Array.from({ length: nS }, (_, k) => citedJ.some((v) => v.subj[k]))
  // marks the model wrote vs what survived
  const raw = String(res.debug?.raw ?? '')
  const rawIds = [...new Set([...raw.matchAll(/v\s*[:：]\s*([A-Za-z0-9_-]{11})/g)].map((m) => m[1]))]
  const strictMarks = [...raw.matchAll(/\[\s*v:\s*[A-Za-z0-9_-]{11}/g)].length
  const looseMarks = [...raw.matchAll(/[【［(（]\s*v\s*[:：]\s*[A-Za-z0-9_-]{11}/g)].length
  per.push({
    id: c.id,
    cat: c.cat,
    lang: c.lang,
    nSubj: nS,
    route: res.debug?.route,
    calls: res.usage?.model_calls ?? 0,
    tokens: [res.usage?.tokens_in ?? 0, res.usage?.tokens_out ?? 0],
    searches: (res.steps ?? []).filter((s) => s.tool === 'search_videos').map((s) => `${s.args?.query ?? ''} (${s.n})`),
    shorts: shorts.length,
    shortsBad: shorts.filter((s) => !s.ok).length,
    shortsOtherSeason: shorts.filter((s) => s.fit === -1).length,
    shortsOffSubject: shorts.filter((s) => !s.about).length,
    shortsNoSeason: c.season ? shorts.filter((s) => s.about && s.fit === 0).length : 0,
    shortList: shorts.map((s) => `${s.ok ? 'ok ' : 'BAD'} ${s.fit === -1 ? '[other season]' : s.fit === 0 && c.season ? '[no season]' : ''}${s.about ? '' : '[off subject]'} ${String(s.title).slice(0, 90)}`),
    shown: shown.length,
    shownRel: shown.filter((v) => v.ok).length,
    cited: cited.length,
    citedRel: citedJ.filter((v) => v.ok).length,
    subjShown: subjShown.filter(Boolean).length,
    subjCovered: subjShown.filter((s, k) => s && subjCited[k]).length,
    rawIds: rawIds.length,
    rawUnknown: rawIds.filter((x) => !shownIds.includes(x) && !cited.includes(x)).length,
    strictMarks,
    looseMarks,
    degraded: !!res.degraded,
    headline: res.headline,
  })
}

// ---------------------------------------------------------------- tallies
const ok = per.filter((p) => !p.error)
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '-')
const groupBy = (f) => {
  const m = new Map()
  for (const p of ok) {
    const k = f(p)
    if (!m.has(k)) m.set(k, [])
    m.get(k).push(p)
  }
  return m
}
const langGroup = (l) => (l === 'zh' ? 'zh-Hans' : l === 'zh-Hant' ? 'zh-Hant' : l === 'en' ? 'en' : 'other')
const subjGroup = (p) => (p.nSubj === 0 ? '0 (topic)' : p.nSubj === 1 ? '1' : '2+')
function tallyA(ps) {
  const withShorts = ps.filter((p) => p.shorts)
  const s = ps.reduce((a, p) => a + p.shorts, 0)
  const bad = ps.reduce((a, p) => a + p.shortsBad, 0)
  const rowsBad = withShorts.filter((p) => p.shortsBad).length
  return `questions ${ps.length} · with a Shorts row ${withShorts.length} · rows with a mismatch ${rowsBad} (${pct(rowsBad, withShorts.length)}) · Shorts ${s}, mismatched ${bad} (${pct(bad, s)}: other season ${ps.reduce((a, p) => a + p.shortsOtherSeason, 0)}, off subject ${ps.reduce((a, p) => a + p.shortsOffSubject, 0)}) · season not stated ${ps.reduce((a, p) => a + p.shortsNoSeason, 0)}`
}
function tallyB(ps) {
  const had = ps.filter((p) => p.shownRel > 0)
  const none = had.filter((p) => p.cited === 0).length
  const few = had.filter((p) => p.cited > 0 && p.citedRel < Math.min(2, p.shownRel)).length
  const subjShown = ps.reduce((a, p) => a + p.subjShown, 0)
  const subjCov = ps.reduce((a, p) => a + p.subjCovered, 0)
  const rel = had.reduce((a, p) => a + p.shownRel, 0)
  const cr = had.reduce((a, p) => a + p.citedRel, 0)
  return `questions ${ps.length} · shown ≥1 relevant ${had.length} · cited NONE ${none} (${pct(none, had.length)}) · cited <2 relevant ${few} · relevant shown ${rel}, relevant cited ${cr} (${pct(cr, rel)}) · subjects with a relevant video ${subjShown}, cited ${subjCov} (${pct(subjCov, subjShown)})`
}
const lines = [`# cite-eval ${file}`, '', `answers ${ok.length}, errors ${per.length - ok.length} · model calls ${ok.reduce((a, p) => a + p.calls, 0)} · tokens in ${ok.reduce((a, p) => a + p.tokens[0], 0)} out ${ok.reduce((a, p) => a + p.tokens[1], 0)}`, '']
lines.push('## A · Shorts row', '', `all: ${tallyA(ok)}`)
for (const [k, ps] of groupBy((p) => p.cat)) lines.push(`- ${k}: ${tallyA(ps)}`)
for (const [k, ps] of groupBy((p) => langGroup(p.lang))) lines.push(`- lang ${k}: ${tallyA(ps)}`)
lines.push('', '## B · citations', '', `all: ${tallyB(ok)}`)
for (const [k, ps] of groupBy((p) => p.cat)) lines.push(`- ${k}: ${tallyB(ps)}`)
for (const [k, ps] of groupBy((p) => langGroup(p.lang))) lines.push(`- lang ${k}: ${tallyB(ps)}`)
for (const [k, ps] of groupBy(subjGroup)) lines.push(`- subjects ${k}: ${tallyB(ps)}`)
lines.push('', `marks in the replies: [v:ID] ${ok.reduce((a, p) => a + p.strictMarks, 0)}, other brackets ${ok.reduce((a, p) => a + p.looseMarks, 0)}, ids not shown ${ok.reduce((a, p) => a + p.rawUnknown, 0)} · degraded ${ok.filter((p) => p.degraded).length}`)
lines.push('', '## per question', '')
for (const p of per) {
  if (p.error) {
    lines.push(`- #${p.id} ERROR ${p.error}`)
    continue
  }
  lines.push(`- #${p.id} [${p.cat} · ${p.lang}] ${p.searches.join(' | ')} · shown ${p.shownRel}/${p.shown} relevant · cited ${p.citedRel}/${p.cited} · subjects ${p.subjCovered}/${p.subjShown} · shorts bad ${p.shortsBad}/${p.shorts}${p.degraded ? ' · DEGRADED' : ''}`)
  for (const s of p.shortList) lines.push(`    - ${s}`)
}
const md = lines.join('\n')
console.log(md)
if (opt('--md')) await writeFile(opt('--md'), md)
if (opt('--json')) await writeFile(opt('--json'), JSON.stringify(per, null, 1))
