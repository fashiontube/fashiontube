// Checks for /lab's pure modules (no framework). Run: node src/lab/lab.test.mjs  (Node 22.6+ strips types)
//   logic.ts   question parsing, shape decision, entity pick, path / board / syllabus selection, label-built lines
//   write.ts is not imported (it pulls the provider); its parsers are covered through the copies below where needed.
import assert from 'node:assert/strict'
import {
  buildAnchors,
  decideShape,
  labMatch,
  tieOf,
  titleTie,
  topicWords,
  mockLine,
  nameNeedles,
  ngramSlugs,
  packSyllabus,
  parseQuestion,
  partOf,
  pathStage,
  pickBoard,
  pickEntity,
  pickPath,
  pickSyllabus,
  seasonRows,
  titleNames,
  titleSeason,
} from './logic.ts'

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}

const EX = {
  path: 'I just got into Margiela. Where do I start?',
  board: 'Prada womenswear 2012–2016: the show, backstage and reviews for each season',
  syllabus: 'Pattern cutting from zero, 30 minutes a day',
}

test('the three examples: shape signals, topic words, parameters', () => {
  const p = parseQuestion(EX.path)
  assert.equal(p.hint, 'path')
  assert.equal(p.rest, 'Margiela')
  const b = parseQuestion(EX.board)
  assert.equal(b.hint, 'board')
  assert.deepEqual(b.years, [2012, 2016])
  assert.equal(b.gender, 'women')
  assert.equal(b.columns, 3)
  assert.equal(b.rest, 'Prada')
  const s = parseQuestion(EX.syllabus)
  assert.equal(s.hint, 'syllabus')
  assert.equal(s.minutes, 30)
  assert.equal(s.beginner, true)
  assert.equal(s.rest, 'Pattern cutting')
})

test('decideShape: the examples land on their shape once the library names the entity', () => {
  assert.equal(decideShape(parseQuestion(EX.path), 'house'), 'path')
  assert.equal(decideShape(parseQuestion(EX.board), 'house'), 'board')
  assert.equal(decideShape(parseQuestion(EX.syllabus), 'technique'), 'syllabus')
  // a board needs a house or designer; without one it is a path
  assert.equal(decideShape(parseQuestion(EX.board), null), 'path')
  // a year range + a house is a board even without column words
  assert.equal(decideShape(parseQuestion('Prada 2012-16'), 'house'), 'board')
  // nothing strong: the model decides (null)
  assert.equal(decideShape(parseQuestion('quiet luxury'), 'style'), null)
})

test('Chinese and Traditional Chinese phrasings', () => {
  const a = parseQuestion('我刚迷上 Margiela，从哪开始看？')
  assert.equal(a.hint, 'path')
  assert.ok(a.rest.includes('Margiela'))
  const b = parseQuestion('Prada 女装 2012–2016：每一季的秀、后台和评论')
  assert.equal(b.hint, 'board')
  assert.equal(b.gender, 'women')
  assert.deepEqual(b.years, [2012, 2016])
  const c = parseQuestion('零基礎學打版，每天 30 分鐘')
  assert.equal(c.hint, 'syllabus')
  assert.equal(c.minutes, 30)
  assert.equal(c.beginner, true)
  assert.ok(c.rest.includes('pattern cutting'), c.rest)
})

test('time budgets: hours, per week, weeks, days a week', () => {
  assert.equal(parseQuestion('learn draping, 1 hour a day').minutes, 60)
  assert.equal(parseQuestion('tailoring basics, 2 hours a week').minutes, 24)
  const p = parseQuestion('makeup course for 3 weeks, 4 days a week, 20 min')
  assert.equal(p.weeks, 3)
  assert.equal(p.daysPerWeek, 4)
  assert.equal(p.minutes, 20)
  assert.equal(parseQuestion('SS12 to FW16 Chanel shows').years?.join(), '2012,2016')
})

test('entity candidates: n-grams longest first, aliases', () => {
  const c = ngramSlugs('Margiela')
  assert.deepEqual(c.map((x) => x.slug), ['margiela', 'maison-margiela'])
  const d = ngramSlugs('Comme des Garcons')
  assert.equal(d[0].slug, 'comme-des-garcons')
  const found = [
    { slug: 'margiela', type: 'ref', name: 'Margiela', count: 2 },
    { slug: 'maison-margiela', type: 'house', name: 'Maison Margiela', count: 1881 },
  ]
  const e = pickEntity(c, found, 'path')
  assert.equal(e.slug, 'maison-margiela')
  assert.equal(e.text, 'Margiela') // the search text stays what the viewer typed
  const ig = ngramSlugs('Inge Grognard anti make-up')
  assert.equal(pickEntity(ig, [{ slug: 'inge', type: 'person', name: 'Inge', count: 6 }, { slug: 'inge-grognard', type: 'credit', name: 'Inge Grognard', count: 40 }], null, 'Inge Grognard anti make-up').slug, 'inge-grognard')
  assert.equal(pickEntity(ig, [{ slug: 'inge', type: 'person', name: 'Inge', count: 6 }], null, 'Inge Grognard anti make-up'), null) // "Inge" alone is not the subject
  assert.equal(pickEntity(ngramSlugs('Margiela'), [{ slug: 'maison-margiela', type: 'house', name: 'Maison Margiela', count: 1881 }], 'path', 'Margiela').slug, 'maison-margiela')
  const pc = ngramSlugs('Phoebe Philo Celine')
  const pcFound = [{ slug: 'phoebe-philo', type: 'designer', name: 'Phoebe Philo', count: 178 }, { slug: 'celine', type: 'house', name: 'Celine', count: 1884 }]
  assert.equal(pickEntity(pc, pcFound, 'board').slug, 'celine')
  assert.equal(pickEntity(pc, pcFound, 'board', 'Phoebe Philo Celine').slug, 'celine') // the other words are a known name
  assert.equal(pickEntity(pc, pcFound, 'path').slug, 'phoebe-philo')
  assert.equal(pickEntity(ngramSlugs('pattern cutting'), [{ slug: 'pattern-cutting', type: 'technique', name: 'pattern cutting', count: 574 }, { slug: 'pattern', type: 'item', name: 'pattern', count: 90 }], 'syllabus').slug, 'pattern-cutting')
})

const row = (id, o = {}) => ({ video_id: id.padEnd(11, '_'), title: o.title ?? id, duration_sec: o.dur ?? 600, tier: o.tier ?? 'A', band_rank: 1, content_type: o.fmt ?? 'other', channel_id: o.ch ?? `UC${id}`, channel_name: o.ch ?? id, facts: o.facts ?? null, ...o })

test('pickPath: stages by format, quotas, ≤ 2 per channel, no clips, craft only from craft tiers', () => {
  const ranked = [
    row('r1', { fmt: 'runway', tier: 'P' }),
    row('n1', { fmt: 'news' }),
    row('h1', { fmt: 'history' }),
    row('clip', { fmt: 'history', dur: 40 }),
    row('t1', { fmt: 'tutorial', tier: 'G', title: 'paint splatter custom' }),
    row('rv1', { fmt: 'review' }),
    row('i1', { fmt: 'interview', tier: 'S' }),
    row('d1', { fmt: 'documentary', ch: 'same' }),
    row('d2', { fmt: 'documentary', ch: 'same' }),
    row('d3', { fmt: 'history', ch: 'same' }),
    row('t2', { fmt: 'tutorial', tier: 'C' }),
  ]
  const p = pickPath(ranked)
  const ids = p.map((r) => r.video_id.replace(/_+$/, ''))
  assert.deepEqual(ids, ['h1', 'd1', 'r1', 'rv1', 'i1', 't2', 'n1'])
  assert.ok(p.every((r, i) => i === 0 || pathStage(p[i - 1].content_type) <= pathStage(r.content_type)))
})

test('board: show must name the house; menswear left out of a womenswear board; broad fallback marked', () => {
  const specs = seasonRows(2014, 2014)
  assert.deepEqual(specs.map((s) => s.label), ['SS14', 'FW14'])
  const c = (id, rowKey, o) => ({ ...row(id, o), row: rowKey, channel_score: o.score ?? 90 })
  const cands = [
    c('a', 'ss14', { fmt: 'runway', title: 'Prada Spring/Summer 2014 | Milan Fashion Week', tier: 'P' }),
    c('b', 'ss14', { fmt: 'runway', title: 'N21 WOMEN’S SPRING SUMMER 2014', tier: 'K', score: 99 }),
    c('m', 'ss14', { fmt: 'runway', title: 'PRADA Men Spring-Summer 2014', tier: 'P', score: 99 }),
    c('k', 'ss14', { fmt: 'review', title: 'Le paradis menaçant de Prada', tier: 'F' }),
    c('y', 'fw14', { fmt: 'backstage', title: 'Pop Colors: Makeup Trends | Fall/Winter 2014-15', tier: 'P' }),
    c('z', 'fw14', { fmt: 'backstage', title: 'Allure Backstage: The Look of Prada Fall 2014', tier: 'Y' }),
    c('w', 'fw14', { fmt: 'review', title: 'My Prada closet review', tier: 'T' }),
  ]
  const out = pickBoard(specs, cands, { name: 'Prada', gender: 'women' })
  const cell = (r, k) => out.rows[r].cells[k]?.id.replace(/_+$/, '') ?? null
  assert.equal(cell(0, 0), 'a') // not N21 (other house), not the men's show
  assert.equal(cell(0, 2), 'k')
  assert.equal(cell(1, 1), 'z') // names Prada: beats the round-up
  assert.equal(cell(1, 2), 'w') // names Prada in the title, so it is allowed from any tier
  assert.equal(out.filled.show, 1)
  const noName = pickBoard(specs, [c('y2', 'fw14', { fmt: 'backstage', title: 'Makeup Trends Fall/Winter 2014-15', tier: 'P' }), c('t2', 'fw14', { fmt: 'review', title: 'closet tour', tier: 'T' })], { name: 'Prada', gender: null })
  assert.deepEqual(noName.rows[1].cells[1], { id: 'y2_________', broad: true })
  assert.equal(noName.rows[1].cells[2], null) // a styling creator's video that only tags the house is not a review
})

test('board helpers: name needles, season in title', () => {
  assert.deepEqual(nameNeedles('Maison Margiela'), ['maison margiela', 'margiela'])
  assert.ok(titleNames('Margiela 09', nameNeedles('Maison Margiela')))
  assert.ok(!titleNames('Pradamaxx', nameNeedles('Prada')))
  const [ss, fw] = seasonRows(2014, 2014)
  assert.equal(titleSeason('Prada Spring/Summer 2014', ss), 2)
  assert.equal(titleSeason('Prada RTW Fall 2014', fw), 2)
  assert.equal(titleSeason('Prada AW14', fw), 2)
  assert.equal(titleSeason('Prada 2014', ss), 1)
})

test('syllabus: fits the day, beginner first, series together from part 1, packed into days', () => {
  const ranked = [
    row('adv', { fmt: 'tutorial', tier: 'C', title: 'Advanced pattern cutting: couture collars', dur: 900 }),
    row('p2', { fmt: 'tutorial', tier: 'C', title: 'Pattern Cutting - the Bodice Block part 2', ch: 'ak', dur: 400 }),
    row('long', { fmt: 'tutorial', tier: 'C', title: 'Pattern cutting marathon', dur: 7000 }),
    row('vlog', { fmt: 'vlog', tier: 'C', title: 'studio vlog cutting', dur: 300 }),
    row('b1', { fmt: 'tutorial', tier: 'C', title: 'Pattern cutting for beginners: tools', dur: 500 }),
    row('p1', { fmt: 'tutorial', tier: 'C', title: 'Pattern Cutting - the Bodice Block part 1', ch: 'ak', dur: 480 }),
    row('kr', { fmt: 'tutorial', tier: 'C', title: '패턴 자르기 기초', dur: 600 }),
  ]
  const out = pickSyllabus(ranked, { topic: 'pattern cutting', minutes: 30, count: 10, beginner: true, tagged: new Set(), latinReader: true })
  const ids = out.map((r) => r.video_id.replace(/_+$/, ''))
  assert.ok(!ids.includes('long'))
  assert.ok(ids.indexOf('p1') + 1 === ids.indexOf('p2'), ids.join())
  assert.ok(ids.indexOf('adv') === ids.length - 1 || ids.indexOf('adv') > ids.indexOf('b1'), ids.join())
  assert.equal(partOf('Bodice Block part 12'), 12)
  const days = packSyllabus([{ video_id: 'a', duration_sec: 1200 }, { video_id: 'b', duration_sec: 600 }, { video_id: 'c', duration_sec: 1700 }, { video_id: 'd', duration_sec: 400 }, { video_id: 'e', duration_sec: 300 }], 30, 2)
  assert.deepEqual(days.map((d) => d.ids), [['a', 'b'], ['c']])
})

test('label-built lines: format + tagged names only, in the UI language', () => {
  const r = row('x', { fmt: 'history', facts: 'Martin Margiela; Maison Margiela; deconstruction' })
  assert.equal(mockLine('path', r, 'en', ['Margiela']), 'The background first: a history piece (deconstruction).')
  assert.equal(mockLine('path', r, 'zh', ['Margiela']), '先打底：一段历史讲解（deconstruction）。')
  const p1 = row('y1', { fmt: 'tutorial', title: 'Bodice block part 1', ch: 'ak' })
  const p2 = row('y2', { fmt: 'tutorial', title: 'Bodice block part 2', ch: 'ak' })
  assert.equal(mockLine('syllabus', p2, 'en', [], p1), 'Next part of the same series.')
  assert.equal(mockLine('syllabus', p2, 'en', [], row('z', { fmt: 'tutorial' })), 'A beginner-level start.') // "block": basics, not "next part" without part 1 before it
  assert.equal(mockLine('syllabus', row('ep', { fmt: 'tutorial', title: 'Ep.198 jacket pattern' }), 'en', []), 'Follow along, step by step.')
})

test('round 2: relevance anchors keep the subject and drop look-alikes', () => {
  const a = buildAnchors('Antwerp Six', ['Antwerp Six'], ['Dries Van Noten', 'Ann Demeulemeester'])
  assert.equal(tieOf({ title: 'IWC Portuguese F.A. Jones Limited Edition 5442-01', facts: 'IWC; watch' }, a), null)
  assert.equal(tieOf({ title: 'Exploring The Best Fashion Spots In Antwerp', facts: 'Antwerp' }, a), null) // one of two words
  assert.equal(tieOf({ title: 'The Antwerp Six at MoMu Conversation', facts: null }, a), 'subject: antwerp six')
  assert.equal(tieOf({ title: 'FASHION ICONS I The Majors from Anversa', facts: 'Dries Van Noten; Antwerp Six' }, a), 'subject: antwerp six') // tags
  assert.equal(tieOf({ title: 'Designer Marathon: Dries Van Noten', facts: null }, a), 'related: dries van noten')
  assert.equal(titleTie({ title: 'The Antwerp Six at MoMu' }, a), 2)
  assert.equal(titleTie({ title: 'Designer Marathon: Dries Van Noten' }, a), 1)
  assert.equal(titleTie({ title: 'Why John Galliano Is Underrated' }, buildAnchors('Margiela', ['Maison Margiela', 'Margiela'])), 0)
  assert.deepEqual(topicWords('How did Rei Kawakubo change fashion?'), ['rei', 'kawakubo'])
  assert.deepEqual(topicWords('安特卫普六君子 Antwerp Six'), ['antwerp', 'six', '安特卫普六君子'])
})

test('round 2: FTS match = AND of the words, no prefix, groups OR-ed, CJK as a phrase', () => {
  assert.equal(labMatch(['Rei Kawakubo']), '("rei" "kawakubo")')
  assert.equal(labMatch(['Margiela']), '"margiela"')
  assert.equal(labMatch(['Antwerp Six', 'Dries Van Noten']), '("antwerp" "six") OR ("dries" "van" "noten")')
  assert.equal(labMatch(['安特卫普']), '"安 特 卫 普"')
  assert.equal(labMatch(['"; DROP TABLE videos; --']), '("drop" "table")') // quotes and operators never reach FTS5
  assert.equal(labMatch(['?!']), null)
})

test('round 2: shape rules — learn + technique is a syllabus; glossary gives the English subject', () => {
  assert.equal(decideShape(parseQuestion('learn draping'), 'technique'), 'syllabus')
  assert.equal(decideShape(parseQuestion('How did Rei Kawakubo change fashion?'), 'designer'), null) // -> a path, no model call (entity found)
  const p = parseQuestion('想了解安特卫普六君子')
  assert.deepEqual(p.glossed, ['Antwerp Six'])
})

test('round 2: a path takes 3–8 and says why the others were left out', () => {
  const why = new Map()
  const p = pickPath([row('h1', { fmt: 'history' }), row('n1', { fmt: 'vlog' }), row('r1', { fmt: 'runway', tier: 'P' })], 8, 3, why)
  assert.equal(p.length, 3) // the vlog only fills because the path would be under 3
  const why2 = new Map()
  pickPath([row('a', { fmt: 'history' }), row('b', { fmt: 'history' }), row('c', { fmt: 'history' }), row('d', { fmt: 'vlog' }), row('e', { fmt: 'runway', tier: 'P' })], 8, 3, why2)
  assert.equal(why2.get('c__________'), 'stage_0_full')
  assert.equal(why2.get('d__________'), 'format_only_fills')
})

console.log(`\n${n} passed`)
