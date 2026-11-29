// The search page's keyword match and entity with seasons (lib/db.ts searchMatch, search/data.ts resolveQueryEntity):
// the MATCH expressions run against a real FTS5 table (node:sqlite, the exporter's tokenizer). The Worker code is
// bundled with esbuild first, as src/access/access.test.mjs does. Run: node --test src/search/search-page.test.mjs
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const out = await build({
  stdin: {
    contents: ["export { searchMatch, ftsQuery } from '../lib/db.ts'", "export { resolveQueryEntity } from './data.ts'", "export { ftsSearch } from '../ai/retrieve.ts'", "export { missingPins, gateAnchors } from '../ai/answer.ts'"].join('\n'),
    resolveDir: here,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  logLevel: 'silent',
})
const M = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)

// the exporter's FTS table: CJK split per character, labels' names in summary_en
const db = new DatabaseSync(':memory:')
db.exec("CREATE VIRTUAL TABLE video_fts USING fts5(video_id UNINDEXED, title, description, summary_en, summary_zh, tokenize = 'unicode61 remove_diacritics 2')")
const cjk = (s) => s.replace(/([぀-ヿ㐀-鿿])/g, ' $1 ').replace(/\s+/g, ' ').trim()
const ROWS = [
  ['rtw', 'CHANEL Fall-Winter 2024/25 Ready-to-Wear Show', '', 'Chanel; FW24; Paris Fashion Week'],
  ['ss24', 'Chanel | Spring Summer 2024 | Full Show', '', 'Chanel; SS24'],
  ['aw', 'Chanel 24AW collection highlights', '', ''],
  ['loewe', cjk('LOEWE 2024秋冬女装系列'), '', 'Loewe; FW24'],
  ['fw18', 'Chanel runway FW18', '', 'Chanel; FW18'],
  ['label', 'Impressions of the show', '', 'Chanel; FW24'],
  ['autumn', 'Autumn/Winter 2024-2025 trends', '', ''],
  ['prada', 'Prada | Fall Winter 2023/2024 | Menswear', '', 'Prada; FW23'],
  ['couture', 'Balenciaga Haute Couture Fall 2024', '', 'Balenciaga; Couture FW24'],
  ['metgala', 'Balenciaga at the Met Gala 2024', '', 'Balenciaga'],
  ['ss25', 'Dior Spring-Summer 2025 Show', '', 'Dior; SS25'],
]
db.exec('CREATE TABLE videos (video_id TEXT PRIMARY KEY, title TEXT, facts TEXT, tier TEXT, channel_id TEXT, published_at TEXT, is_short INTEGER, channel_only INTEGER, band_rank INTEGER)')
const ins = db.prepare('INSERT INTO video_fts (video_id, title, description, summary_en, summary_zh) VALUES (?, ?, ?, ?, ?)')
const insV = db.prepare("INSERT INTO videos VALUES (?, ?, ?, 'P', 'UC1', '2024-03-05T00:00:00Z', 0, 0, 1)")
for (const [id, title, d, s] of ROWS) {
  ins.run(id, title, d, s, '')
  insV.run(id, title, s)
}
/** the local table as a D1 binding (?1-numbered parameters, as D1 takes them) */
const d1 = { prepare: (sql) => ({ bind: (...a) => ({ all: async () => ({ results: db.prepare(sql).all(...a) }) }) }) }
const ids = (query) =>
  db
    .prepare('SELECT video_id FROM video_fts WHERE video_fts MATCH ? ORDER BY rank')
    .all(M.searchMatch(query))
    .map((r) => r.video_id)
    .sort()

test('searchMatch: a query without a season is ftsQuery, unchanged', () => {
  for (const q of ['chanel', 'vintage denim', 'chanel 2024', 'summer 2025 street style', '古着 コーデ', 'met gala 2024']) assert.equal(M.searchMatch(q), M.ftsQuery(q), q)
})

test('searchMatch: the season in its spellings, the show words not required next to a name', () => {
  const m = M.searchMatch('Chanel FW24 runway')
  assert.match(m, /^"Chanel" AND \(/)
  assert.ok(!/runway/i.test(m), 'runway is not required')
  assert.match(M.searchMatch('Dior SS25'), /^"Dior" AND \(/, 'no prefix before a season that ends the query')
  assert.match(M.searchMatch('Prada fall 2023 menswear'), /^"Prada" AND "menswear"\* AND \(/, 'the last word keeps its prefix')
  assert.match(M.searchMatch('FW24 runway'), /^"runway"\* AND \(/, 'runway alone stays')
  assert.match(M.searchMatch('FW24'), /^\(/)
})

test('searchMatch: the expressions run on FTS5 and find the season in its spellings', () => {
  assert.deepEqual(ids('Chanel FW24 runway'), ['aw', 'label', 'rtw'], 'not the SS24 or FW18 shows')
  assert.deepEqual(ids('Chanel AW24'), ['aw', 'label', 'rtw'])
  assert.deepEqual(ids('Chanel Fall/Winter 2024'), ['aw', 'label', 'rtw'])
  assert.deepEqual(ids('AW24'), ['autumn', 'aw', 'couture', 'label', 'loewe', 'rtw'])
  assert.deepEqual(ids('2024秋冬'), ids('FW24'), 'the Chinese spelling finds what FW24 finds')
  assert.deepEqual(ids('Prada fall 2023 menswear'), ['prada'])
  assert.deepEqual(ids('Balenciaga couture 2024'), ['couture'], 'couture and the year, not the Met Gala')
  assert.deepEqual(ids('Dior SS25'), ['ss25'])
  assert.deepEqual(ids('Dior Spring 2025'), ['ss25'])
})

test('searchMatch: odd inputs with a season still make a valid MATCH', () => {
  for (const q of ['FW24 "', 'FW24 (', 'FW24 *', 'NEAR FW24', 'FW24 OR', 'chanel: FW24', '-FW24-', "FW'24", 'FW24 AND SS25', '2024秋冬大秀', 'Fall 2024 ^', 'resort 2025 :', 'pre-fall 2024 runway show'])
    assert.doesNotThrow(() => ids(q), q)
})

test('resolveQueryEntity: the season page for a house (or a name) and one season', async () => {
  const ENT = [
    { slug: 'fw24', type: 'season', name: 'FW24', count: 5546 },
    { slug: 'ss25', type: 'season', name: 'SS25', count: 6109 },
    { slug: 'chanel', type: 'house', name: 'Chanel', count: 14674 },
    { slug: 'raf-simons', type: 'designer', name: 'Raf Simons', count: 900 },
    { slug: 'street-style', type: 'style', name: 'street style', count: 4000 },
    { slug: 'fall-2024', type: 'event', name: 'Fall 2024', count: 2 },
  ]
  const fake = {
    prepare: () => ({ bind: (json) => ({ all: async () => ({ results: ENT.filter((e) => JSON.parse(json).includes(e.slug)) }) }) }),
  }
  const slug = async (q) => (await M.resolveQueryEntity(fake, q))?.slug ?? null
  assert.equal(await slug('chanel'), 'chanel', 'the whole query names a house: as before')
  assert.equal(await slug('Chanel FW24 runway'), 'fw24')
  assert.equal(await slug('Chanel AW24'), 'fw24')
  assert.equal(await slug('Fall/Winter 2024'), 'fw24', 'a season alone, any spelling')
  assert.equal(await slug('Raf Simons FW24'), 'fw24', 'a designer the library knows')
  assert.equal(await slug('Dior SS25'), 'ss25')
  assert.equal(await slug('SS25 street style'), null, 'street style is not a name')
  assert.equal(await slug('Balenciaga couture 2024'), null, 'couture 2024 is two pages')
  assert.equal(await slug('chanel 2024'), null, 'a year is no season')
})

test('agent search (search_videos all-words): the season in its spellings, as on the search page', async () => {
  const got = (await M.ftsSearch(d1, 'Chanel Fall/Winter 2024 runway', {}, 10, { all: true })).ids.sort()
  assert.deepEqual(got, ['aw', 'label', 'rtw'])
  // the season alone: its codes in titles only, as a lone word is searched (every match is joined to its row to be ordered)
  assert.deepEqual((await M.ftsSearch(d1, 'AW24', {}, 10, { all: true })).ids.sort(), ['aw'], 'the season alone: 24AW in a title')
  assert.deepEqual((await M.ftsSearch(d1, 'couture 2024', {}, 10, { all: true })).ids.sort(), ['couture'], 'couture of a year alone')
  assert.deepEqual((await M.ftsSearch(d1, 'Prada menswear', {}, 10, { all: true })).ids, ['prada'], 'no season: as before')
})

test('agent search: a video of the asked season lacks none of its season terms', () => {
  const a = M.gateAnchors('Chanel Fall/Winter 2024', ['Chanel'])
  const season = ['FW24', 'Couture FW24']
  assert.equal(M.missingPins({ video_id: 'x', title: 'Chanel FW24 show', facts: 'Chanel; FW24' }, a, season), 0, 'FW24 is Fall/Winter 2024')
  assert.equal(M.missingPins({ video_id: 'y', title: 'Chanel Spring Summer 2024', facts: 'Chanel; SS24' }, a, season), 1, 'another season still lacks it')
  assert.ok(M.missingPins({ video_id: 'x', title: 'Chanel FW24 show', facts: 'Chanel; FW24' }, a) >= 1, 'without the season: as before')
})
