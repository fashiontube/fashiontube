// Unit-style checks for src/ai/text.ts (no framework). Run: node src/ai/text.test.mjs  (Node 22.6+ strips types)
import assert from 'node:assert/strict'
import {
  chunk, cleanLines, estTokens, extractKeywords, fmtTs, numberLines, parseCitations, parseNumbered, parseTs,
  parseVideoCites, plainText, transcriptForPrompt,
} from './text.ts'

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}

const lines = Array.from({ length: 300 }, (_, i) => ({ s: i * 4000 + (i % 3) * 250, d: 3500, t: `line ${i + 1} about bias-cut wool` }))

test('timestamps', () => {
  assert.equal(fmtTs(754000), '12:34')
  assert.equal(fmtTs(3723000), '1:02:03')
  assert.equal(fmtTs(5000), '0:05')
  assert.equal(parseTs('12:34'), 754000)
  assert.equal(parseTs('1:02:03'), 3723000)
  assert.equal(parseTs('75:10'), 4510000)
  assert.equal(parseTs('1:75'), null)
  assert.equal(parseTs('abc'), null)
})

test('cleanLines keeps watch.js indexes', () => {
  const raw = [{ s: 0, t: 'a' }, null, { s: 'x', t: 'b' }, { s: 10, t: 5 }, { s: 20 }]
  assert.deepEqual(cleanLines(raw).map((l) => l.t), ['a', '5', ''])
})

test('chunk + numberLines', () => {
  const ch = chunk(lines, 40)
  assert.equal(ch.length, 8)
  assert.equal(ch[7].length, 20)
  assert.equal(numberLines(['a\nb', 'c']), '[1] a b\n[2] c')
})

test('parseNumbered: exact, shuffled, wrapped, missing, junk', () => {
  assert.deepEqual(parseNumbered('[1] uno\n[2] dos\n[3] tres', 3), ['uno', 'dos', 'tres'])
  assert.deepEqual(parseNumbered('[2] dos\n[1] uno', 2), ['uno', 'dos'])
  assert.deepEqual(parseNumbered('Here you go:\n[1] uno\n  continues\n[3] tres', 3), ['uno continues', null, 'tres'])
  assert.deepEqual(parseNumbered('1. uno\n2) dos\n3: tres', 3), ['uno', 'dos', 'tres'])
  assert.deepEqual(parseNumbered('```\n[1] 一\n[2] 二\n```', 2), ['一', '二'])
  assert.deepEqual(parseNumbered('[1] a\n[1] dup\n[9] out of range', 2), ['a', null])
  assert.deepEqual(parseNumbered('[1]\n[2] b', 2), ['', 'b'])
})

test('transcriptForPrompt: under budget = everything', () => {
  const r = transcriptForPrompt(lines.slice(0, 20), 6000)
  assert.equal(r.sampled, false)
  assert.equal(r.text.split('\n').length, 20)
  assert.match(r.text, /^\[0:00\] line 1/)
})

test('transcriptForPrompt: over budget = head + evenly sampled blocks, in order', () => {
  const long = Array.from({ length: 3000 }, (_, i) => ({ s: i * 3000, t: `sentence number ${i} with some words about tailoring and silhouette` }))
  const r = transcriptForPrompt(long, 6000)
  assert.equal(r.sampled, true)
  assert.ok(r.tokens <= 6000, `tokens ${r.tokens}`)
  const rows = r.text.split('\n')
  assert.match(rows[0], /^\[0:00\] sentence number 0 /)
  const idx = rows.filter((x) => x !== '…').map((x) => Number(/number (\d+)/.exec(x)[1]))
  for (let i = 1; i < idx.length; i++) assert.ok(idx[i] > idx[i - 1], 'chronological')
  assert.ok(idx.at(-1) > 2700, `reaches the end (last ${idx.at(-1)})`)
  assert.ok(rows.includes('…'))
  const headLen = idx.findIndex((v, i) => v !== i)
  assert.ok(headLen > 50, `head ${headLen}`)
})

test('parseCitations: snap, ranges, dedupe, out of range', () => {
  const ans = 'First [0:04] then [0:08–0:12] and again [0:04]. Hour mark [1:00:00]. Also [9:59:59].'
  const c = parseCitations(ans, lines)
  assert.equal(c.length, 2) // duplicate [0:04] and the two past-the-end stamps are dropped
  assert.deepEqual(c.map((x) => x.i), [1, 2])
  assert.equal(c[0].t_ms, 4250)
  assert.equal(c[0].label, '0:04')
  assert.equal(c[0].ref, '0:04')
  assert.equal(c[1].ref, '0:08')
  assert.equal(parseCitations('no stamps', lines).length, 0)
  assert.equal(parseCitations('[0:01]', []).length, 0)
})

test('parseVideoCites: groups, unknown ids, order', () => {
  const allowed = new Set(['AAAAAAAAAAA', 'BBBBBBBBBBB'])
  const r = parseVideoCites('See [v:BBBBBBBBBBB] and [v:AAAAAAAAAAA, v:ZZZZZZZZZZZ] or [v:ZZZZZZZZZZZ] .', allowed)
  assert.deepEqual(r.ids, ['BBBBBBBBBBB', 'AAAAAAAAAAA'])
  assert.equal(r.answer, 'See [v:BBBBBBBBBBB] and [v:AAAAAAAAAAA] or.')
})

test('extractKeywords: en / zh / ja / ko / fr', () => {
  assert.deepEqual(extractKeywords('How did Dior’s New Look change the silhouette in the 1950s?'), ['dior', 'look', 'silhouette', '1950s'])
  assert.deepEqual(extractKeywords('香奈儿的小黑裙是怎么来的'), ['香奈儿', '小黑裙'])
  assert.deepEqual(extractKeywords('香奈兒的小黑裙是怎麼來的'), ['香奈兒', '小黑裙'])
  assert.deepEqual(extractKeywords('推薦關於高級訂製服的影片'), ['高級訂製服'])
  assert.deepEqual(extractKeywords('介紹一下川久保玲的解構'), ['川久保玲', '解構'])
  assert.deepEqual(extractKeywords('Chanel的tweed外套有哪些经典款'), ['chanel', 'tweed', '外套', '经典款'])
  assert.deepEqual(extractKeywords('シャネルの歴史について教えて'), ['シャネル', '歴史'])
  assert.deepEqual(extractKeywords('발렌시아가의 역사를 알려줘'), ['발렌시아가', '역사'])
  assert.deepEqual(extractKeywords("Qu'est-ce que le bias cut de Vionnet ?"), ['bias', 'cut', 'vionnet'])
  assert.deepEqual(extractKeywords('what is it?'), [])
  assert.ok(extractKeywords('a b c d e f g h Margiela Galliano McQueen Westwood Kawakubo').length <= 4)
})

test('estTokens + plainText', () => {
  assert.equal(estTokens('abcd'), 1)
  assert.equal(estTokens('时装'), 3)
  assert.equal(plainText('## Title\n**bold** text\n\n\n\nmore'), 'Title\nbold text\n\nmore')
})

console.log(`\n${n} tests passed`)
