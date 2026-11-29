// Checks for the composed search page, entity pages and guide lists (pure parts). Run: node --test src/search/*.test.mjs
//   logic.ts   question detection, entity slugs, duplicate collapsing, re-ranking and head composition, Shorts
//              matching, entity "Top" order, related names, title globs, id lists, the late semantic results (fakes)
//   lab/logic  the guide links' questions land on their shapes in every UI language
import assert from 'node:assert/strict'
import {
  arrangeResults,
  askable,
  cleanTitle,
  collapseDuplicates,
  composeHead,
  DEFAULT_MODE,
  entitySlugCandidates,
  fitsD1Pattern,
  fitsFilters,
  fitsLen,
  hasFilter,
  holdBeautyFor,
  isDefaultMode,
  isQuestion,
  lenRange,
  mergeNewest,
  modeKey,
  orderEntityCands,
  packTierWalk,
  packWalk,
  parseIdList,
  parseSearchMode,
  pickQueryEntity,
  rankRelated,
  rankTopics,
  rerankWindow,
  searchHref,
  semanticHits,
  shortMatches,
  sinceDayNum,
  sinceIso,
  titleGlobs,
  titleNamesEntity,
  titlePhraseMatch,
  unpackTierWalk,
  unpackWalk,
  walkCovers,
  walkPick,
  searchSignals,
  seasonCard,
  withoutFacts,
  prepareWindow,
  composeWindow,
  readerPage,
  readerTerm,
  queryLangs,
  titleHasQuery,
  LANG_PENALTY,
  LANG_NOT_OWN,
  AGE_LOSS,
  ageTerm,
  bareName,
  searchReader,
  withRecentDesigners,
  withRecent,
  isSubstance,
  SUBSTANCE_LEAD,
} from './logic.ts'
import { decideShape, parseQuestion } from '../lab/logic.ts'
import { ftsRowid } from '../ingest/label.ts'

let n = 0
const test = async (name, fn) => {
  await fn()
  n++
  console.log('ok', name)
}

// a card for the order tests
const card = (id, ch, o = {}) => ({ video_id: id, channel_id: ch, title: o.title ?? `title ${id}`, duration_sec: o.dur ?? 600, content_type: o.fmt ?? 'review', live_status: 'none', tier: o.tier ?? 'A', band_rank: o.band ?? 1, channel_score: o.score ?? 60, fashion_relevance: o.fr ?? 2 })
const ids = (list) => list.map((x) => x.video_id).join(' ')

await test('question: punctuation, question words in eleven languages, CJK markers, length', () => {
  for (const q of ['how to tie a silk scarf?', 'how to tie a silk scarf', 'Who designs Prada now', 'Is Margiela worth it', '¿Qué es el quiet luxury', 'comment nouer un foulard', 'Wie bindet man ein Tuch', 'come si fa un orlo', 'como fazer barra', 'كيف أربط وشاحًا', '马吉拉 从哪里开始', '安特卫普六君子是谁', 'マルジェラはどこから見ればいい', '드레이핑은 어떻게 해요', 'quiet luxury vs old money explained for beginners', 'prada?'])
    assert.equal(isQuestion(q), true, q)
  for (const q of ['quiet luxury', 'prada', 'raf simons', '香奈儿', '何穗', 'vintage levis 501', 'Dries Van Noten', 'sashiko jacket', '']) assert.equal(isQuestion(q), false, q)
})

await test('"Ask" chips: a query with a letter or digit in any script; none for emoji or symbols only, none for markup', () => {
  for (const q of ['prada', 'quiet luxury', '香奈儿', 'ドリス', '드레이핑', 'ملابس', 'Levi’s 501', 'FW24', '1997', 'dior 👗', 'H&M', 'Dolce & Gabbana', 'AT&T'])
    assert.equal(askable(q), true, q)
  for (const q of ['👗✨', '!!!', '— · —', '', '   ', '\'"<script>alert(1)</script>', '<b>dior</b>', 'dior &lt;3', 'dior &#60;', 'javascript:alert(1)', 'a > b'])
    assert.equal(askable(q), false, q)
})

await test('entity slugs: the whole query, aliases, a house name alone, a glossary term; not a name among other words', () => {
  assert.deepEqual(entitySlugCandidates('quiet luxury'), ['quiet-luxury'])
  assert.ok(entitySlugCandidates('margiela').includes('maison-margiela'))
  assert.ok(entitySlugCandidates('YSL').includes('saint-laurent'))
  assert.ok(entitySlugCandidates('Dolce & Gabbana').includes('dolce-gabbana'))
  assert.ok(entitySlugCandidates('香奈儿').includes('chanel'))
  assert.ok(entitySlugCandidates('打版').includes('pattern-cutting'))
  assert.deepEqual(entitySlugCandidates('马吉拉 从哪里开始'), [])
  assert.ok(!entitySlugCandidates('prada bag review').includes('prada'))
  const found = [{ slug: 'margiela', type: 'ref', name: 'Margiela', count: 2 }, { slug: 'maison-margiela', type: 'house', name: 'Maison Margiela', count: 1881 }]
  assert.equal(pickQueryEntity(entitySlugCandidates('margiela'), found)?.slug, 'maison-margiela')
})

await test('duplicates: same channel + title, or same title + length across channels; the better channel stays in place', () => {
  const a = card('a', 'c1', { title: 'Quiet Luxury | Diseño atemporal', dur: 34, band: 1 })
  const b = card('b', 'c2', { title: 'Something else' })
  const a2 = card('a2', 'c1', { title: 'Quiet luxury — diseño atemporal!', dur: 35, band: 1 })
  const re = card('re', 'c3', { title: 'Quiet Luxury | Diseño atemporal', dur: 35, band: 0 })
  assert.equal(ids(collapseDuplicates([a, b, a2, re])), 're b')
  // a short generic title is not a cross-channel duplicate
  assert.equal(ids(collapseDuplicates([card('x', 'c1', { title: 'Vlog', dur: 60 }), card('y', 'c2', { title: 'Vlog', dur: 60 })])), 'x y')
})

await test('head: at most 2 per channel in the first 12, never back to back, holds wait for their lead', () => {
  const list = [card('1', 'A'), card('2', 'A'), card('3', 'A'), card('4', 'B'), card('5', 'B'), card('6', 'C')]
  const out = composeHead(list, { first: 12, perChannel: 2 })
  assert.equal(ids(out), '1 4 2 5 6 3')
  for (let i = 1; i < 5; i++) assert.notEqual(out[i].channel_id, out[i - 1].channel_id)
  const clip = (id, ch) => card(id, ch, { dur: 20, fmt: 'campaign' })
  const held = composeHead([clip('k1', 'K'), clip('k2', 'L'), card('s1', 'S'), card('s2', 'T'), card('s3', 'U')], { holds: [{ held: (v) => v.duration_sec < 60, lead: 2 }] })
  assert.equal(ids(held), 's1 s2 k1 k2 s3')
  // nothing else left: the rules give way instead of dropping videos
  assert.equal(composeHead([card('1', 'A'), card('2', 'A'), card('3', 'A')]).length, 3)
  // deterministic (paging slices the same order every time)
  assert.equal(ids(composeHead(list)), ids(composeHead(list)))
})

await test('re-rank: entity tag + name, fashion relevance, featured band and length lift a video over a short keyword hit', () => {
  const short = card('skin', 'D', { title: 'Quiet Luxury Skin', dur: 156, tier: 'Y', fr: 2 })
  const deep = card('cassie', 'E', { title: 'The quiet luxury trend that crashed the luxury market', dur: 804, fr: 3, band: 0 })
  const filler = Array.from({ length: 6 }, (_, i) => card(`f${i}`, `F${i}`, { dur: 200, fr: 1 }))
  const named = titleNamesEntity('quiet luxury', 'style')
  const out = rerankWindow([short, ...filler, deep], { tagged: new Set(['cassie']), named })
  assert.equal(out[0].video_id, 'cassie')
  assert.ok(named('BEST QUIET LUXURY JEWELRY') && !named('luxury pret'))
  assert.ok(titleNamesEntity('Maison Margiela', 'house')('Margiela Artisanal 2024'))
})

await test('arrange: concept query holds brand clips behind 6; a fashion name holds beauty videos; MAC keeps its beauty channels', () => {
  const clip = card('clip', 'AD', { title: 'Quiet Luxury | campaign', dur: 34, fmt: 'campaign', band: 0, fr: 3 })
  const beauty = card('beauty', 'DERM', { title: 'Quiet Luxury Skin', dur: 300, tier: 'Y', fr: 3, band: 0 })
  const rest = Array.from({ length: 8 }, (_, i) => card(`r${i}`, `R${i}`))
  const out = arrangeResults([clip, beauty, ...rest], { concept: true, entity: { type: 'style', name: 'quiet luxury' } })
  assert.ok(out.findIndex((x) => x.video_id === 'clip') >= 6)
  assert.ok(out.findIndex((x) => x.video_id === 'beauty') >= 6)
  assert.equal(holdBeautyFor({ type: 'house', name: 'Prada' }, [card('a', 'A', { tier: 'Y' })]), true)
  assert.equal(holdBeautyFor({ type: 'house', name: 'MAC' }, [card('a', 'A', { tier: 'I' }), card('b', 'B', { tier: 'Y' })]), false)
  assert.equal(holdBeautyFor(null, [card('a', 'A', { tier: 'Y' })]), false)
})

await test('Shorts row: every word of the query in the title, the phrase, or the entity tag', () => {
  assert.equal(shortMatches('quiet luxury', 'Quiet luxury speaks in soft neutrals', false), true)
  assert.equal(shortMatches('quiet luxury', 'Ishq Loading | Luxury Pret Collection', false), false)
  assert.equal(shortMatches('quiet luxury', 'Extravagant details on delicate fabrics', true), true)
  assert.equal(shortMatches('Hermès', 'HERMES birkin unboxing', false), true)
  assert.equal(shortMatches('香奈儿', '香奈儿 2026 春夏', false), true)
})

await test('entity Top: round-robin over the explaining formats, archive uploads after current, clips after everything', () => {
  const row = (id, fmt, o = {}) => ({ video_id: id, channel_id: o.ch ?? id, content_type: fmt, band_rank: o.band ?? 1, published_at: o.at ?? '2026-10-01T00:00:00Z', duration_sec: o.dur ?? 600, is_short: 0, named: o.named ?? 1, archival: o.arch ?? 0 })
  const cands = [
    row('camp1', 'campaign', { dur: 30 }),
    row('camp2', 'campaign', { dur: 40 }),
    row('run-old', 'runway', { arch: 1, at: '2026-11-01T00:00:00Z' }),
    row('run-new', 'runway', { at: '2026-09-01T00:00:00Z' }),
    row('rev', 'review'),
    row('doc', 'documentary'),
    row('haul', 'haul'),
    row('int', 'interview'),
    { ...row('short', 'other'), is_short: 1 },
  ]
  const { long, shorts, formats } = orderEntityCands(cands, { sort: 'top', now: Date.parse('2026-11-15') })
  assert.equal(ids(long), 'run-new rev doc int run-old haul camp1 camp2')
  assert.equal(ids(shorts), 'short')
  assert.deepEqual(formats[0], ['campaign', 2])
  assert.equal(ids(orderEntityCands(cands, { sort: 'new' }).long), 'run-old camp1 camp2 doc haul int rev run-new')
  assert.equal(ids(orderEntityCands(cands, { sort: 'top', fmt: 'runway' }).long), 'run-new run-old')
})

await test('related names: shared videos ÷ √size, at least 2 shared, allowed types only', () => {
  const rows = [
    { slug: 'louis-vuitton', type: 'house', name: 'Louis Vuitton', count: 7204, n: 65 },
    { slug: 'miuccia-prada', type: 'designer', name: 'Miuccia Prada', count: 618, n: 43 },
    { slug: 'raf-simons', type: 'designer', name: 'Raf Simons', count: 726, n: 23 },
    { slug: 'handbag', type: 'item', name: 'handbag', count: 5172, n: 36 },
    { slug: 'once', type: 'person', name: 'Once', count: 3, n: 1 },
  ]
  assert.deepEqual(rankRelated(rows, { types: ['house', 'designer', 'person'], max: 5 }).map((r) => r.slug), ['miuccia-prada', 'raf-simons', 'louis-vuitton'])
  assert.deepEqual(rankTopics(rows, { skip: new Set(['miuccia-prada']), max: 2 }).map((r) => r.slug), ['louis-vuitton', 'raf-simons'])
})

await test('related names (2026-11-29): the designers of the newest videos join the sample, the past ones stay', () => {
  // Chanel on the local copy: the sample (300 links in key order) and its 150 newest long videos
  const row = (slug, type, count, n) => ({ slug, type, name: slug, count, n })
  const sample = [row('virginie-viard', 'designer', 372, 12), row('louis-vuitton', 'house', 7204, 41), row('karl-lagerfeld', 'designer', 1443, 18), row('hermes', 'house', 4091, 28), row('dior', 'house', 13381, 45)]
  const newest = [row('matthieu-blazy', 'designer', 234, 16), row('prada', 'house', 4324, 22), row('fw26', 'season', 3907, 19), row('karl-lagerfeld', 'designer', 1443, 3), row('virginie-viard', 'designer', 372, 1), row('gracie-abrams', 'person', 38, 4)]
  const merged = withRecentDesigners(sample, newest, 2)
  assert.deepEqual(rankRelated(merged, { types: ['house', 'designer', 'person', 'season'], max: 5 }).map((r) => r.slug), ['matthieu-blazy', 'virginie-viard', 'louis-vuitton', 'karl-lagerfeld', 'hermes'])
  assert.equal(merged.find((r) => r.slug === 'matthieu-blazy').n, 32, 'counted per 300 links')
  assert.equal(merged.find((r) => r.slug === 'karl-lagerfeld').n, 18, 'the larger of the two counts')
  assert.equal(merged.find((r) => r.slug === 'prada'), undefined, 'houses, seasons and people of the newest are not added')
  assert.equal(merged.find((r) => r.slug === 'gracie-abrams'), undefined)
  assert.deepEqual(withRecentDesigners(sample, [], 2), sample)
})

await test('title globs and phrase match', () => {
  assert.deepEqual(titleGlobs('Maison Margiela', 'house'), ['*[^a-z0-9]maison margiela[^a-z0-9]*', '*[^a-z0-9]margiela[^a-z0-9]*'])
  assert.deepEqual(titleGlobs('Hermès', 'house'), ['*[^a-z0-9]hermès[^a-z0-9]*', '*[^a-z0-9]hermes[^a-z0-9]*'])
  assert.equal(titlePhraseMatch('Comme des Garçons'), 'title : "Comme des Garçons"')
  assert.equal(titlePhraseMatch('川久保玲'), 'title : "川 久 保 玲"')
  assert.equal(titlePhraseMatch('"'), null)
})

await test('title globs stay inside D1\'s 50-byte pattern limit', () => {
  // 33 bytes of name + 20 of pattern = 53: D1 would refuse the whole query, so the needle is left out
  assert.deepEqual(titleGlobs('Mercedes-Benz Fashion Week Madrid', 'event'), [])
  // a house or person keeps its distinctive word
  assert.deepEqual(titleGlobs('Mercedes-Benz Fashion Week Madrid', 'house'), ['*[^a-z0-9]mercedes[^a-z0-9]*'])
  // bytes, not characters: 11 CJK characters are 33 bytes
  assert.deepEqual(titleGlobs('東京ファッションウィーク', 'event'), [])
  for (const name of ['Maison Margiela', 'Comme des Garçons Homme Plus', 'Jean-Charles de Castelbajac', 'Central Saint Martins MA Fashion'])
    for (const g of titleGlobs(name, 'house')) assert.ok(fitsD1Pattern(g), g)
  assert.equal(fitsD1Pattern('x'.repeat(50)), true)
  assert.equal(fitsD1Pattern('x'.repeat(51)), false)
  assert.equal(fitsD1Pattern('é'.repeat(26)), false)
})

await test('guide lists: ids parsed (≤ 12, valid, distinct), titles cleaned', () => {
  assert.deepEqual(parseIdList('dQw4w9WgXcQ,bad,dQw4w9WgXcQ, -82YEjuzRLk'), ['dQw4w9WgXcQ', '-82YEjuzRLk'])
  assert.equal(parseIdList(Array.from({ length: 20 }, (_, i) => `abcdefghij${String.fromCharCode(65 + i)}`).join(',')).length, 12)
  assert.deepEqual(parseIdList(''), [])
  assert.equal(cleanTitle('  Miuccia‮ Prada <b>five</b>\n reads '), 'Miuccia Prada bfive/b reads')
  assert.equal([...cleanTitle('x'.repeat(300))].length, 120)
})

await test('late semantic results: over the floor, not on the page, never throws', async () => {
  const hits = [
    { id: 'a', score: 0.71 },
    { id: 'b', score: 0.66 },
    { id: 'c', score: 0.52 },
    { id: 'd', score: 0.6 },
  ]
  const deps = (o = {}) => ({
    vector: async () => o.vector ?? { v: [0.1, 0.2], state: 'ok' },
    query: async () => {
      if (o.queryFails) throw new Error('vectorize')
      return hits
    },
    shown: async () => ['b'],
    floor: 0.55,
    limit: 12,
  })
  assert.deepEqual(await semanticHits(deps()), { state: 'ok', ids: ['a', 'd'] })
  assert.deepEqual(await semanticHits(deps({ vector: { v: null, state: 'timeout' } })), { state: 'timeout', ids: [] })
  assert.deepEqual(await semanticHits(deps({ vector: { v: null, state: 'cap' } })), { state: 'cap', ids: [] })
  assert.deepEqual(await semanticHits(deps({ queryFails: true })), { state: 'error', ids: [] })
  assert.deepEqual(await semanticHits({ ...deps(), shown: async () => ['a', 'b', 'd'] }), { state: 'empty', ids: [] })
  assert.deepEqual(await semanticHits({ ...deps(), vector: async () => { throw new Error('ai') } }), { state: 'error', ids: [] })
})

await test('guide links land on their shapes: "season by season" boards, year-range boards, minutes in every language', () => {
  assert.equal(decideShape(parseQuestion('Prada shows season by season'), 'house'), 'board')
  assert.equal(decideShape(parseQuestion('Prada 每一季的秀'), 'house'), 'board')
  assert.equal(decideShape(parseQuestion('Los desfiles de Prada, temporada por temporada (2023–2026)'), 'house'), 'board')
  assert.equal(decideShape(parseQuestion("I'm getting into Prada, where do I start?"), 'house'), 'path')
  for (const q of ['Patronaje desde cero, 30 minutos al día', 'Schnittkonstruktion für Anfänger, 30 Minuten am Tag', 'Modellistica da zero, 30 minuti al giorno', 'パターンを一から、1日30分', '패턴 기초, 하루 30분', 'قص الباترون من الصفر، 30 دقيقة يوميًا', 'Pattern cutting from zero, 30 mins a day']) {
    const p = parseQuestion(q)
    assert.equal(p.minutes, 30, q)
    assert.equal(decideShape(p, null), 'syllabus', q)
  }
})

// ---------------------------------------------------------------- sort and filters (?sort= ?date= ?len=)

await test('mode: URL parameters parse, anything unknown falls back to the default without an error', () => {
  assert.deepEqual(parseSearchMode({}), DEFAULT_MODE)
  assert.deepEqual(parseSearchMode({ sort: 'new', date: 'week', len: '4-20' }), { sort: 'new', date: 'week', len: '4-20' })
  assert.deepEqual(parseSearchMode({ sort: ' NEW ', date: 'Month', len: 'OVER20' }), { sort: 'new', date: 'month', len: 'over20' })
  assert.deepEqual(parseSearchMode({ sort: 'relevance', date: 'year', len: 'under4' }), { sort: 'relevance', date: 'year', len: 'under4' })
  // never a sort on YouTube's counts, and nothing made up is accepted
  for (const sort of ['views', 'view_count', 'popular', 'likes', 'old', 'oldest', '', null, undefined, '<script>'])
    assert.equal(parseSearchMode({ sort }).sort, 'relevance', String(sort))
  for (const date of ['today', 'hour', '7d', 'week ', 'decade', '', null, {}]) assert.equal(parseSearchMode({ date }).date, date === 'week ' ? 'week' : 'any', String(date))
  for (const len of ['short', 'long', 'medium', '4_20', '4–20', '20', '', null]) assert.equal(parseSearchMode({ len }).len, 'any', String(len))
  assert.equal(isDefaultMode(parseSearchMode({ sort: 'bogus', date: 'bogus', len: 'bogus' })), true)
  assert.equal(hasFilter({ sort: 'new', date: 'any', len: 'any' }), false)
  assert.equal(hasFilter({ sort: 'relevance', date: 'any', len: 'over20' }), true)
})

await test('mode: cache key part is empty for the default (old keys stay valid) and distinct otherwise', () => {
  assert.equal(modeKey(DEFAULT_MODE), '')
  const keys = new Set()
  for (const sort of ['relevance', 'new']) for (const date of ['any', 'week', 'month', 'year']) for (const len of ['any', 'under4', '4-20', 'over20']) keys.add(modeKey({ sort, date, len }))
  assert.equal(keys.size, 32)
  assert.equal(modeKey({ sort: 'new', date: 'any', len: 'any' }), 'new.any.any')
})

await test('mode: links keep the query, tier and channel, drop the page, and leave defaults out of the URL', () => {
  assert.equal(searchHref({ q: 'dior' }, DEFAULT_MODE), '/search?q=dior')
  assert.equal(searchHref({ q: 'dior new look', tier: 'P', handle: '@dior' }, { sort: 'new', date: 'week', len: '4-20' }), '/search?q=dior+new+look&tier=P&channel=%40dior&sort=new&date=week&len=4-20')
  assert.equal(searchHref({ q: '香奈儿 & co' }, { sort: 'relevance', date: 'year', len: 'any' }), '/search?q=%E9%A6%99%E5%A5%88%E5%84%BF+%26+co&date=year')
  const u = new URL(searchHref({ q: 'a"b<c>' }, { sort: 'new', date: 'any', len: 'over20' }), 'https://x')
  assert.equal(u.searchParams.get('q'), 'a"b<c>')
  assert.deepEqual(parseSearchMode(Object.fromEntries(u.searchParams)), { sort: 'new', date: 'any', len: 'over20' })
})

await test('mode: upload-date bounds are rolling days in the stored format; length buckets are YouTube\'s', () => {
  const now = Date.parse('2026-11-19T15:30:45.123Z')
  assert.equal(sinceIso('any', now), null)
  assert.equal(sinceIso('week', now), '2026-11-12T15:30:45Z')
  assert.equal(sinceIso('month', now), '2026-10-20T15:30:45Z')
  assert.equal(sinceIso('year', now), '2025-11-19T15:30:45Z')
  assert.equal(sinceDayNum('2026-11-12T15:30:45Z'), 20261112)
  const at = (sec) => ['under4', '4-20', 'over20'].filter((l) => fitsLen(sec, l))
  assert.deepEqual(at(1), ['under4'])
  assert.deepEqual(at(239), ['under4'])
  assert.deepEqual(at(240), ['4-20'])
  assert.deepEqual(at(1200), ['4-20'])
  assert.deepEqual(at(1201), ['over20'])
  assert.deepEqual(at(36000), ['over20'])
  // no known length (a live stream, a missing value): no length filter keeps it; "any" keeps everything
  for (const sec of [null, undefined, 0]) {
    assert.deepEqual(at(sec), [], String(sec))
    assert.equal(fitsLen(sec, 'any'), true)
  }
  assert.deepEqual(lenRange('under4'), [1, 239])
  assert.equal(lenRange('any'), undefined)
  const v = { published_at: '2026-11-15T00:00:00Z', duration_sec: 900 }
  assert.equal(fitsFilters(v, sinceIso('week', now), '4-20'), true)
  assert.equal(fitsFilters(v, sinceIso('week', now), 'over20'), false)
  assert.equal(fitsFilters({ ...v, published_at: '2026-11-01T00:00:00Z' }, sinceIso('week', now), 'any'), false)
  assert.equal(fitsFilters({ ...v, published_at: null }, sinceIso('week', now), 'any'), false)
  assert.equal(fitsFilters({ ...v, published_at: null }, null, 'any'), true)
})

await test('newest: lists merge once each, newest first, ties by id (stable paging)', () => {
  const a = [{ video_id: 'b', published_at: '2026-11-10T00:00:00Z' }, { video_id: 'a', published_at: '2026-11-12T00:00:00Z' }]
  const b = [{ video_id: 'a', published_at: '2026-11-12T00:00:00Z', extra: 1 }, { video_id: 'c', published_at: '2026-11-10T00:00:00Z' }, { video_id: 'd', published_at: null }]
  assert.deepEqual(mergeNewest(a, b).map((x) => x.video_id), ['a', 'b', 'c', 'd'])
  assert.equal(mergeNewest(a, b)[0].extra, undefined) // the first copy is kept
  assert.deepEqual(mergeNewest(b, a).map((x) => x.video_id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(mergeNewest([], []), [])
})

await test('walk: packs to arrays and back unchanged; filters by date, length, tier and channel; says what it covers', () => {
  const rows = [
    { video_id: 'AAAAAAAAAA1', rid: '4312142174008', published_at: '2026-11-18T10:00:00Z', duration_sec: 600, tier: 'P', channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa' },
    { video_id: 'BBBBBBBBBB-', rid: '9223372036854775807', published_at: '2026-11-10T08:00:00Z', duration_sec: null, tier: null, channel_id: 'UCbbbbbbbbbbbbbbbbbbbbbb' },
    { video_id: 'CCCCCCCCC_2', rid: '17', published_at: '2026-10-25T23:59:59Z', duration_sec: 1500, tier: 'A', channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa' },
  ]
  const w = { at: 1, from: '2026-10-18T00:00:00Z', rows }
  const packed = packWalk(w)
  assert.equal(packed.chans.length, 2)
  assert.ok(JSON.stringify(packed).length < JSON.stringify(w).length)
  assert.deepEqual(unpackWalk(JSON.parse(JSON.stringify(packed))), w)
  // a bad id or rowid is left out instead of shifting the others
  const bad = unpackWalk(packWalk({ ...w, rows: [...rows, { ...rows[0], video_id: 'short' }, { ...rows[0], video_id: 'DDDDDDDDDDD', rid: '1e9' }] }))
  assert.deepEqual(bad.rows.map((r) => r.video_id), rows.map((r) => r.video_id))
  for (const x of [null, {}, { ...packed, v: 2 }, { ...packed, ids: packed.ids.slice(1) }, { ...packed, t: [] }, 'x']) assert.equal(unpackWalk(x), null)

  const now = Date.parse('2026-11-19T12:00:00Z')
  const pick = (o) => walkPick(w, { since: null, len: 'any', ...o }).map((r) => r.video_id)
  assert.deepEqual(pick({}), ['AAAAAAAAAA1', 'BBBBBBBBBB-', 'CCCCCCCCC_2'])
  assert.deepEqual(pick({ since: sinceIso('week', now) }), ['AAAAAAAAAA1'])
  assert.deepEqual(pick({ since: sinceIso('month', now) }), ['AAAAAAAAAA1', 'BBBBBBBBBB-', 'CCCCCCCCC_2'])
  assert.deepEqual(pick({ len: 'over20' }), ['CCCCCCCCC_2'])
  assert.deepEqual(pick({ len: '4-20' }), ['AAAAAAAAAA1'])
  assert.deepEqual(pick({ tier: 'P' }), ['AAAAAAAAAA1'])
  assert.deepEqual(pick({ channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa' }), ['AAAAAAAAAA1', 'CCCCCCCCC_2'])
  assert.equal(walkCovers(w, sinceIso('week', now)), true)
  assert.equal(walkCovers(w, sinceIso('month', now)), true) // 10-20 >= 10-18
  assert.equal(walkCovers(w, sinceIso('year', now)), false)
  assert.equal(walkCovers(w, null), false) // "any time" is never covered by a month of uploads
  assert.equal(walkCovers({ ...w, from: '' }, sinceIso('week', now)), false)
})

await test('tier walk: packs to arrays and back unchanged; a large tier is a mark without rows; bad values are refused', () => {
  const rows = [
    { video_id: 'AAAAAAAAAA1', rid: '4312142174008', short: false },
    { video_id: 'BBBBBBBBBB-', rid: '9223372036854775807', short: true },
    { video_id: 'CCCCCCCCC_2', rid: '17', short: false },
  ]
  const w = { at: 5, big: false, rows }
  const packed = packTierWalk(w)
  assert.ok(JSON.stringify(packed).length < JSON.stringify(w).length)
  assert.deepEqual(unpackTierWalk(JSON.parse(JSON.stringify(packed))), w)
  assert.deepEqual(unpackTierWalk(packTierWalk({ at: 6, big: true, rows: [] })), { at: 6, big: true, rows: [] })
  // a bad id or rowid is left out instead of shifting the others
  const bad = unpackTierWalk(packTierWalk({ ...w, rows: [...rows, { video_id: 'short', rid: '1', short: false }, { video_id: 'DDDDDDDDDDD', rid: '1e9', short: false }] }))
  assert.deepEqual(bad.rows, rows)
  for (const x of [null, {}, { ...packed, v: 2 }, { ...packed, ids: packed.ids.slice(1) }, { ...packed, s: '01' }, 'x']) assert.equal(unpackTierWalk(x), null)
})

await test('walk: rowids are the FTS rowids the exporter writes (blake2b of the id)', () => {
  // the local copy's video_fts: rowid 4312142174008 holds LbZzU3-sp1c (pipeline/export_d1.py fts_rowid)
  assert.equal(ftsRowid('LbZzU3-sp1c'), '4312142174008')
})

await test('seasons: the whole query as a season names its page, in any spelling', () => {
  assert.ok(entitySlugCandidates('AW24').includes('fw24'))
  assert.ok(entitySlugCandidates('Fall/Winter 2024').includes('fw24'))
  assert.ok(entitySlugCandidates('2024秋冬').includes('fw24'))
  assert.ok(!entitySlugCandidates('Chanel FW24').includes('fw24'), 'a house and a season: seasonCard decides')
  assert.deepEqual(seasonCard('Chanel FW24 runway'), { slug: 'fw24', house: true, nameSlugs: [] })
  assert.deepEqual(seasonCard('Prada fall 2023 menswear'), { slug: 'fw23', house: true, nameSlugs: [] })
  assert.deepEqual(seasonCard('Raf Simons FW24').nameSlugs, ['raf-simons'])
  assert.equal(seasonCard('FW24'), null, 'nothing but the season: entitySlugCandidates has it')
  assert.equal(seasonCard('Balenciaga couture 2024'), null, 'two pages')
})

await test('seasons: the window puts the query season first and keeps the others after it', () => {
  // the SS24 and FW18 shows lead the fused window (as the meaning search brings them for "Chanel FW24 runway")
  const list = [
    card('ss24', 'c1', { title: 'Chanel | Spring Summer 2024 | Full Show', fmt: 'runway', fr: 3, band: 0 }),
    card('fw18', 'c2', { title: 'Fall-Winter 2018/19 Ready-to-Wear Show – CHANEL Shows', fmt: 'runway', fr: 3, band: 0 }),
    card('none', 'c3', { title: 'Analyzing Paris Fashion Week: 40+ Brands', fmt: 'runway', fr: 3 }),
    { ...card('fw24', 'c4', { title: 'CHANEL Fall-Winter 2024/25 Ready-to-Wear Show', fmt: 'runway', fr: 3, band: 0 }) },
    { ...card('label', 'c5', { title: 'Impressions of the show — CHANEL', fmt: 'campaign', fr: 3 }), facts: 'Chanel; FW24' },
    { ...card('other', 'c6', { title: 'ALAINPAUL | Fall Winter 2024/2025 | Paris Fashion Week', fmt: 'runway', fr: 3 }) },
  ]
  const order = arrangeResults(list, { concept: true, entity: { type: 'season', name: 'FW24' }, signals: searchSignals('Chanel FW24 runway', { type: 'season', name: 'FW24' }, new Set()) }).map((v) => v.video_id)
  assert.deepEqual(order.slice(0, 3), ['fw24', 'label', 'other'], 'FW24 first, the Chanel ones before ALAINPAUL')
  assert.deepEqual([...order.slice(3)].sort(), ['fw18', 'none', 'ss24'], 'the other seasons are kept, after the season')
  const plain = arrangeResults(list, { concept: true, entity: null, signals: searchSignals('chanel runway', null, new Set()) }).map((v) => v.video_id)
  assert.equal(plain[0], 'ss24', 'no season in the query: the order as before')
})

await test('seasons: a query that only contains a year is not a season query', () => {
  const sig = searchSignals('chanel 2024', { type: 'house', name: 'Chanel' }, new Set(['a']))
  assert.equal(sig.season, undefined)
  assert.equal(sig.runway, undefined)
  assert.equal(sig.named('Chanel Cruise 2024'), true)
})

await test('seasons: the Shorts row takes a Short of the season, with the other words', () => {
  assert.equal(shortMatches('Chanel FW24 runway', 'Chanel Fall-Winter 2024/25 show', false), true, 'runway is not needed')
  assert.equal(shortMatches('Chanel FW24', 'Chanel backstage', false, 'Chanel; FW24'), true, 'the label says FW24')
  assert.equal(shortMatches('Chanel FW24', 'Chanel Spring Summer 2024', false, 'Chanel; FW24'), false, 'the title says another season')
  assert.equal(shortMatches('Chanel FW24', 'Dior Fall 2024', false), false, 'Chanel is still needed')
  assert.equal(shortMatches('AW24', 'Paris 24AW best looks', false), true)
})

await test('seasons: the labels read for the order are not kept', () => {
  assert.deepEqual(withoutFacts({ video_id: 'a', facts: 'Chanel; FW24' }), { video_id: 'a' })
  const v = { video_id: 'b' }
  assert.equal(withoutFacts(v), v)
})

await test('reader: the query script counts as a language the reader reads', () => {
  assert.deepEqual(queryLangs('chanel'), [])
  assert.deepEqual(queryLangs('코디'), ['ko'])
  assert.deepEqual(queryLangs('古着 コーデ'), ['ja'])
  assert.deepEqual(queryLangs('穿搭'), ['zh', 'ja'])
  assert.deepEqual(queryLangs('عباية'), ['ar'])
  assert.deepEqual(queryLangs('Chanel 샤넬'), ['ko'])
})

await test('reader: titleHasQuery is the whole query as written, two words or more', () => {
  assert.equal(titleHasQuery('Uncovering by PONY X Dior (With subs)', 'uncovering by pony x dior'), true)
  assert.equal(titleHasQuery('Dior Haute Joaillerie', 'dior'), false, 'one word is every Dior video')
  assert.equal(titleHasQuery('香奈儿2024秋冬大秀', '香奈儿'), true, 'CJK: two characters or more')
  assert.equal(titleHasQuery('Chanel Cruise', 'chanel couture'), false)
})

await test('reader: a video the reader may not follow loses LANG_PENALTY, unless it is the query or the named channel', () => {
  const r = { lang: 'en', also: [], query: 'chanel', names: ['chanel', 'Chanel'] }
  assert.equal(readerTerm({ title: 'x', channel_language: 'es' }, r), -LANG_PENALTY)
  assert.equal(readerTerm({ title: 'x', channel_language: 'en' }, r), 0)
  assert.equal(readerTerm({ title: 'x', channel_language: 'multi' }, r), 0)
  assert.equal(readerTerm({ title: 'x', channel_language: null }, r), 0, 'unknown counts as readable (as on home)')
  assert.equal(readerTerm({ title: 'x', channel_language: 'fr', channel_name: 'CHANEL' }, r), 0, "the name's own channel")
  assert.equal(readerTerm({ title: 'x', channel_language: 'es' }, { ...r, lang: 'es' }), 0, 'a Spanish reader')
  assert.equal(readerTerm({ title: 'x', channel_language: 'en' }, { ...r, lang: 'es' }), -LANG_NOT_OWN, 'for a Spanish reader English comes after Spanish')
  assert.equal(readerTerm({ title: 'x', channel_language: 'fr' }, { ...r, lang: 'es' }), -LANG_PENALTY, '… and before French')
  assert.equal(readerTerm({ title: 'x', channel_language: 'zh-Hant' }, { ...r, lang: 'zh' }), 0, 'zh and zh-Hant read zh')
  assert.equal(readerTerm({ title: 'x', channel_language: 'ko' }, { ...r, also: ['ko'] }), 0, 'a Korean query keeps Korean videos')
  assert.equal(readerTerm({ title: 'x', channel_language: 'en' }, { ...r, also: ['ko'] }), -LANG_NOT_OWN, '… and English comes second')
  assert.equal(readerTerm({ title: 'x', channel_language: 'multi' }, r), 0, 'multi is an English reader\'s own')
  assert.equal(readerTerm({ title: 'Uncovering by PONY X Dior', channel_language: 'ko' }, { ...r, query: 'uncovering by pony x dior' }), 0, 'the exact title leads')
})

// "dior" on the local copy, English interface, 2026-11-26: id, nl, zh and ko videos in the first 12
const lang = (id, ch, l, o = {}) => ({ ...card(id, ch, o), channel_language: l, channel_name: o.name ?? `ch ${ch}` })
const DIOR = [
  lang('m1', 'c1', 'multi'), lang('id', 'c2', 'id'), lang('m2', 'c3', 'multi'), lang('nl', 'c4', 'nl'), lang('e1', 'c5', 'en'), lang('e2', 'c6', 'en'),
  lang('e3', 'c7', 'en'), lang('e4', 'c8', 'en'), lang('zh', 'c9', 'zh'), lang('e5', 'c10', 'en'), lang('e6', 'c11', 'en'), lang('ko', 'c12', 'ko'),
  ...Array.from({ length: 30 }, (_, i) => lang(`t${i}`, `d${i}`, i % 3 ? 'en' : 'fr')),
]
const EN = { lang: 'en', also: [], query: 'dior', names: ['dior', 'Dior'] }

await test('reader: the soft prior moves other languages down a few places, keeps everything, and is deterministic', () => {
  const p = prepareWindow(DIOR, { concept: false, entity: { type: 'house', name: 'Dior' } })
  const none = composeWindow(p).map((v) => v.video_id)
  assert.deepEqual(none, composeWindow(p).map((v) => v.video_id), 'same input, same order')
  const en = composeWindow(p, EN).map((v) => v.video_id)
  assert.deepEqual([...en].sort(), [...none].sort(), 'nothing dropped')
  assert.deepEqual(en.slice(0, 8).filter((id) => ['id', 'nl', 'zh', 'ko'].includes(id)), [], 'the first 8 are readable')
  assert.ok(en.indexOf('id') < 16, 'moved down, still on the first page')
  assert.deepEqual(composeWindow(p, { ...EN, lang: 'nl' }).indexOf('nl') < en.indexOf('nl'), true, 'a Dutch reader keeps it higher')
  // a clearly better match in another language still leads
  const strong = [lang('ko1', 'k', 'ko', { title: 'Dior exact', fr: 3, band: 0 }), ...DIOR.slice(4, 10).map((v) => ({ ...v, fashion_relevance: 1, duration_sec: 50, content_type: 'review' }))]
  assert.equal(composeWindow(prepareWindow(strong, { concept: false, entity: null }), EN)[0].video_id, 'ko1', 'its score is more than LANG_PENALTY above the rest')
})

await test('reader: readerPage slices the reader order and adds the keyword hits past the window', () => {
  const p = prepareWindow(DIOR.slice(0, 20), { concept: false, entity: null })
  const w = { ...p, start: 12, size: 12, fill: [lang('f1', 'x', 'en'), lang('f2', 'y', 'en'), lang('f3', 'z', 'en'), lang('f4', 'z2', 'en')] }
  const en = readerPage(w, EN)
  assert.equal(en.length, 12)
  assert.deepEqual(en.slice(8).map((v) => v.video_id), ['f1', 'f2', 'f3', 'f4'], 'the window has 20: 8 of it, then the fill')
  const p1 = readerPage({ ...w, start: 0 }, EN).map((v) => v.video_id)
  const p2 = readerPage({ ...w, start: 12 }, EN).slice(0, 8).map((v) => v.video_id)
  assert.deepEqual([...p1, ...p2].sort(), DIOR.slice(0, 20).map((v) => v.video_id).sort(), 'the pages of one reader cover the window once')
  assert.deepEqual(readerPage({ ...w, start: 0 }).map((v) => v.video_id), composeWindow(p).slice(0, 12).map((v) => v.video_id), 'no reader: the old order')
})

await test('reader: a window of cards without a language (a value stored before) keeps its order for every reader', () => {
  const old = DIOR.map(({ channel_language: _l, ...v }) => v)
  const p = prepareWindow(old, { concept: false, entity: null })
  assert.deepEqual(composeWindow(p, EN).map((v) => v.video_id), composeWindow(p).map((v) => v.video_id))
  assert.deepEqual(arrangeResults(old, { concept: false, entity: null }).map((v) => v.video_id), composeWindow(p).map((v) => v.video_id), 'arrangeResults is prepare + compose')
})

// a bare house or designer name (2026-11-29): no title exemption from the language prior, and a mild age prior
const NOW = Date.parse('2026-11-29T12:00:00Z')
const yearsAgo = (y) => new Date(NOW - y * 365.25 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')

await test('bare name: a house or designer the whole query names, without a digit or a season', () => {
  const house = { type: 'house', name: 'Bottega Veneta' }
  assert.equal(bareName('Bottega Veneta', house), true)
  assert.equal(bareName('dior', { type: 'house', name: 'Dior' }), true)
  assert.equal(bareName('Phoebe Philo', { type: 'designer', name: 'Phoebe Philo' }), true)
  // a season page found through a house, a year, a season's spelling, other kinds of names, nothing resolved
  assert.equal(bareName('Chanel FW24', { type: 'season', name: 'FW24', seasonVia: true }), false)
  assert.equal(bareName('Dior 1997', house), false)
  assert.equal(bareName('Rick Owens 90s', house), false)
  assert.equal(bareName('Chanel fall winter', { type: 'house', name: 'Chanel', seasonVia: true }), false)
  for (const type of ['person', 'style', 'item', 'technique', 'event', 'season']) assert.equal(bareName('quiet luxury', { type, name: 'quiet luxury' }), false, type)
  assert.equal(bareName('Dior 1997 couture', null), false)
  assert.equal(bareName('dior', undefined), false)
  // the search route's reader: as before, plus bare
  assert.deepEqual(searchReader('en', 'Bottega Veneta', house, NOW), { lang: 'en', also: [], query: 'Bottega Veneta', names: ['Bottega Veneta', 'Bottega Veneta'], bare: true, now: NOW })
  assert.deepEqual(searchReader('ja', 'シャネル', null), { lang: 'ja', also: ['ja'], query: 'シャネル', names: ['シャネル'], bare: false })
})

await test('bare name: a title carrying the name keeps no place in another language; the named channel still does', () => {
  const plain = searchReader('en', 'Bottega Veneta', { type: 'house', name: 'Bottega Veneta' })
  const titled = { title: 'Bottega Veneta : le défilé', channel_language: 'fr', channel_name: 'ELLE' }
  assert.equal(readerTerm(titled, plain), -LANG_PENALTY, 'ELLE France leads no more')
  assert.equal(readerTerm(titled, { ...plain, bare: false }), 0, 'before 2026-11-29 (and any query that is more than a name)')
  assert.equal(readerTerm({ ...titled, channel_name: 'Bottega Veneta' }, plain), 0, "the house's own channel")
  assert.equal(readerTerm({ ...titled, channel_language: 'multi' }, plain), 0)
  // a typed-out title is not a bare name: it keeps its place
  const typed = searchReader('en', 'Bottega Veneta : le défilé', null)
  assert.equal(readerTerm(titled, typed), 0)
})

await test('bare name: ageTerm takes nothing for 3 years, then up to AGE_LOSS at 8 years', () => {
  assert.equal(ageTerm(yearsAgo(0.1), NOW), 0)
  assert.equal(ageTerm(yearsAgo(2.9), NOW), 0)
  assert.ok(Math.abs(ageTerm(yearsAgo(5.5), NOW) + AGE_LOSS / 2) < 0.001, 'half way')
  assert.equal(ageTerm(yearsAgo(8), NOW), -AGE_LOSS)
  assert.equal(ageTerm(yearsAgo(15), NOW), -AGE_LOSS)
  assert.equal(ageTerm(null, NOW), 0)
  assert.equal(ageTerm('not a date', NOW), 0)
  assert.ok(AGE_LOSS < LANG_PENALTY, 'milder than the language prior')
})

await test('bare name: an old clip goes behind recent videos of equal priors; other queries and no reader are unchanged', () => {
  // keyword rank: two 10-year-old clips first, then recent videos (the "dior" window of 2026-11-29 in small)
  const at = (id, ch, y) => ({ ...lang(id, ch, 'multi', { dur: 100 }), published_at: yearsAgo(y) })
  const w = [at('old1', 'a', 10.4), at('old2', 'b', 10.4), at('new1', 'c', 0.5), at('new2', 'd', 1.2), at('new3', 'e', 2), at('mid', 'f', 6)]
  const p = prepareWindow(w, { concept: false, entity: { type: 'house', name: 'Dior' } })
  const bare = searchReader('en', 'dior', { type: 'house', name: 'Dior' }, NOW)
  assert.deepEqual(ids(composeWindow(p)), 'old1 old2 new1 new2 new3 mid')
  assert.deepEqual(ids(composeWindow(p, { ...bare, bare: false })), 'old1 old2 new1 new2 new3 mid', 'not a bare name: as before')
  // 1/(1+i/8) for the keyword rank: old1 1 - 0.3, old2 0.89 - 0.3, new1 0.8, new2 0.73, new3 0.67, mid 0.62 - 0.18
  assert.deepEqual(ids(composeWindow(p, bare)), 'new1 new2 old1 new3 old2 mid')
  // the archive asked for: unchanged
  assert.deepEqual(ids(composeWindow(p, searchReader('en', 'Dior 1997 couture', null, NOW))), 'old1 old2 new1 new2 new3 mid')
  // the same order on every render of the same day (paging)
  assert.deepEqual(ids(composeWindow(p, { ...bare, now: NOW + 3_600_000 })), ids(composeWindow(p, bare)))
})

await test('bare name: withRecent gives the recent matches every other place from the top; a card in both keeps its place', () => {
  const c = (id) => ({ video_id: id })
  assert.equal(ids(withRecent([c('w1'), c('w2'), c('w3'), c('w4')], [c('r1'), c('w3'), c('r2')])), 'w1 r1 w2 w3 r2 w4')
  assert.equal(ids(withRecent([c('w1')], [c('r1'), c('r2'), c('r3')])), 'w1 r1 r2 r3')
  assert.equal(ids(withRecent([c('w1'), c('w2')], [])), 'w1 w2')
})

await test('bare name: the first places go to substance (3 minutes or more, a format that explains), from the card alone', () => {
  assert.equal(isSubstance(card('a', 'x', { fmt: 'runway', dur: 600 })), true)
  for (const fmt of ['documentary', 'interview', 'review', 'history', 'backstage', 'lecture', 'podcast', 'news']) assert.equal(isSubstance(card('a', 'x', { fmt, dur: 180 })), true, fmt)
  assert.equal(isSubstance(card('a', 'x', { fmt: 'runway', dur: 179 })), false, 'under 3 minutes')
  for (const fmt of ['tutorial', 'campaign', 'vlog', 'haul', 'grwm', 'lookbook', 'other']) assert.equal(isSubstance(card('a', 'x', { fmt, dur: 900 })), false, fmt)
  assert.equal(SUBSTANCE_LEAD, 3)
  // "dior" on 2026-11-29: a vlog and a 31-second "tutorial" clip ranked among the house's shows
  const at = (id, ch, o) => ({ ...lang(id, ch, 'multi', o), published_at: yearsAgo(1) })
  const w = [at('clip', 'a', { fmt: 'tutorial', dur: 31, fr: 3, band: 0 }), at('vlog', 'b', { fmt: 'vlog', dur: 700, fr: 3, band: 0 }), at('show', 'c', { fmt: 'runway', dur: 760 }), at('doc', 'd', { fmt: 'documentary', dur: 900 }), at('talk', 'e', { fmt: 'interview', dur: 1200 })]
  const p = prepareWindow(w, { concept: false, entity: { type: 'house', name: 'Dior' } })
  const bare = searchReader('en', 'dior', { type: 'house', name: 'Dior' }, NOW)
  assert.equal(ids(composeWindow(p, { ...bare, bare: false })), 'vlog show clip doc talk', 'not a bare name: as before')
  assert.equal(ids(composeWindow(p, bare)), 'show doc talk vlog clip')
  // fewer substantial videos than the lead: the others follow them
  const thin = prepareWindow(w.slice(0, 3), { concept: false, entity: { type: 'house', name: 'Dior' } })
  assert.equal(ids(composeWindow(thin, bare)), 'show vlog clip')
})

console.log(`search: ${n} checks passed`)
