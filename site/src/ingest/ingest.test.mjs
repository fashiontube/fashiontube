// Unit checks for the daily update (no framework). Run: node src/ingest/ingest.test.mjs  (Node 22.6+ strips types)
//   ingest.ts  RSS feed parsing, ISO durations, videos.list item mapping
//   label.ts   reply parsing, clean_label, label view / shelves, live status, slugs, FTS rowids, entity facets, model input
// Expected values come from the Python functions (pipeline/label_batch.py, label_videos.py, export_d1.py); the full
// parity runs (50k exported videos, 13k mutated labels, 2k input lines) are described in site/README.md (Daily update).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { apiVideo, fetchedAt, finalRow, ingestStatus, newReport, parseDuration, parseFeed, PRICE_IN, PRICE_OUT, pruneIngest, ptDay, refreshReserve, removeVideos, runIngest, shortOutcome,
  shortRow, takedownVideos, takenDown, touchIndexMeta, writeShorts, writeVideos } from './ingest.ts'
import {
  adjustEntity, blake2b, boilerplate, cjkSplit, cleanLabel, factsLine, fmtDuration, ftsRowid, isMedia, LABEL_SYSTEM_SHORTS, LABEL_SYSTEM_V2, labelView,
  liveStatus, newEntity, normEra, normHouse, normSeason, parseReply, shelfOf, shortView, slugify, userMessage, videoEntityRows, videoLine,
} from './label.ts'
import { register } from 'node:module'
import { etDay } from '../lib/format.ts'

// report.ts reaches lib/notify.ts, whose imports carry no extension (bundler style): let node try ".ts" for those
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, next) {
  try { return await next(s, c) } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && /^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/i.test(s)) return next(s + '.ts', c)
    throw e
  }
}`))
const { dailyReport, afterIngest, OPERATOR_TEXT, reportLang } = await import('./report.ts')
const E = await import('../ai/embed.ts') // the embedding job (Shorts vectors: AI_EMBED_SHORTS, VEC_SHORTS)
const { buildShortEmbedText, shortTitle } = await import('../ai/embed-text.ts')

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}

// ---------------------------------------------------------------- RSS

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <link rel="self" href="http://www.youtube.com/feeds/videos.xml?channel_id=UCabcdefghijklmnopqrstuv"/>
 <id>yt:channel:abcdefghijklmnopqrstuv</id>
 <yt:channelId>abcdefghijklmnopqrstuv</yt:channelId>
 <title>Some Channel</title>
 <link rel="alternate" href="https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv"/>
 <published>2009-01-01T00:00:00+00:00</published>
 <entry>
  <id>yt:video:AAAAAAAAAAA</id>
  <yt:videoId>AAAAAAAAAAA</yt:videoId>
  <yt:channelId>UCabcdefghijklmnopqrstuv</yt:channelId>
  <title>A long video &amp; more</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=AAAAAAAAAAA"/>
  <published>2026-11-09T15:00:06+00:00</published>
  <updated>2026-11-09T15:05:22+00:00</updated>
  <media:group><media:title>A long video</media:title><media:description>see https://example.com/shorts/x</media:description></media:group>
 </entry>
 <entry>
  <id>yt:video:BBBBBBBBBB_</id>
  <yt:videoId>BBBBBBBBBB_</yt:videoId>
  <link rel="alternate" href="https://www.youtube.com/shorts/BBBBBBBBBB_"/>
  <published>2026-11-09T10:00:00-05:00</published>
 </entry>
 <entry>
  <yt:videoId>CCCCCCCCC-C</yt:videoId>
  <link href="https://www.youtube.com/watch?v=CCCCCCCCC-C" rel='alternate'/>
  <published>not a date</published>
 </entry>
 <entry><title>no id</title></entry>
</feed>`

test('rss: entries, Shorts by /shorts/ link, published to ISO Z, broken entries', () => {
  assert.deepEqual(parseFeed(FEED), [
    { video_id: 'AAAAAAAAAAA', published: '2026-11-09T15:00:06Z', short: false },
    { video_id: 'BBBBBBBBBB_', published: '2026-11-09T15:00:00Z', short: true },
    { video_id: 'CCCCCCCCC-C', published: null, short: false },
  ])
  assert.deepEqual(parseFeed(''), [])
  assert.deepEqual(parseFeed('<!DOCTYPE html><html><title>Error 404 (Not Found)!!1</title>'), [])
})

test('videos.list item -> stored fields (pull_videos.apply_details)', () => {
  assert.equal(parseDuration('PT1H2M3S'), 3723)
  assert.equal(parseDuration('P0D'), 0)
  assert.equal(parseDuration('P1DT2H'), 93600)
  assert.equal(parseDuration('PT59.9S'), 59)
  assert.equal(parseDuration('garbage'), null)
  assert.equal(parseDuration(undefined), null)
  const v = apiVideo({
    id: 'AAAAAAAAAAA',
    snippet: { channelId: 'UCabc', title: 'T', description: 'D', publishedAt: '2026-11-09T15:00:06Z', liveBroadcastContent: 'upcoming',
      tags: ['a', 'b'], thumbnails: { high: { url: 'h' }, maxres: { url: 'm' } } },
    contentDetails: { duration: 'P0D', caption: 'false' },
    statistics: { viewCount: '12' },
    status: { privacyStatus: 'public', embeddable: true, madeForKids: false },
    liveStreamingDetails: { scheduledStartTime: '2026-11-10T00:00:00Z' },
  })
  assert.deepEqual(v, {
    video_id: 'AAAAAAAAAAA', channel_id: 'UCabc', title: 'T', description: 'D', published_at: '2026-11-09T15:00:06Z', duration_sec: 0,
    view_count: 12, has_caption: 0, thumbnail: 'm', scheduled_start: '2026-11-10T00:00:00Z', actual_start: null, mfk: 0, tags: ['a', 'b'],
    privacy: 'public', embeddable: 1, live_broadcast: 'upcoming', is_live: 1,
  })
  assert.equal(apiVideo({ id: 'x', snippet: {}, status: {} }).embeddable, null) // unknown != not embeddable
})

// ---------------------------------------------------------------- reply parsing (label_batch.parse_reply)

const a = { id: 'aaaaaaaaaaa', fmt: 'runway', rel: 3 }
const b = { id: 'bbbbbbbbbbb', fmt: 'vlog', rel: 1 }
const c = { id: 'ccccccccccc', fmt: 'haul', rel: 2 }
const J = (o) => JSON.stringify(o)

test('parse_reply: JSON lines, fences, prose, trailing commas', () => {
  const m = parseReply(`${J(a)}\n${J(b)}\n${J(c)}`)
  assert.deepEqual([...m.keys()], ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'])
  assert.deepEqual(m.get('bbbbbbbbbbb'), b)
  assert.deepEqual([...parseReply('```json\n' + `${J(a)}\n${J(b)}` + '\n```').keys()], ['aaaaaaaaaaa', 'bbbbbbbbbbb'])
  assert.deepEqual([...parseReply(`Here you go:\n${J(a)},\n${J(c)},`).keys()], ['aaaaaaaaaaa', 'ccccccccccc'])
})

test('parse_reply: a JSON array (one line, many lines, cut off)', () => {
  assert.deepEqual([...parseReply(`[${J(a)},${J(b)}]`).keys()], ['aaaaaaaaaaa', 'bbbbbbbbbbb'])
  assert.deepEqual([...parseReply(`[\n${J(a)},\n${J(b)}\n]`).keys()], ['aaaaaaaaaaa', 'bbbbbbbbbbb'])
  assert.deepEqual([...parseReply(`[${J(a)}, ${J(b)}`).keys()], ['aaaaaaaaaaa', 'bbbbbbbbbbb']) // missing "]"
  assert.deepEqual([...parseReply(`${J(c)}]`).keys()], ['ccccccccccc'])
})

test('parse_reply: missing ids, truncated last line, first object per id wins, junk', () => {
  const m = parseReply(`${J(a)}\n${J({ ...a, fmt: 'other' })}\n${J(b).slice(0, -12)}`)
  assert.deepEqual([...m.keys()], ['aaaaaaaaaaa']) // b was cut off by max_tokens: retried on a later run
  assert.equal(m.get('aaaaaaaaaaa').fmt, 'runway')
  assert.equal(parseReply('').size, 0)
  assert.equal(parseReply('Sorry, I cannot help with that.').size, 0)
  assert.equal(parseReply('{"fmt":"runway"}').size, 0) // no id
  assert.equal(parseReply('[1, 2, "x"]').size, 0)
})

// ---------------------------------------------------------------- clean_label (expected = Python output)

test('clean_label: synonyms, role routing, media houses, seasons, eras, fashion goods, key order', () => {
  const raw = {
    id: 'x', fmt: 'Behind the scenes', rel: '1', com: 'None ', use: ['Shows', 'nope'], lvl: 'pro', time: 'Timeless', gen: 'women',
    cat: ['Bags', 'toys'], houses: ['CHRISTIAN DIOR', 'Vogue Korea', 'Allure', 'PRADA', '  maison  dior '],
    seasons: ['Spring/Summer 2025', 'Haute Couture FW24', 'cruise 25', 'garbage'], eras: ['90s', 'the 1980s', 'Victorian era', 'mid-century'],
    people: [{ n: ' Raf  Simons ', r: 'Creative Director' }, { n: 'Kate Moss', r: 'actress' }, { n: 'Spike Jonze', r: 'film-director' }, { n: 'Kate Moss', r: 'Actress' }],
    credits: [{ n: 'Pat McGrath', r: 'Makeup Artist' }, { n: 'Bella Hadid', r: 'model' }], nsfw: 'true', venue: '  Grand\n Palais ', live: 'Q&A',
    items: ['Trench Coat', 'trench coat'],
  }
  const [lab, dropped] = cleanLabel(raw)
  assert.equal(JSON.stringify(lab), JSON.stringify({
    fmt: 'backstage', com: 'none', time: 'timeless', gen: 'women', rel: 2, use: ['shows'], cat: ['bags'], houses: ['Dior', 'Prada'],
    seasons: ['SS25', 'Couture FW24', 'Resort 2025'], eras: ['1990s', '1980s', 'Victorian', 'mid-century'], items: ['trench coat'],
    people: [{ n: 'Kate Moss', r: 'celebrity' }], credits: [{ n: 'Pat McGrath', r: 'makeup' }, { n: 'Spike Jonze', r: 'director' }],
    designers: ['Raf Simons'], nsfw: true, venue: 'Grand Palais',
  }))
  assert.deepEqual(dropped, ['lvl:pro', 'cat:toys', 'live:q&a', 'houses.media:Vogue Korea', 'houses.media:Allure', 'seasons:garbage', 'rel:1->2 fashion goods'])
})

test('clean_label: never rejects; fmt falls back to other; bad rel / types ignored', () => {
  const [lab] = cleanLabel({ id: 'x', fmt: 5, rel: 7, use: 'shows', houses: 'Dior', people: 'Kate', nsfw: 1, reup: 'TRUE', venue: 7 })
  assert.equal(JSON.stringify(lab), JSON.stringify({ fmt: 'other', use: [], reup: true }))
  assert.equal(cleanLabel({ fmt: 'try-on', rel: 2.9 })[0].fmt, 'tryon')
  assert.equal(cleanLabel({ rel: 2.9 })[0].rel, 2)
  assert.equal(cleanLabel({ rel: true })[0].rel, 1)
  assert.equal(cleanLabel({ rel: '3' })[0].rel, 3)
  assert.equal(cleanLabel({ rel: null })[0].rel, undefined)
  assert.equal(cleanLabel({ venue: 'x'.repeat(200) })[0].venue.length, 120)
  assert.deepEqual(cleanLabel({ topics: ['a', 'b', 'c', 'd', 'e'] })[0].topics, ['a', 'b', 'c', 'd'])
})

test('normalizers: seasons, eras, houses, media', () => {
  const S = { 'SS 25': 'SS25', "s/s'24": 'SS24', 'Autumn-Winter 2023 Menswear': 'FW23', '2025 resort': 'Resort 2025',
    'pre spring 2024': 'Pre-Spring 2024', "F/W '23": 'FW23', 'S/S 2025-26': 'SS25', 'Couture SS24': 'Couture SS24', garbage: null }
  for (const [k, v] of Object.entries(S)) assert.equal(normSeason(k), v, k)
  const E = { "'70s": '1970s', "1960's": '1960s', 1975: '1970s', '19th-century': '19th century', 'belle epoque': 'Belle Époque', '00s': '2000s', x: null }
  for (const [k, v] of Object.entries(E)) assert.equal(normEra(k), v, k)
  assert.equal(normHouse('LOUIS VUITTON'), 'Louis Vuitton')
  assert.equal(normHouse('ysl'), 'Saint Laurent')
  assert.equal(normHouse('KITH'), 'KITH') // 4 letters: kept
  assert.equal(normHouse('constructor'), 'constructor') // no prototype lookups
  assert.equal(isMedia('Vogue Korea'), true)
  assert.equal(isMedia('LIPS'), true)
  assert.equal(isMedia('Chanel'), false)
})

// ---------------------------------------------------------------- label -> site fields (export_d1)

test('label view: skips, channel-only, shelves, facts, entities', () => {
  assert.equal(labelView({ fmt: 'haul', rel: 2, com: 'selling' }).skip, 'selling')
  assert.equal(labelView({ fmt: 'vlog', rel: 0, com: 'none' }).skip, 'rel0')
  assert.equal(labelView(null).pv, null)
  const runway = labelView({ fmt: 'runway', rel: 3, com: 'none', time: 'timeless', cat: ['makeup'], houses: ['Dior'] })
  assert.deepEqual([runway.shelf, runway.channel_only, runway.evergreen, runway.facts], ['runway', 0, 3, 'Dior'])
  assert.equal(labelView({ fmt: 'runway', rel: 1 }).channel_only, 1)
  assert.equal(labelView({ fmt: 'runway', rel: 1 }).shelf, null) // channel-only: never on a shelf
  assert.equal(labelView({ fmt: 'talk', rel: 3, live: 'chat' }).channel_only, 1)
  assert.equal(labelView({ fmt: 'vlog', rel: 3, nsfw: true }).channel_only, 1)
  assert.equal(labelView({ fmt: 'vlog', rel: 3, time: 'constructor' }).evergreen, null)
  assert.equal(shelfOf('documentary', 'timeless', []), 'history')
  assert.equal(shelfOf('documentary', 'seasonal', ['nails']), 'beauty')
  assert.equal(shelfOf('tutorial', null, []), 'craft')
  assert.equal(shelfOf('interview', null, ['makeup']), 'interviews')
  const [lab] = cleanLabel({ fmt: 'runway', rel: 3, designers: ['Raf Simons'], houses: ['Prada'], credits: [{ n: 'Pat McGrath', r: 'makeup' }],
    people: [{ n: 'Raf Simons', r: 'model' }], city: 'Paris', venue: 'Paris' })
  const v = labelView(lab)
  assert.equal(v.facts, 'Raf Simons; Prada; Pat McGrath')
  // one row per slug per video, the first label key wins: designer before person, venue before city (ENTITY_KEYS_V2 order)
  assert.deepEqual(videoEntityRows(v.entities).map((e) => [e.slug, e.type, e.role]), [
    ['raf-simons', 'designer', null], ['prada', 'house', null], ['pat-mcgrath', 'credit', 'makeup'], ['paris', 'venue', null],
  ])
  assert.equal(factsLine({ people: [{ n: 'A' }, { n: 'a' }, { n: 'B' }, { n: 'C' }] }), 'A; B')
})

test('live status (export_d1.live_status)', () => {
  const now = Date.parse('2026-11-10T00:00:00Z')
  const L = (o) => liveStatus({ live_broadcast: null, duration_sec: null, is_live: 0, published_at: null, list_source: null, actual_start: null, ...o }, now)
  assert.equal(L({ live_broadcast: 'upcoming', duration_sec: 0, is_live: 1 }), 'upcoming')
  assert.equal(L({ live_broadcast: 'none', duration_sec: 0, is_live: 1 }), null) // ended, still processing: not exported
  assert.equal(L({ is_live: 1, duration_sec: 0, published_at: '2026-11-09T10:00:00Z' }), 'live')
  assert.equal(L({ is_live: 1, duration_sec: 100, published_at: '2026-11-01T10:00:00Z' }), null)
  assert.equal(L({ live_broadcast: 'none', duration_sec: 3600, actual_start: '2026-11-01T00:00:00Z' }), 'archive')
  assert.equal(L({ live_broadcast: 'none', duration_sec: 600, list_source: 'UULV' }), 'archive')
  assert.equal(L({ live_broadcast: 'none', duration_sec: 600 }), 'none')
})

test('D1 keys: slugs, FTS rowids (blake2b-64), CJK split', () => {
  const S = { 'Hermès': 'hermes', 'Comme des Garçons': 'comme-des-garcons', 'A$AP Ferg': 'a-ap-ferg', SS25: 'ss25', '  --Dior--  ': 'dior',
    '東京': '東京', 'Ⅻ': 'xii', 'ดั้งเดิม': 'ด-งเด-ม', 'नमस्ते दुनिया': 'नमसत-द-न-य' }
  for (const [k, v] of Object.entries(S)) assert.equal(slugify(k), v, k)
  assert.equal(ftsRowid('dQw4w9WgXcQ'), '7291942148047699989')
  assert.equal(ftsRowid('6OpSn-kBzAY'), '5699247212258845842')
  assert.equal(ftsRowid(''), '8238016292129134938')
  assert.equal(ftsRowid('a'.repeat(200)), '6486726531236864569') // two blocks
  assert.equal(Buffer.from(blake2b(new TextEncoder().encode('abc'), 64)).toString('hex'),
    'ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923') // RFC 7693
  assert.equal(cjkSplit('东京 Fashion 週 2026'), '东 京 Fashion 週 2026')
  assert.equal(cjkSplit('ＡＢＣ　x'), 'ＡＢＣ x')
  assert.equal(cjkSplit('礼物🎁'), '礼 物 🎁') // emoji are not split into surrogates
  assert.equal(cjkSplit(null), '')
})

test('entity pages: new page from listed rows, +1/−1 with facets', () => {
  const e = newEntity('paris', [
    { type: 'city', name: 'Paris', role: null }, { type: 'venue', name: 'paris', role: null }, { type: 'city', name: 'Paris', role: null },
  ])
  assert.deepEqual(e, { slug: 'paris', type: 'city', name: 'Paris', count: 3, facets: '{"t":{"city":2,"venue":1}}' })
  assert.equal(newEntity('x', [{ type: 'item', name: 'x', role: null }, { type: 'item', name: 'x', role: null }]).facets, null)
  assert.equal(newEntity('x', [{ type: 'venue', name: 'x', role: null }, { type: 'city', name: 'x', role: null }]).type, 'venue') // tie: earlier key
  const up = adjustEntity({ slug: 'k', type: 'person', name: 'K', count: 2, facets: null }, { type: 'credit', role: 'stylist' }, 1)
  assert.deepEqual(up, { slug: 'k', type: 'person', name: 'K', count: 3, facets: '{"t":{"person":2,"credit":1},"r":{"stylist":1}}' })
  const down = adjustEntity(up, { type: 'credit', role: 'stylist' }, -1)
  assert.deepEqual([down.count, down.facets, down.type], [2, null, 'person'])
})

// ---------------------------------------------------------------- model input (label_batch.video_line)

test('model input: video_line (expected = Python) and the frozen system prompt', () => {
  const descs = Array.from({ length: 6 }, (_, i) => `Episode ${i}\nFollow us on Instagram https://instagram.com/brand\nShop: https://www.shop.com/x?y=1`)
  const skip = boilerplate(descs)
  assert.deepEqual([...skip].sort(), ['Follow us on Instagram [instagram.com]', 'Shop: [shop.com]'])
  const line = videoLine({
    video_id: 'AAAAAAAAAAA', channel_id: 'UCnot-in-seed-names-list', channel_name: 'Brand', tier: 'K', region: 'fr', language: 'fr',
    published_at: '2026-11-09T15:00:06Z', duration_sec: 3723, title: '  Show \n FW26  ', description: 'Look 1\r\n\r\nFollow us on Instagram https://instagram.com/brand\nCredits: X',
    tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'], live: true,
  }, skip)
  assert.equal(line, '{"id":"AAAAAAAAAAA","ch":"Brand","tier":"K 奢侈品与设计师品牌官方","region":"fr","lang":"fr","pub":"2026-11","dur":"1:02:03","title":"Show FW26","live":1,"tags":["a","b","c","d","e","f","g","h"],"desc":"Look 1\\nCredits: X"}')
  const long = JSON.parse(videoLine({ video_id: 'x', channel_id: 'UC', channel_name: null, tier: null, region: null, language: null, published_at: null,
    duration_sec: 0, title: null, description: 'é'.repeat(1200), tags: null, live: false }, new Set()))
  assert.deepEqual([long.ch, long.tier, long.dur, long.desc.length, long.desc.endsWith(' …')], ['?', '?', '?', 1002, true])
  assert.equal(fmtDuration(59), '0:59')
  assert.equal(userMessage(['{}', '{}']), '2 videos:\n{}\n{}')
  const md = readFileSync(new URL('../../../pipeline/prompts/label_v2.md', import.meta.url), 'utf8')
  // label_batch.load_system() = text.split("=== SYSTEM ===", 1)[1].strip(): after the FIRST marker, and the file's header
  // comment mentions the marker, so the comment's tail is sent too. Kept byte-identical to what the Python pipeline sends.
  const marker = '=== SYSTEM ==='
  assert.equal(LABEL_SYSTEM_V2, md.slice(md.indexOf(marker) + marker.length).trim(), 'label-data.ts is stale: run site/scripts/gen-label-data.py')
  assert.ok(LABEL_SYSTEM_V2.includes('You label YouTube videos for FashionTube'))
})

// ---------------------------------------------------------------- D1 writes (in-memory SQLite with the real migrations)

/** Just enough of the D1 API over node:sqlite: prepare().bind().all/first/run and batch (one transaction). */
function d1(db) {
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => db.prepare(sql).run(...args),
    _exec: () => ({ results: db.prepare(sql).all(...args) }),
  })
  return {
    prepare: (sql) => stmt(sql),
    batch: async (list) => {
      db.exec('BEGIN')
      try {
        const out = list.map((s) => s._exec())
        db.exec('COMMIT')
        return out
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
  }
}

const tests = []
const testAsync = (name, fn) => tests.push([name, fn])
const MIGRATIONS = ['0001_init.sql', '0002_live_perf.sql', '0003_ai.sql', '0004_labels_v2_behavior.sql', '0005_ingest.sql', '0006_shorts.sql',
  '0007_embed_todo_long_only.sql', '0008_embed_todo_listed_only.sql', '0009_related_channel_shelf.sql', '0010_channel_why_hant.sql',
  '0011_channel_why_en.sql', '0012_embed_todo_shorts.sql', '0013_play_lang.sql']
function migrate(sq) {
  for (const f of MIGRATIONS) sq.exec(readFileSync(new URL(`../../migrations/${f}`, import.meta.url), 'utf8'))
}

testAsync('D1 writes: export row + FTS, entity +1, pending names promoted at 2 listed videos, removal −1', async () => {
  const sq = new DatabaseSync(':memory:')
  migrate(sq)
  sq.exec(`INSERT INTO channels (channel_id, name, tier, band, band_rank, site_videos) VALUES ('UCa', 'A', 'P', '主推', 0, 5);
    INSERT INTO entities (slug, type, name, count, facets) VALUES ('dior', 'house', 'Dior', 7, NULL)`)
  const db = d1(sq)
  const ch = { channel_id: 'UCa', name: 'A', tier: 'P', band_rank: 0, region: 'fr', language: 'fr' }
  const video = (id, extra = {}) => ({ video_id: id, channel_id: 'UCa', title: `Show ${id}`, description: '东京 desc', published_at: '2026-11-09T00:00:00Z',
    duration_sec: 600, view_count: 1, has_caption: 0, thumbnail: null, scheduled_start: null, actual_start: null, mfk: 0, tags: [], privacy: 'public',
    embeddable: 1, live_broadcast: 'none', is_live: 0, ...extra })
  const label = (houses, rel = 3) => labelView(cleanLabel({ fmt: 'runway', rel, com: 'none', time: 'seasonal', houses, designers: ['Jane Doe'] })[0])
  const rep = newReport('admin', false)
  await writeVideos(db, [finalRow(video('v1aaaaaaaaa'), ch, label(['Dior', 'Maison Neuve']), 'none', 'now')], rep)
  const q = (sql) => sq.prepare(sql).all()
  assert.deepEqual(q(`SELECT shelf, channel_only, label_v, facts, embedded_at FROM videos`).map((r) => ({ ...r })),
    [{ shelf: 'runway', channel_only: 0, label_v: 'v2', facts: 'Jane Doe; Dior; Maison Neuve', embedded_at: null }])
  assert.equal(q(`SELECT description FROM video_fts WHERE rowid = ${ftsRowid('v1aaaaaaaaa')}`)[0].description, '东 京 desc')
  assert.equal(q(`SELECT count FROM entities WHERE slug = 'dior'`)[0].count, 8) // existing page: +1
  assert.deepEqual(q(`SELECT slug FROM entity_pending ORDER BY slug`).map((r) => r.slug), ['jane-doe', 'maison-neuve'])
  assert.equal(q(`SELECT site_videos FROM channels`)[0].site_videos, 6)
  // a channel-only video with the same new names links nothing new and does not promote (needs 2 listed videos)
  await writeVideos(db, [finalRow(video('v2bbbbbbbbb'), ch, label(['Maison Neuve'], 1), 'none', 'now')], rep)
  assert.equal(q(`SELECT COUNT(*) AS n FROM entities WHERE slug = 'maison-neuve'`)[0].n, 0)
  // a second listed video: the page is created from both listed rows, every pending row (channel-only too) moves to video_entities
  await writeVideos(db, [finalRow(video('v3ccccccccc'), ch, label(['Maison Neuve']), 'none', 'now')], rep)
  assert.deepEqual({ ...q(`SELECT type, name, count, facets FROM entities WHERE slug = 'maison-neuve'`)[0] }, { type: 'house', name: 'Maison Neuve', count: 2, facets: null })
  assert.deepEqual(q(`SELECT video_id FROM video_entities WHERE slug = 'maison-neuve' ORDER BY video_id`).map((r) => r.video_id), ['v1aaaaaaaaa', 'v2bbbbbbbbb', 'v3ccccccccc'])
  assert.equal(q(`SELECT COUNT(*) AS n FROM entity_pending WHERE slug = 'maison-neuve'`)[0].n, 0)
  assert.equal(rep.entities.created, 2) // maison-neuve and jane-doe
  // re-writing a video does not double-count; removing one gives −1 and drops its rows everywhere
  await writeVideos(db, [finalRow(video('v3ccccccccc', { title: 'Show v3 (edit)' }), ch, label(['Maison Neuve']), 'none', 'now')], rep)
  assert.equal(q(`SELECT count FROM entities WHERE slug = 'maison-neuve'`)[0].count, 2)
  await removeVideos({ DB: db }, [{ video_id: 'v1aaaaaaaaa', channel_id: 'UCa' }], 'gone', rep)
  assert.equal(q(`SELECT count FROM entities WHERE slug = 'dior'`)[0].count, 7)
  assert.equal(q(`SELECT count FROM entities WHERE slug = 'maison-neuve'`)[0].count, 1)
  assert.equal(q(`SELECT COUNT(*) AS n FROM videos WHERE video_id = 'v1aaaaaaaaa'`)[0].n, 0)
  assert.equal(q(`SELECT COUNT(*) AS n FROM video_fts WHERE rowid = ${ftsRowid('v1aaaaaaaaa')}`)[0].n, 0)
  assert.equal(q(`SELECT COUNT(*) AS n FROM video_entities WHERE video_id = 'v1aaaaaaaaa'`)[0].n, 0)
  assert.deepEqual({ ...q(`SELECT state, reason FROM ingest_videos WHERE video_id = 'v1aaaaaaaaa'`)[0] }, { state: 'skip', reason: 'gone' })
  assert.equal(q(`SELECT site_videos FROM channels`)[0].site_videos, 7) // 5 + 3 new − 1 removed
  assert.equal(rep.written, 4)
  assert.equal(rep.removed, 1)
})

// A Short as export_d1.py --shorts-only writes it (is_short 1, shelf NULL, v2s label), linked to an existing page.
function shortsDb() {
  const sq = new DatabaseSync(':memory:')
  migrate(sq)
  sq.exec(`INSERT INTO channels (channel_id, name, tier, band, band_rank, site_videos) VALUES ('UCa', 'A', 'P', '主推', 0, 5);
    INSERT INTO entities (slug, type, name, count, facets) VALUES ('dior', 'house', 'Dior', 7, NULL);
    INSERT INTO videos (video_id, channel_id, title, description, published_at, duration_sec, tier, band_rank, content_type, label_v,
      channel_only, shelf, facts, mfk, is_short, fetched_at)
      VALUES ('s1sssssssss', 'UCa', 'Dior SS27 #shorts', '', '2026-11-01T00:00:00Z', 30, 'P', 0, 'runway', 'v2s', 0, NULL, 'Dior', NULL, 1, NULL),
             ('L1lllllllll', 'UCa', 'Long video', 'd', '2026-10-01T00:00:00Z', 900, 'P', 0, 'runway', 'v2', 0, 'runway', 'Dior', 0, 0, '2026-11-10T00:00:00Z');
    INSERT INTO video_entities (slug, video_id, type, role) VALUES ('dior', 's1sssssssss', 'house', NULL);
    INSERT INTO video_fts (rowid, video_id, title, description, summary_en, summary_zh) VALUES (${ftsRowid('s1sssssssss')}, 's1sssssssss', 'Dior SS27 #shorts', '', 'Dior', '')`)
  return sq
}

testAsync('Shorts rows: removal and re-write never touch entity counts or site_videos, is_short stays', async () => {
  const sq = shortsDb()
  const db = d1(sq)
  const q = (sql) => sq.prepare(sql).all()
  const rep = newReport('admin', false)
  // the ingest meets a Short that is already in D1 (e.g. staged before the pipeline export): it stays a Short, no +1
  const ch = { channel_id: 'UCa', name: 'A', tier: 'P', band_rank: 0, region: 'fr', language: 'fr' }
  const v = { video_id: 's1sssssssss', channel_id: 'UCa', title: 'Dior SS27 #shorts', description: '', published_at: '2026-11-01T00:00:00Z',
    duration_sec: 30, view_count: 1, has_caption: 0, thumbnail: null, scheduled_start: null, actual_start: null, mfk: 0, tags: [], privacy: 'public',
    embeddable: 1, live_broadcast: 'none', is_live: 0 }
  const lv = labelView(cleanLabel({ fmt: 'runway', rel: 3, com: 'none', time: 'seasonal', houses: ['Dior'] })[0])
  await writeVideos(db, [finalRow(v, ch, lv, 'none', 'now')], rep)
  assert.equal(q(`SELECT is_short FROM videos WHERE video_id = 's1sssssssss'`)[0].is_short, 1)
  assert.equal(q(`SELECT count FROM entities WHERE slug = 'dior'`)[0].count, 7)
  assert.equal(q(`SELECT site_videos FROM channels`)[0].site_videos, 5)
  // gone: row, FTS row and links leave; the page count and the channel's long-video count do not move
  await removeVideos({ DB: db }, [{ video_id: 's1sssssssss', channel_id: 'UCa' }], 'gone', rep)
  assert.equal(q(`SELECT COUNT(*) AS n FROM videos WHERE video_id = 's1sssssssss'`)[0].n, 0)
  assert.equal(q(`SELECT COUNT(*) AS n FROM video_fts WHERE rowid = ${ftsRowid('s1sssssssss')}`)[0].n, 0)
  assert.equal(q(`SELECT COUNT(*) AS n FROM video_entities WHERE video_id = 's1sssssssss'`)[0].n, 0)
  assert.equal(q(`SELECT count FROM entities WHERE slug = 'dior'`)[0].count, 7)
  assert.equal(q(`SELECT site_videos FROM channels`)[0].site_videos, 5)
})

testAsync('30-day refresh (runIngest, YouTube mocked): Shorts keep is_short/shelf/label, get fresh API fields, gone ones leave cleanly', async () => {
  const sq = shortsDb()
  sq.exec(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, label_v, channel_only, is_short, fetched_at)
      VALUES ('s2sssssssss', 'UCa', 'Gone short', '2026-11-02T00:00:00Z', 20, 'P', 0, 'v2s', 0, 1, NULL);
    INSERT INTO video_entities (slug, video_id, type, role) VALUES ('dior', 's2sssssssss', 'house', NULL);
    INSERT INTO ingest_usage (day, kind, n) VALUES ('${ptDay()}', 'refresh_target', 1000)`)
  const db = d1(sq)
  const q = (sql) => sq.prepare(sql).all()
  const kv = new Map()
  const RL = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) }
  const asked = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    asked.push(u.pathname.split('/').pop())
    const ids = (u.searchParams.get('id') ?? '').split(',')
    const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (u.pathname.endsWith('/channels')) return json({ items: ids.map((id) => ({ id, snippet: { title: 'A' }, statistics: { subscriberCount: '10', videoCount: '3' } })) })
    if (u.pathname.endsWith('/videos')) {
      const items = ids.filter((id) => id !== 's2sssssssss').map((id) => ({
        id, snippet: { channelId: 'UCa', title: id === 's1sssssssss' ? 'Dior SS27 (edit) #shorts' : 'Long video', description: id === 's1sssssssss' ? '' : 'd', publishedAt: '2026-11-01T00:00:00Z', liveBroadcastContent: 'none' },
        contentDetails: { duration: id === 's1sssssssss' ? 'PT30S' : 'PT15M', caption: 'false' }, statistics: { viewCount: '99' },
        status: { privacyStatus: 'public', embeddable: true, madeForKids: false },
      }))
      return json({ items })
    }
    return new Response('{}', { status: 404 })
  }
  try {
    const rep = await runIngest({ DB: db, RL, INGEST_ENABLED: '1', YOUTUBE_API_KEY: 'test', INGEST_REFRESH_DAYS: '1' }, { source: 'admin', n: 0 })
    assert.equal(rep.ok, true, rep.error)
    assert.equal(rep.refresh.videos, 3)
    assert.equal(rep.refresh.removed, 1)
    // the lag before the batch: the oldest fetch time (the never-fetched Shorts have no export time to date them by)
    assert.equal(rep.refresh.oldest, '2026-11-10T00:00:00Z')
    assert.ok(Math.abs(rep.refresh.age_days - (Date.now() - Date.parse('2026-11-10T00:00:00Z')) / 86_400_000) < 0.2)
  } finally {
    globalThis.fetch = realFetch
  }
  assert.ok(asked.includes('videos'))
  const s1 = { ...q(`SELECT title, is_short, shelf, label_v, mfk, view_count, fetched_at IS NOT NULL AS fetched FROM videos WHERE video_id = 's1sssssssss'`)[0] }
  assert.deepEqual(s1, { title: 'Dior SS27 (edit) #shorts', is_short: 1, shelf: null, label_v: 'v2s', mfk: 0, view_count: 99, fetched: 1 })
  assert.equal(q(`SELECT title FROM video_fts WHERE rowid = ${ftsRowid('s1sssssssss')}`)[0].title, 'Dior SS27 (edit) #shorts')
  assert.equal(q(`SELECT COUNT(*) AS n FROM videos WHERE video_id = 's2sssssssss'`)[0].n, 0)
  assert.equal(q(`SELECT COUNT(*) AS n FROM video_entities WHERE video_id = 's2sssssssss'`)[0].n, 0)
  assert.equal(q(`SELECT count FROM entities WHERE slug = 'dior'`)[0].count, 7) // neither Short counted: no −1
  assert.equal(q(`SELECT site_videos FROM channels`)[0].site_videos, 5)
  assert.equal(q(`SELECT is_short FROM videos WHERE video_id = 'L1lllllllll'`)[0].is_short, 0)
})

testAsync('a video leaves only when two videos.list replies agree it is gone; a failed second ask removes nothing', async () => {
  const world = () => {
    const sq = shortsDb()
    sq.exec(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, label_v, channel_only, is_short, fetched_at)
        VALUES ('G1ggggggggg', 'UCa', 'Maybe gone', '2026-11-02T00:00:00Z', 900, 'P', 0, 'v2', 0, 0, NULL);
      INSERT INTO ingest_usage (day, kind, n) VALUES ('${ptDay()}', 'refresh_target', 1000)`)
    return sq
  }
  const item = (id) => ({ id, snippet: { channelId: 'UCa', title: `${id} now`, description: '', publishedAt: '2026-11-01T00:00:00Z', liveBroadcastContent: 'none' },
    contentDetails: { duration: 'PT15M', caption: 'false' }, statistics: {}, status: { privacyStatus: 'public', embeddable: true, madeForKids: false } })
  /** second: what the second videos.list call (the ids the first reply left out) answers: ids, or 'fail' */
  const run = async (sq, second) => {
    const kv = new Map()
    const RL = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) }
    const calls = []
    const realFetch = globalThis.fetch
    const realError = console.error
    globalThis.fetch = async (url) => {
      const u = new URL(String(url))
      const ids = (u.searchParams.get('id') ?? '').split(',')
      const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (u.pathname.endsWith('/channels')) return json({ items: ids.map((id) => ({ id, snippet: { title: 'A' }, statistics: {} })) })
      if (u.pathname.endsWith('/videos')) {
        calls.push(ids)
        if (calls.length === 1) return json({ items: ids.filter((id) => id === 'L1lllllllll').map(item) }) // the first reply leaves two out
        if (second === 'fail') throw new Error('network down')
        return json({ items: ids.filter((id) => second.includes(id)).map(item) })
      }
      return new Response('{}', { status: 404 })
    }
    console.error = () => {}
    try {
      return { rep: await runIngest({ DB: d1(sq), RL, INGEST_ENABLED: '1', YOUTUBE_API_KEY: 'test', INGEST_REFRESH_DAYS: '1' }, { source: 'admin', n: 0 }), calls }
    } finally {
      globalThis.fetch = realFetch
      console.error = realError
    }
  }
  const rows = (sq) => sq.prepare(`SELECT video_id, title, fetched_at IS NOT NULL AS fetched FROM videos ORDER BY video_id`).all().map((r) => ({ ...r }))
  // the second reply has s1 but not G1: s1 is refreshed, G1 (missing twice) is removed
  const a = world()
  const ra = await run(a, ['s1sssssssss'])
  assert.deepEqual(ra.calls.map((c) => c.length), [3, 2])
  assert.equal(ra.rep.refresh.removed, 1)
  assert.deepEqual(rows(a), [
    { video_id: 'L1lllllllll', title: 'L1lllllllll now', fetched: 1 },
    { video_id: 's1sssssssss', title: 's1sssssssss now', fetched: 1 },
  ])
  // the second ask fails: neither left-out video is removed, or counted as refreshed
  const b = world()
  const rb = await run(b, 'fail')
  assert.equal(rb.rep.refresh.removed, 0)
  assert.equal(rb.rep.refresh.videos, 1)
  assert.deepEqual(rows(b), [
    { video_id: 'G1ggggggggg', title: 'Maybe gone', fetched: 0 },
    { video_id: 'L1lllllllll', title: 'L1lllllllll now', fetched: 1 },
    { video_id: 's1sssssssss', title: 'Dior SS27 #shorts', fetched: 0 },
  ])
})

testAsync('live re-check: an ended stream becomes an archive and is queued for its label; a stream still upcoming a day past its time leaves', async () => {
  const sq = shortsDb()
  const ago = (ms) => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
  sq.exec(`INSERT INTO videos (video_id, channel_id, title, published_at, scheduled_start, duration_sec, tier, band_rank, label_v, channel_only, is_short, live_status, fetched_at) VALUES
      ('LV1vvvvvvvv', 'UCa', 'Show live', '${ago(7_200_000)}', '${ago(7_200_000)}', 0, 'P', 0, NULL, 0, 0, 'live', NULL),
      ('UP1uuuuuuuu', 'UCa', 'Old premiere', '${ago(4 * 86_400_000)}', '${ago(3 * 86_400_000)}', 0, 'P', 0, NULL, 0, 0, 'upcoming', NULL),
      ('UP2uuuuuuuu', 'UCa', 'Soon', '${ago(86_400_000)}', '${ago(-600_000)}', 0, 'P', 0, NULL, 0, 0, 'upcoming', NULL)`)
  const kv = new Map()
  const RL = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) }
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    const ids = (u.searchParams.get('id') ?? '').split(',')
    const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (!u.pathname.endsWith('/videos')) return json({ items: [] })
    const it = (id) => {
      const ended = id === 'LV1vvvvvvvv'
      const sched = id === 'UP1uuuuuuuu' ? ago(3 * 86_400_000) : id === 'UP2uuuuuuuu' ? ago(-600_000) : ago(7_200_000)
      return { id, snippet: { channelId: 'UCa', title: id, description: '', publishedAt: ago(4 * 86_400_000), liveBroadcastContent: ended ? 'none' : 'upcoming' },
        contentDetails: { duration: ended ? 'PT1H' : 'P0D', caption: 'false' }, statistics: {}, status: { privacyStatus: 'public', embeddable: true, madeForKids: false },
        liveStreamingDetails: { scheduledStartTime: sched, ...(ended ? { actualStartTime: ago(7_200_000) } : {}) } }
    }
    return json({ items: ids.filter((id) => id !== 'L1lllllllll' && id !== 's1sssssssss').map(it) })
  }
  let rep
  try {
    rep = await runIngest({ DB: d1(sq), RL, INGEST_ENABLED: '1', YOUTUBE_API_KEY: 'test', INGEST_REFRESH_MAX_PER_RUN: '0' }, { source: 'admin', n: 0 })
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(rep.ok, true, rep.error)
  assert.deepEqual(rep.live, { checked: 3, ended: 1, removed: 1 })
  const q = (sql) => sq.prepare(sql).all().map((r) => ({ ...r }))
  assert.deepEqual(q(`SELECT video_id, live_status, duration_sec FROM videos WHERE video_id IN ('LV1vvvvvvvv', 'UP1uuuuuuuu', 'UP2uuuuuuuu') ORDER BY video_id`),
    [{ video_id: 'LV1vvvvvvvv', live_status: 'archive', duration_sec: 3600 }, { video_id: 'UP2uuuuuuuu', live_status: 'upcoming', duration_sec: 0 }])
  assert.deepEqual(q(`SELECT video_id, state, reason FROM ingest_videos ORDER BY video_id`), [
    { video_id: 'LV1vvvvvvvv', state: 'label', reason: null },
    { video_id: 'UP1uuuuuuuu', state: 'skip', reason: 'stale_upcoming' },
    { video_id: 'UP2uuuuuuuu', state: 'live', reason: null },
  ])
  assert.equal(JSON.parse(q(`SELECT data FROM ingest_videos WHERE video_id = 'LV1vvvvvvvv'`)[0].data).status, 'archive')
})

testAsync('live topic check: an upcoming stream about something else is channel-only, a fashion one stays, an unanswered one is asked again', async () => {
  const sq = shortsDb()
  const ahead = (ms) => new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const now = ahead(0)
  // fetched just now: the live re-check leaves them alone, so no YouTube call is made
  sq.exec(`INSERT INTO videos (video_id, channel_id, title, published_at, scheduled_start, duration_sec, tier, band_rank, label_v, channel_only, is_short, live_status, fetched_at) VALUES
      ('TP1ttttttttt', 'UCa', 'COKE ADDS LIFE Ep 2', '${now}', '${ahead(86_400_000)}', 0, 'P', 0, NULL, 0, 0, 'upcoming', '${now}'),
      ('TP2ttttttttt', 'UCa', 'Dior SS27 show', '${now}', '${ahead(2 * 86_400_000)}', 0, 'P', 0, NULL, 0, 0, 'upcoming', '${now}'),
      ('TP3ttttttttt', 'UCa', 'Untitled', '${now}', '${ahead(3 * 86_400_000)}', 0, 'P', 0, NULL, 0, 0, 'upcoming', '${now}')`)
  const kv = new Map()
  const RL = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) }
  const asked = []
  const AI = { run: async (_model, body) => {
    asked.push(body.messages[1].content.split('\n').map((l) => JSON.parse(l).id))
    return { response: '{"id":"TP1ttttttttt","rel":1}\n{"id":"TP2ttttttttt","rel":3}' }
  } }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const env = { DB: d1(sq), RL, AI, INGEST_ENABLED: '1', YOUTUBE_API_KEY: 'test', INGEST_REFRESH_MAX_PER_RUN: '0' }
  let rep, rep2
  try {
    rep = await runIngest(env, { source: 'admin', n: 0 })
    rep2 = await runIngest(env, { source: 'admin', n: 0 })
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(rep.ok, true, rep.error)
  assert.equal(rep.live.topic, 2)
  assert.equal(rep.live.hidden, 1)
  assert.deepEqual(asked, [['TP1ttttttttt', 'TP2ttttttttt', 'TP3ttttttttt'], ['TP3ttttttttt']])
  assert.equal(rep2.ok, true, rep2.error)
  assert.deepEqual(sq.prepare(`SELECT video_id, fashion_relevance AS rel, channel_only FROM videos WHERE video_id LIKE 'TP%' ORDER BY video_id`).all().map((r) => ({ ...r })), [
    { video_id: 'TP1ttttttttt', rel: 1, channel_only: 1 },
    { video_id: 'TP2ttttttttt', rel: 3, channel_only: 0 },
    { video_id: 'TP3ttttttttt', rel: null, channel_only: 0 },
  ])
})

testAsync('one channel\'s upload list that cannot be read (403) fails that call only: the run\'s refresh still runs', async () => {
  const sq = shortsDb()
  sq.exec(`INSERT INTO ingest_usage (day, kind, n) VALUES ('${ptDay()}', 'refresh_target', 1000)`)
  const db = d1(sq)
  const kv = new Map()
  const RL = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) }
  const asked = []
  const realFetch = globalThis.fetch
  const realError = console.error
  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    asked.push(u.pathname.split('/').pop())
    const ids = (u.searchParams.get('id') ?? '').split(',')
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } })
    if (u.pathname === '/feeds/videos.xml') return new Response('', { status: 404 }) // the RSS feed is down: the fallback lists
    if (u.pathname.endsWith('/playlistItems')) return json({ error: { code: 403, errors: [{ domain: 'youtube.playlistItem', reason: 'playlistItemsNotAccessible' }] } }, 403)
    if (u.pathname.endsWith('/channels')) return json({ items: ids.map((id) => ({ id, snippet: { title: 'A' }, statistics: {} })) })
    if (u.pathname.endsWith('/videos')) {
      return json({ items: ids.map((id) => ({ id, snippet: { channelId: 'UCa', title: 'T', description: '', publishedAt: '2026-11-01T00:00:00Z', liveBroadcastContent: 'none' },
        contentDetails: { duration: 'PT15M', caption: 'false' }, statistics: {}, status: { privacyStatus: 'public', embeddable: true, madeForKids: false } })) })
    }
    return new Response('{}', { status: 404 })
  }
  console.error = () => {}
  try {
    const rep = await runIngest({ DB: db, RL, INGEST_ENABLED: '1', YOUTUBE_API_KEY: 'test', INGEST_REFRESH_DAYS: '1' }, { source: 'admin' })
    assert.equal(rep.ok, true, rep.error)
    assert.equal(rep.stopped, undefined)
    assert.equal(rep.rss.failed, 1)
    assert.equal(rep.rss.fallback, 0)
    assert.equal(rep.refresh.videos, 2, 'the refresh still asked videos.list')
  } finally {
    globalThis.fetch = realFetch
    console.error = realError
  }
  assert.ok(asked.includes('playlistItems') && asked.includes('videos'))
})

// ---------------------------------------------------------------- new Shorts (INGEST_SHORTS)

test('Shorts rows and rules: export_d1 real_shorts view, fetch outcomes, refresh reserve, model input', () => {
  const ch = { channel_id: 'UCa', name: 'A', tier: 'P', band_rank: 0, region: 'fr', language: 'fr' }
  const v = { video_id: 's1sssssssss', channel_id: 'UCa', title: 'T #shorts', description: 'd', published_at: '2026-11-14T00:00:00Z', duration_sec: 30,
    view_count: 1, has_caption: 0, thumbnail: null, scheduled_start: null, actual_start: '2026-11-14T00:00:00Z', mfk: 1, tags: [], privacy: 'public',
    embeddable: 1, live_broadcast: 'none', is_live: 0 }
  // same skips and channel-only rules as a long video; never a shelf; the Worker's own label version
  assert.equal(shortView({ fmt: 'haul', rel: 3, com: 'selling' }).skip, 'selling')
  assert.equal(shortView({ fmt: 'vlog', rel: 0, com: 'none' }).skip, 'rel0')
  const lv = shortView({ fmt: 'runway', rel: 3, com: 'none', time: 'timeless', cat: ['makeup'], houses: ['Dior'] })
  assert.deepEqual([lv.pv, lv.shelf, lv.channel_only, lv.evergreen, lv.facts], ['v2sw', null, 0, 3, 'Dior'])
  assert.equal(shortView({ fmt: 'runway', rel: 1 }).channel_only, 1)
  const r = shortRow(v, ch, lv, 'now').row // a finished vertical stream (actual_start) is still live_status 'none'
  assert.deepEqual([r.label_v, r.shelf, r.live_status, r.mfk, r.fetched_at, r.content_type, r.fashion_relevance], ['v2sw', null, 'none', 1, 'now', 'runway', 3])
  const now = Date.parse('2026-11-15T00:00:00Z')
  assert.equal(shortOutcome(v, true, now), 'label')
  assert.equal(shortOutcome(undefined, true, now), 'skip:missing')
  assert.equal(shortOutcome({ ...v, privacy: 'unlisted' }, true, now), 'skip:private')
  assert.equal(shortOutcome({ ...v, embeddable: 0 }, true, now), 'skip:not_embeddable')
  assert.equal(shortOutcome(v, false, now), 'skip:channel')
  assert.equal(shortOutcome({ ...v, live_broadcast: 'upcoming', duration_sec: 0, is_live: 1 }, true, now), 'skip:short_live')
  assert.equal(shortOutcome({ ...v, duration_sec: 0, is_live: 1 }, true, now), 'skip:short_live') // ended, still processing
  // reserve = units the refresh still needs today (bounded by its per-run size over the runs left) + 20
  const u = (o) => ({ has: (k) => k in o, get: (k) => o[k] ?? 0 })
  assert.equal(refreshReserve({ refreshMaxPerRun: 500 }, u({}), 0), 20)
  assert.equal(refreshReserve({ refreshMaxPerRun: 500 }, u({ refresh_target: 50_000, refreshed: 10_000 }), 0), 820)
  assert.equal(refreshReserve({ refreshMaxPerRun: 50 }, u({ refresh_target: 62_000, refreshed: 0 }), 720), 164) // 144 runs × 50 rows
  assert.equal(refreshReserve({ refreshMaxPerRun: 500 }, u({ refresh_target: 100, refreshed: 900 }), 0), 20)
  // Shorts mode of label_batch.video_line: descriptions cut at 300 characters
  assert.equal(JSON.parse(videoLine({ ...v, channel_name: 'A', tier: 'P', region: '', language: '', description: 'x'.repeat(400), tags: [], live: false },
    new Set(), 300)).desc.length, 302)
  assert.ok(LABEL_SYSTEM_SHORTS.length < LABEL_SYSTEM_V2.length * 0.6)
  for (const k of ['fmt:', 'rel:', 'com:', 'time:', 'houses:', 'people:', 'credits:', 'seasons:', 'reup:', 'nsfw:']) assert.ok(LABEL_SYSTEM_SHORTS.includes(k), k)
})

/** A small world for runIngest: one feed per channel, videos.list, the Shorts probe, playlistItems and Workers AI, all
 *  mocked; every outside call is logged. */
const SHORTS_FIX = {
  L1: { title: 'Dior FW26 show, full', dur: 'PT15M' },
  S1: { short: true, title: 'Dior SS27 #shorts #runway', dur: 'PT30S', label: { fmt: 'runway', rel: 3, com: 'none', time: 'seasonal', houses: ['Dior'], designers: ['Jane Doe'] } },
  S2: { short: true, title: 'Shop my faves #shorts', dur: 'PT20S', label: { fmt: 'haul', rel: 3, com: 'selling', time: 'breaking' } },
  S3: { short: true, title: 'My cat #shorts', dur: 'PT15S', label: { fmt: 'vlog', rel: 0, com: 'none', time: 'breaking' } },
  S4: { short: true, title: 'Day in Paris #shorts', dur: 'PT40S', label: { fmt: 'vlog', rel: 1, com: 'none', time: 'breaking', city: 'Paris' } },
  S5: { short: true, title: 'Private', dur: 'PT10S', privacy: 'private' },
  S6: { short: true, title: 'Vertical live soon', dur: 'P0D', lbc: 'upcoming' },
  S7: { short: true, gone: true },
  S9: { short: true, title: 'Old Short', dur: 'PT10S', published: '2026-10-01T00:00:00Z' },
  P1: { probe: true, title: 'Quick look', dur: 'PT45S', label: { fmt: 'lookbook', rel: 3, com: 'none', time: 'seasonal', items: ['coat'] } },
  L2: { channel: 'UCb', title: 'Atelier tour', dur: 'PT20M', list: 'UULF' },
  S8: { channel: 'UCb', short: true, list: 'UUSH', title: 'Backstage #shorts', dur: 'PT25S', label: { fmt: 'backstage', rel: 3, com: 'none', time: 'seasonal', nsfw: true } },
}
const vid = (k) => (k + 'x'.repeat(11)).slice(0, 11)
const LONG_LABEL = { fmt: 'runway', rel: 3, com: 'none', time: 'seasonal', houses: ['Dior'] }

function shortsWorld(vars = {}) {
  const sq = new DatabaseSync(':memory:')
  migrate(sq)
  sq.exec(`INSERT INTO channels (channel_id, name, tier, band, band_rank, score, site_videos) VALUES ('UCa', 'A', 'P', '主推', 0, 90, 5), ('UCb', 'B', 'K', '收录', 1, 80, 0);
    INSERT INTO entities (slug, type, name, count, facets) VALUES ('dior', 'house', 'Dior', 7, NULL);
    INSERT INTO meta (key, value) VALUES ('exported_at', '2026-11-10T00:00:00Z')`)
  const db = d1(sq)
  const kv = new Map()
  const RL = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) }
  const log = { api: [], probes: [], feeds: [], ai: [] }
  const entry = (k) => `<entry><yt:videoId>${vid(k)}</yt:videoId><link rel="alternate" href="https://www.youtube.com/${SHORTS_FIX[k].short ? 'shorts/' : 'watch?v='}${vid(k)}"/><published>${SHORTS_FIX[k].published ?? '2026-11-14T10:00:00+00:00'}</published></entry>`
  const item = (k) => {
    const f = SHORTS_FIX[k]
    return { id: vid(k), snippet: { channelId: f.channel ?? 'UCa', title: f.title, description: `About ${f.title}\n${'more words '.repeat(60)}`, publishedAt: f.published ?? '2026-11-14T10:00:00Z',
      liveBroadcastContent: f.lbc ?? 'none', tags: ['fashion'] }, contentDetails: { duration: f.dur, caption: 'false' }, statistics: { viewCount: '5' },
    status: { privacyStatus: f.privacy ?? 'public', embeddable: true, madeForKids: false }, ...(f.lbc ? { liveStreamingDetails: { scheduledStartTime: '2026-11-20T00:00:00Z' } } : {}) }
  }
  const byId = new Map(Object.keys(SHORTS_FIX).map((k) => [vid(k), k]))
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } })
  const fetchMock = async (url, init) => {
    const u = new URL(String(url))
    if (u.hostname === 'www.youtube.com' && u.pathname === '/feeds/videos.xml') {
      const cid = u.searchParams.get('channel_id')
      log.feeds.push(cid)
      if (cid === 'UCb') return new Response('not found', { status: 404 })
      return new Response(`<feed>${Object.keys(SHORTS_FIX).filter((k) => !SHORTS_FIX[k].channel).map(entry).join('')}</feed>`, { status: 200 })
    }
    if (u.hostname === 'www.youtube.com' && u.pathname.startsWith('/shorts/')) {
      const k = byId.get(u.pathname.slice(8))
      log.probes.push(k)
      return new Response(null, { status: SHORTS_FIX[k]?.probe ? 200 : 303 })
    }
    const ep = u.pathname.split('/').pop()
    log.api.push(ep === 'playlistItems' ? `playlistItems:${u.searchParams.get('playlistId').slice(0, 4)}` : ep)
    if (ep === 'channels') return json({ items: (u.searchParams.get('id') ?? '').split(',').map((id) => ({ id, snippet: { title: id }, statistics: {} })) })
    if (ep === 'playlistItems') {
      const prefix = u.searchParams.get('playlistId').slice(0, 4)
      return json({ items: Object.keys(SHORTS_FIX).filter((k) => SHORTS_FIX[k].list === prefix).map((k) => ({ contentDetails: { videoId: vid(k), videoPublishedAt: '2026-11-14T10:00:00Z' } })) })
    }
    if (ep === 'videos') {
      const ids = (u.searchParams.get('id') ?? '').split(',')
      return json({ items: ids.filter((id) => byId.has(id) && !SHORTS_FIX[byId.get(id)].gone).map((id) => item(byId.get(id))) })
    }
    return new Response('{}', { status: 404, headers: init?.headers })
  }
  const AI = {
    run: async (model, input) => {
      const [system, user] = input.messages.map((m) => m.content)
      const ids = user.split('\n').slice(1).map((l) => JSON.parse(l).id)
      log.ai.push({ system: system === LABEL_SYSTEM_SHORTS ? 'shorts' : system === LABEL_SYSTEM_V2 ? 'v2' : '?', ids: ids.map((id) => byId.get(id)), user })
      const out = ids.map((id) => JSON.stringify({ id, ...(SHORTS_FIX[byId.get(id)].label ?? LONG_LABEL) })).join('\n')
      return { response: out, usage: { prompt_tokens: 100 * ids.length, completion_tokens: 40 * ids.length } }
    },
  }
  const env = { DB: db, RL, AI, INGEST_ENABLED: '1', YOUTUBE_API_KEY: 'test', INGEST_YT_UNITS_DAY: '1000', INGEST_REFRESH_MAX_PER_RUN: '0', INGEST_FALLBACK_UNITS_DAY: '20', ...vars }
  const run = async (o = {}) => {
    const real = globalThis.fetch
    globalThis.fetch = fetchMock
    try {
      return await runIngest(env, { source: 'admin', ...o })
    } finally {
      globalThis.fetch = real
    }
  }
  const q = (sql) => sq.prepare(sql).all().map((r) => ({ ...r }))
  return { sq, db, env, run, q, log, fetchMock }
}

testAsync('label caps count the videos the model answered: failing sends take nothing of the day (long videos and Shorts)', async () => {
  const quiet = console.error
  console.error = () => {}
  try {
    const usageOf = (w) => Object.fromEntries(w.q(`SELECT kind, n FROM ingest_usage WHERE kind IN ('label_videos', 'shorts_label')`).map((r) => [r.kind, r.n]))
    const down = { run: async () => { throw new Error('AI 3040: capacity') } }
    const w = shortsWorld({ AI: down, INGEST_SHORTS: '1' })
    const r1 = await w.run() // the long videos' request fails; the Shorts are staged for the next run
    assert.equal(r1.label.failed_requests, r1.label.requests)
    assert.ok(r1.label.videos >= 2, 'sent')
    const r2 = await w.run() // the Shorts' requests fail (the long videos wait an hour before their retry)
    assert.ok(r2.shorts.label.requests >= 1 && r2.shorts.label.failed_requests === r2.shorts.label.requests, JSON.stringify(r2.shorts.label))
    assert.deepEqual(usageOf(w), {}, 'nothing counted against the caps')
    // the model answers: what it was sent counts
    const ok = shortsWorld({ INGEST_SHORTS: '1' })
    await ok.run()
    await ok.run()
    const u = usageOf(ok)
    assert.equal(u.label_videos, 2)
    assert.ok(u.shorts_label >= 1, JSON.stringify(u))
  } finally {
    console.error = quiet
  }
})

testAsync('label-down alert: runs that sent no label request leave the streak as it is', async () => {
  const sq = new DatabaseSync(':memory:')
  migrate(sq)
  const kv = new Map([[`report:${etDay()}`, '1']])
  const env = { DB: d1(sq), RL: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) }, BARK_KEY: 'k' }
  const sent = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body).title)
    return new Response('{"code":200}', { status: 200 })
  }
  const run = (requests, failed) => afterIngest(env, { ok: true, skipped: false, stopped: '', rss: { aborted: false }, label: { requests, failed_requests: failed } })
  try {
    await run(1, 1)
    await run(0, 0) // nothing was due (retries wait 1 h / 6 h): says nothing
    await run(2, 2)
    await run(0, 0)
    assert.deepEqual(sent, [])
    await run(1, 1) // the third failing run in a row
    assert.deepEqual(sent, ['FashionTube: the labeling model keeps failing'])
    // a run whose requests were answered still clears it
    kv.delete('alert:label_down')
    await run(1, 0)
    await run(1, 1)
    await run(1, 1)
    assert.equal(sent.length, 1)
  } finally {
    globalThis.fetch = real
  }
})

testAsync('the run lock: two runs started together, one goes on and the other is skipped as busy; the lock is a compare-and-set row', async () => {
  const { LOCK_MS, takeLock, freeLock } = await import('./ingest.ts')
  const w = shortsWorld()
  const real = globalThis.fetch
  globalThis.fetch = w.fetchMock
  try {
    const [a, b] = await Promise.all([runIngest(w.env, { source: 'cron' }), runIngest(w.env, { source: 'admin' })])
    assert.deepEqual([a.skipped, b.skipped], [undefined, 'busy'], 'only one of two overlapping runs')
    assert.equal(a.ok, true, a.error)
    // the counters were added once: two long videos labeled by the one run
    assert.equal(w.q(`SELECT n FROM ingest_usage WHERE kind = 'label_videos'`)[0]?.n, 2)
    // the lock is freed at the end: the next run goes on
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM meta WHERE key = 'ingest:lock'`)[0].n, 0)
    const c = await runIngest(w.env, { source: 'cron' })
    assert.equal(c.skipped, undefined)
    // a run that died: its lock holds LOCK_MS, then the next run takes it over
    const t = Date.now()
    const dead = await takeLock(w.db, 'cron:dead', t)
    assert.ok(dead)
    assert.equal(await takeLock(w.db, 'cron:next', t + LOCK_MS - 1), null, 'still held')
    assert.equal((await runIngest(w.env, { source: 'cron' })).skipped, 'busy')
    const next = await takeLock(w.db, 'cron:next', t + LOCK_MS + 1)
    assert.ok(next, 'taken over once its time is up')
    // the dead run freeing late does not free the lock the next run holds
    await freeLock(w.db, dead)
    assert.equal(await takeLock(w.db, 'cron:third', t + LOCK_MS + 2), null)
    await freeLock(w.db, next)
    assert.ok(await takeLock(w.db, 'cron:third', t + LOCK_MS + 2))
    // a value that is not ours (a row written by hand, not JSON) never blocks the update for good
    w.sq.exec(`UPDATE meta SET value = 'by hand' WHERE key = 'ingest:lock'`)
    assert.ok(await takeLock(w.db, 'cron:fourth', t))
    // a dry run takes no lock
    assert.equal((await runIngest(w.env, { source: 'admin', dry: true })).skipped, undefined)
  } finally {
    globalThis.fetch = real
  }
})

testAsync('INGEST_SHORTS off: Shorts in feeds are counted and skipped, nothing of theirs is staged, fetched or labeled', async () => {
  const w = shortsWorld()
  const r1 = await w.run()
  const r2 = await w.run()
  assert.equal(r1.ok && r2.ok, true, r1.error ?? r2.error)
  assert.equal('shorts' in r1 || 'shorts' in r2, false)
  assert.equal(r1.rss.shorts, 8) // S1-S7 and the old S9 in UCa's feed
  assert.equal(r1.discovered, 3) // L1, P1 from the feed, L2 from UULF (UCb's feed fails)
  assert.deepEqual(r1.fetch, { label: 2, 'skip:short': 1 }) // P1: the probe says Short
  assert.deepEqual(w.log.api.filter((a) => a.startsWith('playlistItems')), ['playlistItems:UULF']) // no UUSH
  assert.deepEqual(w.q(`SELECT state, COUNT(*) AS n FROM ingest_videos GROUP BY state ORDER BY state`), [{ state: 'skip', n: 1 }])
  assert.deepEqual(w.log.ai.map((c) => [c.system, c.ids.join(',')]), [['v2', 'L1,L2']])
  assert.deepEqual(w.q(`SELECT video_id, is_short, label_v FROM videos ORDER BY video_id`), [{ video_id: vid('L1'), is_short: 0, label_v: 'v2' }, { video_id: vid('L2'), is_short: 0, label_v: 'v2' }])
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM ingest_usage WHERE kind LIKE 'shorts%'`)[0].n, 0)
  assert.equal((await ingestStatus(w.env)).shorts.enabled, false)
})

testAsync('a labeled row keeps the time its API data was fetched as fetched_at, not the time it was labeled', async () => {
  // the pure rule: the data's own fetch time; else the staging row's created_at (never later than the fetch); never the future
  assert.equal(fetchedAt({ s: { created_at: '2026-11-01T00:00:00Z' }, v: { fetched_at: '2026-11-02T00:00:00Z' } }, '2026-11-25T00:00:00Z'), '2026-11-02T00:00:00Z')
  assert.equal(fetchedAt({ s: { created_at: '2026-11-01T00:00:00Z' }, v: {} }, '2026-11-25T00:00:00Z'), '2026-11-01T00:00:00Z')
  assert.equal(fetchedAt({ s: {}, v: {} }, '2026-11-25T00:00:00Z'), '2026-11-25T00:00:00Z')
  assert.equal(fetchedAt({ s: {}, v: { fetched_at: '2027-01-01T00:00:00Z' } }, '2026-11-25T00:00:00Z'), '2026-11-25T00:00:00Z')
  // a Short staged weeks ago (before the data carried its fetch time) and one staged with it: both written with those times
  const w = shortsWorld({ INGEST_SHORTS: '1' })
  const data = (k, extra = {}) => JSON.stringify({ video_id: vid(k), channel_id: 'UCa', title: SHORTS_FIX[k].title, description: 'd', published_at: '2026-11-01T00:00:00Z',
    duration_sec: 30, view_count: 1, has_caption: 0, thumbnail: null, scheduled_start: null, actual_start: null, mfk: 0, tags: [], privacy: 'public',
    embeddable: 1, live_broadcast: 'none', is_live: 0, status: 'none', ...extra })
  const stage = w.sq.prepare(`INSERT INTO ingest_videos (video_id, channel_id, state, reason, attempts, data, created_at, updated_at) VALUES (?, 'UCa', 'label_short', NULL, 0, ?, ?, ?)`)
  stage.run(vid('S1'), data('S1'), '2026-11-02T00:00:00Z', '2026-11-03T00:00:00Z')
  stage.run(vid('S4'), data('S4', { fetched_at: '2026-11-20T05:00:00Z' }), '2026-11-20T04:00:00Z', '2026-11-20T05:00:00Z')
  const r = await w.run({ n: 0 })
  assert.equal(r.ok, true, r.error)
  assert.deepEqual(w.q(`SELECT video_id, fetched_at FROM videos WHERE is_short = 1 ORDER BY video_id`),
    [{ video_id: vid('S1'), fetched_at: '2026-11-02T00:00:00Z' }, { video_id: vid('S4'), fetched_at: '2026-11-20T05:00:00Z' }])
})

testAsync('label retries wait 1 h, then 6 h: a short Workers AI outage spends one attempt, a batch that always fails is dropped', async () => {
  const w = shortsWorld({ INGEST_SHORTS: '1' })
  const data = (k, dur) => JSON.stringify({ video_id: vid(k), channel_id: 'UCa', title: SHORTS_FIX[k].title, description: 'd', published_at: '2026-11-14T10:00:00Z',
    duration_sec: dur, view_count: 1, has_caption: 0, thumbnail: null, scheduled_start: null, actual_start: null, mfk: 0, tags: [], privacy: 'public',
    embeddable: 1, live_broadcast: 'none', is_live: 0, status: 'none', fetched_at: '2026-11-14T11:00:00Z' })
  const stage = w.sq.prepare(`INSERT INTO ingest_videos (video_id, channel_id, state, reason, attempts, data, created_at, updated_at) VALUES (?, 'UCa', ?, NULL, 0, ?, '2026-11-14T11:00:00Z', '2026-11-14T11:00:00Z')`)
  stage.run(vid('L1'), 'label', data('L1', 900))
  stage.run(vid('S1'), 'label_short', data('S1', 30))
  const age = (hours) => w.sq.exec(`UPDATE ingest_videos SET updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', updated_at, '-${hours} hours') WHERE state LIKE 'label%'`)
  const sent = []
  const working = w.env.AI
  const quiet = console.error
  console.error = () => {}
  try {
    // an outage of four runs: one attempt each, the next one not before an hour has passed
    w.env.AI = { run: async (model, input) => (sent.push(input.messages[1].content.split('\n').length - 1), Promise.reject(new Error('upstream 503'))) }
    for (let i = 0; i < 4; i++) assert.equal((await w.run({ n: 0 })).ok, true)
    assert.deepEqual(sent, [1, 1])
    assert.deepEqual(w.q(`SELECT video_id, state, attempts FROM ingest_videos ORDER BY video_id`),
      [{ video_id: vid('L1'), state: 'label', attempts: 1 }, { video_id: vid('S1'), state: 'label_short', attempts: 1 }])
    // an hour later the model answers: both are labeled
    w.env.AI = working
    age(2)
    await w.run({ n: 0 })
    assert.deepEqual(w.q(`SELECT video_id, label_v FROM videos WHERE video_id IN ('${vid('L1')}', '${vid('S1')}') ORDER BY video_id`),
      [{ video_id: vid('L1'), label_v: 'v2' }, { video_id: vid('S1'), label_v: 'v2sw' }])
    // a Short whose request always fails: attempts at 0 h, 1 h and 7 h, then dropped (never listed)
    stage.run(vid('S4'), 'label_short', data('S4', 40))
    w.env.AI = { run: async () => Promise.reject(new Error('bad batch')) }
    await w.run({ n: 0 })
    await w.run({ n: 0 })
    assert.equal(w.q(`SELECT attempts FROM ingest_videos WHERE video_id = '${vid('S4')}'`)[0].attempts, 1)
    age(2)
    await w.run({ n: 0 })
    assert.equal(w.q(`SELECT attempts FROM ingest_videos WHERE video_id = '${vid('S4')}'`)[0].attempts, 2)
    age(2)
    await w.run({ n: 0 })
    assert.equal(w.q(`SELECT attempts FROM ingest_videos WHERE video_id = '${vid('S4')}'`)[0].attempts, 2, 'the third attempt waits 6 hours')
    age(5)
    await w.run({ n: 0 })
  } finally {
    console.error = quiet
    w.env.AI = working
  }
  assert.deepEqual(w.q(`SELECT state, reason FROM ingest_videos WHERE video_id = '${vid('S4')}'`), [{ state: 'skip', reason: 'label_failed' }])
})

testAsync('INGEST_SHORTS on: Shorts staged, fetched after the refresh, labeled after long videos with the Shorts prompt, filtered, written as the export would', async () => {
  const w = shortsWorld({ INGEST_SHORTS: '1' })
  const r1 = await w.run()
  assert.equal(r1.ok, true, r1.error)
  assert.equal(r1.discovered, 3) // long candidates only
  assert.equal(r1.rss.old, 1) // S9 is older than INGEST_SINCE
  assert.deepEqual(r1.fetch, { label: 2, short: 1 }) // P1: the probe says Short -> labeled as a Short
  assert.deepEqual(w.log.api.filter((a) => a.startsWith('playlistItems')), ['playlistItems:UULF', 'playlistItems:UUSH']) // UCb's feed failed
  assert.equal(r1.shorts.found, 9) // S1-S8 (S8 from UUSH) and P1
  assert.equal(r1.shorts.lists, 1)
  assert.deepEqual(r1.shorts.fetch, { label: 5, 'skip:private': 1, 'skip:short_live': 1, 'skip:missing': 1 })
  assert.equal(r1.shorts.reserve, 20)
  // the run's own order: long videos fetched and labeled first; Shorts fetched last, after the refresh. P1 came out of
  // the long fetch already fetched, so it is labeled in this run, in a request after the long one.
  assert.deepEqual(w.log.api.filter((a) => a !== 'playlistItems:UULF' && a !== 'playlistItems:UUSH'), ['videos', 'channels', 'videos', 'videos'])
  assert.deepEqual(w.log.ai.map((c) => [c.system, c.ids.join(',')]), [['v2', 'L1,L2'], ['shorts', 'P1']])
  const r2 = await w.run()
  assert.equal(r2.ok, true, r2.error)
  assert.equal(w.log.ai.length, 3)
  const call = w.log.ai[2]
  assert.equal(call.system, 'shorts')
  assert.deepEqual(call.ids.sort(), ['S1', 'S2', 'S3', 'S4', 'S8'])
  for (const line of [...w.log.ai[1].user.split('\n').slice(1), ...call.user.split('\n').slice(1)]) {
    const o = JSON.parse(line)
    assert.ok(o.desc.length <= 302 && !('live' in o), line) // Shorts mode: 300 chars, never "live"
  }
  assert.deepEqual({ ...r2.shorts.label, usd: 0 }, { videos: 5, requests: 1, ok: 5, missing: 0, failed_requests: 0, skipped: 2, gave_up: 0, in_tok: 500, out_tok: 200, usd: 0 })
  assert.deepEqual([r1.shorts.written + r2.shorts.written, r1.shorts.channel_only + r2.shorts.channel_only], [4, 2]) // S4 rel 1, S8 nsfw: channel-only
  // rows: what export_d1.py --shorts-only writes (is_short 1, no shelf, live_status none, label_v = this prompt's version)
  assert.deepEqual(w.q(`SELECT video_id, is_short, shelf, live_status, label_v, channel_only, content_type, mfk, fetched_at IS NOT NULL AS f, embedded_at
      FROM videos WHERE is_short = 1 ORDER BY video_id`), [
    { video_id: vid('P1'), is_short: 1, shelf: null, live_status: 'none', label_v: 'v2sw', channel_only: 0, content_type: 'lookbook', mfk: 0, f: 1, embedded_at: null },
    { video_id: vid('S1'), is_short: 1, shelf: null, live_status: 'none', label_v: 'v2sw', channel_only: 0, content_type: 'runway', mfk: 0, f: 1, embedded_at: null },
    { video_id: vid('S4'), is_short: 1, shelf: null, live_status: 'none', label_v: 'v2sw', channel_only: 1, content_type: 'vlog', mfk: 0, f: 1, embedded_at: null },
    { video_id: vid('S8'), is_short: 1, shelf: null, live_status: 'none', label_v: 'v2sw', channel_only: 1, content_type: 'backstage', mfk: 0, f: 1, embedded_at: null },
  ])
  assert.equal(w.q(`SELECT title FROM video_fts WHERE rowid = ${ftsRowid(vid('S1'))}`)[0].title, 'Dior SS27 #shorts #runway')
  // names: an existing page is linked without a count; a new name waits nowhere (Shorts never make pages); site_videos = long only
  assert.deepEqual(w.q(`SELECT slug, video_id FROM video_entities WHERE video_id IN ('${vid('S1')}', '${vid('S4')}')`), [{ slug: 'dior', video_id: vid('S1') }])
  assert.equal(w.q(`SELECT count FROM entities WHERE slug = 'dior'`)[0].count, 9) // 7 + L1 + L2 (long videos)
  assert.deepEqual(w.q(`SELECT DISTINCT video_id FROM entity_pending`).filter((r) => !/^L/.test(r.video_id)), [])
  assert.deepEqual(w.q(`SELECT channel_id, site_videos FROM channels ORDER BY channel_id`), [{ channel_id: 'UCa', site_videos: 6 }, { channel_id: 'UCb', site_videos: 1 }])
  assert.deepEqual(w.q(`SELECT prompt_version, COUNT(*) AS n FROM labels GROUP BY prompt_version ORDER BY prompt_version`), [{ prompt_version: 'v2', n: 2 }, { prompt_version: 'v2sw', n: 6 }])
  // dropped and skipped Shorts are remembered (the feed does not bring them back); nothing waits
  assert.deepEqual(w.q(`SELECT state, reason, COUNT(*) AS n FROM ingest_videos GROUP BY state, reason ORDER BY reason`), [
    { state: 'skip', reason: 'missing', n: 1 }, { state: 'skip', reason: 'private', n: 1 }, { state: 'skip', reason: 'rel0', n: 1 },
    { state: 'skip', reason: 'selling', n: 1 }, { state: 'skip', reason: 'short_live', n: 1 }])
  // counters per day: status and the daily report
  const st = await ingestStatus(w.env)
  const day = st.shorts.days[etDay()]
  assert.deepEqual([day.found, day.label, day.listed, day.chonly, day.dropped, day.skipped, day.ai_in, day.ai_out], [9, 6, 2, 2, 2, 3, 600, 240])
  assert.equal(st.shorts.days[ptDay()].units, 3) // UUSH list + videos.list + its second ask for the missing S7 (PT day)
  const r3 = await w.run() // nothing left: no model call, no Shorts units
  assert.equal(w.log.ai.length, 3)
  assert.equal(r3.shorts.units, 0)
  // the 30-day refresh takes the new Shorts like any row (fetched_at order) and keeps what makes them Shorts
  w.sq.exec(`UPDATE videos SET fetched_at = '2026-10-20T00:00:00Z' WHERE is_short = 1;
    INSERT INTO ingest_usage (day, kind, n) VALUES ('${ptDay()}', 'refresh_target', 100000) ON CONFLICT(day, kind) DO UPDATE SET n = excluded.n`)
  w.env.INGEST_REFRESH_MAX_PER_RUN = '4'
  const r4 = await w.run()
  assert.equal(r4.refresh.videos, 4)
  assert.deepEqual(w.q(`SELECT COUNT(*) AS n FROM videos WHERE is_short = 1 AND label_v = 'v2sw' AND shelf IS NULL AND fetched_at > '2026-11-01'`), [{ n: 4 }])
})

testAsync('takedown: dry run reports, the real one removes and blocks for good (feed, prune, staging, writes)', async () => {
  const w = shortsWorld({ INGEST_SHORTS: '1' })
  const quiet = [console.error, console.log]
  console.error = () => {}
  console.log = () => {}
  try {
    await w.run()
    await w.run()
    const onSite = () => w.q(`SELECT video_id FROM videos ORDER BY video_id`).map((r) => r.video_id)
    const before = onSite()
    assert.ok(before.includes(vid('L1')) && before.includes(vid('S1')))
    assert.equal(w.q(`SELECT count FROM entities WHERE slug = 'dior'`)[0].count, 9)
    const ids = [vid('L1'), vid('S1'), 'Zz0zzzzzzzz', 'not-an-id']
    // dry: what would go, nothing written
    const dry = await takedownVideos(w.env, ids, { dry: true })
    assert.deepEqual(dry.items.map((i) => [i.video_id, i.on_site, i.is_short, i.channel_id, i.names.join(',')]), [
      [vid('L1'), true, false, 'UCa', 'dior'], [vid('S1'), true, true, 'UCa', 'dior'], ['Zz0zzzzzzzz', false, null, null, ''],
    ])
    assert.deepEqual([dry.removed, dry.blocked], [0, 0])
    assert.deepEqual(onSite(), before)
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM ingest_videos WHERE state = 'takedown'`)[0].n, 0)
    // real: the rows go like a gone video (L1 is long and listed: −1 on its page and its channel), all three are blocked
    const rep = await takedownVideos(w.env, ids, { dry: false })
    assert.deepEqual([rep.removed, rep.blocked], [2, 3])
    assert.deepEqual(onSite(), before.filter((id) => id !== vid('L1') && id !== vid('S1')))
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM video_fts WHERE video_id IN ('${vid('L1')}', '${vid('S1')}')`)[0].n, 0)
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM video_entities WHERE video_id IN ('${vid('L1')}', '${vid('S1')}')`)[0].n, 0)
    assert.equal(w.q(`SELECT count FROM entities WHERE slug = 'dior'`)[0].count, 8)
    assert.equal(w.q(`SELECT site_videos FROM channels WHERE channel_id = 'UCa'`)[0].site_videos, 5)
    assert.deepEqual(w.q(`SELECT video_id, channel_id, state, reason FROM ingest_videos WHERE state = 'takedown' ORDER BY video_id`), [
      { video_id: vid('L1'), channel_id: 'UCa', state: 'takedown', reason: 'takedown' },
      { video_id: vid('S1'), channel_id: 'UCa', state: 'takedown', reason: 'takedown' },
      { video_id: 'Zz0zzzzzzzz', channel_id: '', state: 'takedown', reason: 'takedown' },
    ])
    // another removal (e.g. the refresh finding it gone) does not turn it back into a skip that the prune would drop
    await removeVideos(w.env, [{ video_id: vid('L1'), channel_id: 'UCa' }], 'gone', newReport('admin', false))
    // the 04:00 prune drops skip rows after 180 days, never a takedown
    w.sq.exec(`UPDATE ingest_videos SET updated_at = '2020-01-01T00:00:00Z'`)
    await pruneIngest(w.db)
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM ingest_videos WHERE state = 'skip'`)[0].n, 0)
    assert.equal((await takenDown(w.db, [vid('L1'), vid('S1'), 'Zz0zzzzzzzz', vid('L2')])).size, 3)
    // the feeds still list L1 and S1: later passes (discovery, Shorts, refresh) never bring them back
    w.sq.exec(`UPDATE videos SET fetched_at = '2026-10-20T00:00:00Z'`)
    w.env.INGEST_REFRESH_MAX_PER_RUN = '50'
    await w.run()
    await w.run({ channels: ['UCa'], deep: true })
    assert.ok(!onSite().includes(vid('L1')) && !onSite().includes(vid('S1')))
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM ingest_videos WHERE state = 'takedown'`)[0].n, 3)
    // and a write that reaches one anyway (a pass that staged it before the takedown) leaves it out
    const ch = { channel_id: 'UCa', name: 'A', tier: 'P', band_rank: 0, region: null, language: null }
    const api = apiVideo({ id: vid('L1'), snippet: { channelId: 'UCa', title: 'back?', description: '', publishedAt: '2026-11-14T10:00:00Z', liveBroadcastContent: 'none' },
      contentDetails: { duration: 'PT15M', caption: 'false' }, statistics: {}, status: { privacyStatus: 'public', embeddable: true, madeForKids: false } })
    const lv = labelView(cleanLabel(LONG_LABEL)[0])
    const r = newReport('admin', false)
    await writeVideos(w.db, [finalRow(api, ch, lv, 'none', 'now')], r)
    await writeShorts(w.db, [shortRow({ ...api, video_id: vid('S1') }, ch, shortView(cleanLabel(LONG_LABEL)[0]), 'now')], r)
    assert.equal(r.written, 0)
    assert.ok(!onSite().includes(vid('L1')) && !onSite().includes(vid('S1')))
    assert.equal(w.q(`SELECT count FROM entities WHERE slug = 'dior'`)[0].count, 8)
  } finally {
    ;[console.error, console.log] = quiet
  }
})

testAsync('INGEST_SHORTS caps and priority: its own daily label cap; no Shorts units while the refresh still needs them', async () => {
  const w = shortsWorld({ INGEST_SHORTS: '1', INGEST_SHORTS_LABEL_DAY: '2' })
  const r1 = await w.run() // P1 (from the long fetch) is labeled in the first run
  const r2 = await w.run()
  assert.deepEqual([r1.shorts.label.videos, r2.shorts.label.videos], [1, 1])
  assert.ok(r2.caps_hit.includes('shorts_label'))
  assert.equal(r2.label.videos, 0) // INGEST_LABEL_DAY is counted apart
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM ingest_videos WHERE state = 'label_short'`)[0].n, 4)
  assert.equal(w.q(`SELECT n FROM ingest_usage WHERE kind = 'shorts_label'`)[0].n, 2)
  // a tight unit budget: the refresh still needs its units today, so the staged Shorts wait; long videos were fetched
  // (INGEST_REFRESH_MAX_PER_RUN large: the reserve then exceeds the cap at any time of the PT day; with 50 it fell under
  // the cap in the last runs of the day, and the test failed after about 21:00 PT)
  const p = shortsWorld({ INGEST_SHORTS: '1', INGEST_YT_UNITS_DAY: '40', INGEST_REFRESH_MAX_PER_RUN: '5000' })
  p.sq.exec(`INSERT INTO ingest_usage (day, kind, n) VALUES ('${ptDay()}', 'refresh_target', 100000)`)
  const r = await p.run()
  assert.equal(r.ok, true, r.error)
  assert.deepEqual(r.fetch, { label: 2, short: 1 })
  assert.ok(r.shorts.reserve > r.units.cap - r.units.today, JSON.stringify(r.shorts))
  assert.equal(r.shorts.fetched, 0)
  assert.equal(p.q(`SELECT COUNT(*) AS n FROM ingest_videos WHERE state = 'fetch_short'`)[0].n, 8) // S1-S8 wait for units
})

testAsync('daily report: a Shorts line when INGEST_SHORTS is on (and none when it is off)', async () => {
  // the report's own clock decides which day is "yesterday" (from 19:00 ET the UTC date is already tomorrow's)
  const now = new Date(new Date().setUTCHours(23, 0, 0, 0))
  const day = etDay(new Date(now.getTime() - 86_400_000))
  const rows = { shorts_found: 9, shorts_label: 6, shorts_ai_in: 600, shorts_ai_out: 240, shorts_listed: 2, shorts_chonly: 2, shorts_dropped: 2, written: 3, label_videos: 2 }
  const sent = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body))
    return new Response('{"code":200}', { status: 200 })
  }
  try {
    for (const shorts of [true, false]) {
      const sq = new DatabaseSync(':memory:')
      migrate(sq)
      for (const [k, v] of Object.entries(rows)) if (shorts || !k.startsWith('shorts')) sq.exec(`INSERT INTO ingest_usage (day, kind, n) VALUES ('${day}', '${k}', ${v})`)
      const kv = new Map()
      const env = { DB: d1(sq), RL: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v) }, BARK_KEY: 'k', INGEST_SHORTS: shorts ? '1' : '0', REPORT_LANG: 'zh' }
      assert.equal(await dailyReport(env, now), true)
    }
  } finally {
    globalThis.fetch = real
  }
  assert.match(sent[0].body, /Shorts：新发现 9，打标 6 条（\$0\.00），上线 2 条（另 2 条只在频道页），筛掉 2 条/)
  assert.doesNotMatch(sent[1].body, /Shorts/)
})

testAsync('daily report: vectors of the read index; an AI_EMBED_WRITE naming the deleted q256 writes g256 (no second index)', async () => {
  const now = new Date(new Date().setUTCHours(23, 0, 0, 0))
  const sent = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body))
    return new Response('{"code":200}', { status: 200 })
  }
  const ix = (n) => ({ describe: async () => ({ vectorCount: n }) })
  try {
    for (const vars of [{}, { AI_EMBED_WRITE: 'q256' }]) {
      const sq = new DatabaseSync(':memory:')
      migrate(sq)
      const kv = new Map()
      const env = { DB: d1(sq), RL: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v) }, BARK_KEY: 'k', VEC: ix(1500), VEC_G256: ix(862173), REPORT_LANG: 'zh', ...vars }
      assert.equal(await dailyReport(env, now), true)
    }
  } finally {
    globalThis.fetch = real
  }
  assert.match(sent[0].body, /向量库 862,173 条，昨天新增 0/)
  assert.match(sent[1].body, /向量库 862,173 条，昨天新增 0/)
  assert.doesNotMatch(sent[1].body, /新库/)
})

/** One daily report through the real path (D1 rows, KV, Vectorize describe, the Bark request): what was pushed. */
async function reportSent(vars) {
  const now = new Date(new Date().setUTCHours(23, 0, 0, 0))
  const day = etDay(new Date(now.getTime() - 86_400_000))
  const sq = new DatabaseSync(':memory:')
  migrate(sq)
  const rows = { written: 3, removed: 1, label_videos: 2, ai_in: 1_000_000, ai_out: 100_000, refreshed: 40, yt_units: 1234, alerts: 2,
    shorts_found: 9, shorts_label: 6, shorts_ai_in: 600, shorts_ai_out: 240, shorts_listed: 2, shorts_chonly: 2, shorts_dropped: 2 }
  for (const [k, v] of Object.entries(rows)) sq.exec(`INSERT INTO ingest_usage (day, kind, n) VALUES ('${day}', '${k}', ${v})`)
  sq.exec(`INSERT INTO bh_video_day (day, video_id, plays, watch_s) VALUES ('${day}', 'AAAAAAAAAAA', 5, 600), ('${day}', 'BBBBBBBBBBB', 2, 125);
    INSERT INTO bh_click_day (day, src, k, target, n) VALUES ('${day}', 'search', 'q', 'AAAAAAAAAAA', 4), ('${day}', 'related', 'r', 'BBBBBBBBBBB', 1)`)
  const kv = new Map([[`embed:${day}:n`, '250']])
  const ix = (n) => ({ describe: async () => ({ vectorCount: n }) })
  const env = { DB: d1(sq), RL: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v) }, BARK_KEY: 'k', VEC_G256: ix(862173), ...vars }
  const sent = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body))
    return new Response('{"code":200}', { status: 200 })
  }
  try {
    assert.equal(await dailyReport(env, now), true)
  } finally {
    globalThis.fetch = real
  }
  assert.equal(sent.length, 1)
  return { ...sent[0], md: day.slice(5) }
}

testAsync('daily report: REPORT_LANG "zh" sends the Chinese report exactly as before; unset or anything else, English', async () => {
  assert.deepEqual([undefined, '', 'en', 'fr', ' zh ', 'ZH', 'zh'].map((v) => reportLang({ REPORT_LANG: v })), ['en', 'en', 'en', 'en', 'zh', 'zh', 'zh'])
  const usd = (1_000_000 * PRICE_IN + 100_000 * PRICE_OUT) / 1e6
  const usdShorts = (600 * PRICE_IN + 240 * PRICE_OUT) / 1e6
  // the Chinese lines, written out the way report.ts wrote them before REPORT_LANG existed
  const zh = await reportSent({ REPORT_LANG: 'zh', INGEST_SHORTS: '1' })
  assert.equal(zh.title, `FashionTube 日报 ${zh.md}`)
  assert.equal(zh.body, [
    `新上线 3 条，下架 1 条`,
    `打标 2 条，花费 $${usd.toFixed(2)}`,
    `Shorts：新发现 9，打标 6 条（$${usdShorts.toFixed(2)}），上线 2 条（另 2 条只在频道页），筛掉 2 条`,
    `向量库 862,173 条，昨天新增 250`,
    `用户行为：播放 7 次（2 条视频，共 12 分钟），点击 5 次（搜索 4、相关 1）`,
    `数据刷新 40 条`,
    `YouTube 配额用了 1234`,
    `报警 2 次`,
  ].join('\n'))
  for (const vars of [{}, { REPORT_LANG: 'en' }]) {
    const en = await reportSent({ ...vars, INGEST_SHORTS: '1' })
    assert.equal(en.title, `FashionTube daily report ${en.md}`)
    assert.equal(en.body, [
      `Listed 3 new, removed 1`,
      `Labeled 2, cost $${usd.toFixed(2)}`,
      `Shorts: found 9, labeled 6 ($${usdShorts.toFixed(2)}), listed 2 (2 more on the channel page only), dropped 2`,
      `Vectors: 862,173, 250 added yesterday`,
      `Visitors: 7 plays (2 videos, 12 min in all), 5 clicks (search 4, related 1)`,
      `Refreshed 40`,
      `YouTube quota used: 1234`,
      `Alerts sent: 2`,
    ].join('\n'))
    assert.doesNotMatch(en.title + en.body, /[\u3000-\u9fff\uff00-\uffef]/)
  }
  const sw = await reportSent({ AI_EMBED_WRITE: 'q256', VEC: { describe: async () => ({ vectorCount: 1500 }) } })
  assert.match(sw.body, /^Vectors: 862,173, 250 added yesterday$/m)
})

testAsync('alerts: the Chinese texts are the ones production always sent; English by default', async () => {
  const zh = OPERATOR_TEXT.zh
  assert.deepEqual(zh.ingestError(undefined), ['FashionTube：每日更新出错', '未知错误'])
  assert.deepEqual(zh.ingestError('x'.repeat(400)), ['FashionTube：每日更新出错', 'x'.repeat(300)])
  assert.deepEqual(zh.ingestCrash('boom'), ['FashionTube：每日更新崩溃', 'boom'])
  assert.deepEqual(zh.youtubeApi('api_403'), ['FashionTube：YouTube 接口拒绝了请求', '原因：api_403。新片暂时收不进来。'])
  assert.deepEqual(zh.youtubeQuota(), ['FashionTube：YouTube 配额用尽', '今天不再收新片，美东 03:00 自动恢复。'])
  assert.deepEqual(zh.rssOutage(), ['FashionTube：订阅源连续 30 分钟读不到', '新片发现暂停，恢复后会自动补上。'])
  assert.deepEqual(zh.labelDown(), ['FashionTube：打标模型连续失败', '新片在排队，没有上线。'])
  assert.deepEqual(zh.test(), ['FashionTube 测试', '推送已接通。日报每天美东 08:00 发，出故障会立刻提醒。'])
  const en = OPERATOR_TEXT.en
  for (const k of Object.keys(zh)) assert.equal(typeof en[k], 'function', k)
  assert.deepEqual(en.ingestError(undefined), ['FashionTube: the daily update failed', 'unknown error'])
  assert.deepEqual(en.youtubeApi('no_key'), ['FashionTube: YouTube refused the request', 'Reason: no_key. New videos cannot come in for now.'])
  // through afterIngest: a failed run pushes its alert in the deployment's language
  for (const [vars, title] of [[{}, 'FashionTube: the daily update failed'], [{ REPORT_LANG: 'zh' }, 'FashionTube：每日更新出错']]) {
    const sq = new DatabaseSync(':memory:')
    migrate(sq)
    const kv = new Map([[`report:${etDay()}`, '1']]) // today's report is already out: only the alert is pushed
    const env = { DB: d1(sq), RL: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v) }, BARK_KEY: 'k', ...vars }
    const sent = []
    const real = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      sent.push(JSON.parse(init.body))
      return new Response('{"code":200}', { status: 200 })
    }
    try {
      await afterIngest(env, { ok: false, error: 'disk on fire', skipped: false, stopped: '', rss: { aborted: false }, label: { requests: 0, failed_requests: 0 } })
    } finally {
      globalThis.fetch = real
    }
    assert.deepEqual(sent.map((m) => [m.title, m.body]), [[title, 'disk on fire']])
  }
})

testAsync('refresh lag: the oldest stored data (rows never fetched date from the export); past 27 days the operator hears it once per 6 hours', async () => {
  const { refreshLag, REFRESH_ALERT_DAYS, REFRESH_LAG_SQL } = await import('./ingest.ts')
  const now = Date.parse('2026-12-09T12:00:00Z')
  assert.equal(REFRESH_ALERT_DAYS, 27)
  assert.deepEqual(refreshLag({ oldest: '2026-11-11T12:00:00Z', never: 0, exported: '2026-11-10T00:00:00Z' }, now), { oldest: '2026-11-11T12:00:00Z', age_days: 28 })
  assert.deepEqual(refreshLag({ oldest: '2026-11-20T00:00:00Z', never: 1, exported: '2026-11-10T00:00:00Z' }, now), { oldest: '2026-11-10T00:00:00Z', age_days: 29.5 }, 'rows never fetched: the export time')
  assert.deepEqual(refreshLag({ oldest: '2026-11-20T00:00:00Z', never: 1, exported: null }, now), { oldest: '2026-11-20T00:00:00Z', age_days: 19.5 })
  assert.deepEqual(refreshLag({ oldest: null, never: 1, exported: '2026-11-25T00:00:00Z' }, now), { oldest: '2026-11-25T00:00:00Z', age_days: 14.5 })
  assert.deepEqual(refreshLag({ oldest: null, never: 0, exported: null }, now), { oldest: null, age_days: null })
  assert.deepEqual(refreshLag({ oldest: 'garbage', never: 0, exported: null }, now), { oldest: null, age_days: null })
  // the statement reads what the refresh orders by, and meta's export time (a real table, the same answer as the scan)
  const sq = shortsDb()
  sq.exec(`INSERT INTO meta (key, value) VALUES ('exported_at', '2026-11-09T00:00:00Z')`)
  assert.deepEqual({ ...sq.prepare(REFRESH_LAG_SQL).get() }, { oldest: '2026-11-10T00:00:00Z', never: 1, exported: '2026-11-09T00:00:00Z' })
  // the alert, through afterIngest
  const kv = new Map([[`report:${etDay()}`, '1']])
  const env = { DB: d1(sq), RL: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) }, BARK_KEY: 'k' }
  const sent = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body))
    return new Response('{"code":200}', { status: 200 })
  }
  const run = (age, oldest = '2026-11-11T12:00:00Z') =>
    afterIngest(env, { ok: true, skipped: false, stopped: '', rss: { aborted: false }, label: { requests: 0, failed_requests: 0 }, refresh: { oldest, age_days: age } })
  try {
    await run(27)
    await run(null, null)
    assert.deepEqual(sent, [], '27 days or less, or unknown: nothing')
    await run(28.4)
    assert.deepEqual(sent.map((m) => m.title), ['FashionTube: the 30-day refresh is falling behind'])
    assert.match(sent[0].body, /^The oldest stored YouTube data is 28 days old \(2026-11-11\)/)
    await run(28.5)
    assert.equal(sent.length, 1, 'once per quiet period (alert:refresh_behind)')
    assert.ok(kv.has('alert:refresh_behind'))
  } finally {
    globalThis.fetch = real
  }
  assert.deepEqual(OPERATOR_TEXT.zh.refreshBehind(28, '2026-11-11T12:00:00Z')[0], 'FashionTube：30 天刷新落后了')
})

// ---------------------------------------------------------------- Shorts vectors (AI_EMBED_SHORTS, src/ai/embed.ts)

test('Shorts embedding text: the "#shorts" family goes, other hashtags read as words', () => {
  assert.equal(shortTitle('Dior SS27 backstage #shorts #Runway #fyp #ytshorts'), 'Dior SS27 backstage Runway')
  assert.equal(shortTitle('#shortsviral'), '')
  assert.equal(shortTitle('#shortcut tips'), 'shortcut tips') // only whole tags
  assert.equal(buildShortEmbedText({ title: 'Look 3 #shorts', channel_name: 'A', tier: 'P', facts: 'Dior; SS27', description: 'Backstage at Dior #shorts #viral' }),
    'Look 3\nChannel: A\nTier: Runway\nTags: Dior; SS27\nBackstage at Dior')
})

/** Videos for the embedding job: listed long ones, listed / channel-only / unlabeled Shorts; fake model and indexes. */
function embedWorld({ index = true, vars = {} } = {}) {
  const sq = new DatabaseSync(':memory:')
  migrate(sq)
  if (!index) sq.exec('DROP INDEX idx_videos_embed_todo_shorts')
  sq.exec(`INSERT INTO channels (channel_id, name, tier, band, band_rank, score, language) VALUES ('UCa', 'A', 'P', '主推', 0, 90, 'en'), ('UCb', 'B', 'K', '收录', 1, 80, 'fr');
    INSERT INTO videos (video_id, channel_id, title, published_at, tier, band_rank, label_v, channel_only, is_short, facts) VALUES
      ('L1lllllllll', 'UCb', 'Long one', '2026-11-01T00:00:00Z', 'K', 1, 'v2', 0, 0, NULL),
      ('L2lllllllll', 'UCa', 'Long two', '2026-11-02T00:00:00Z', 'P', 0, 'v2', 0, 0, NULL),
      ('S1sssssssss', 'UCa', 'Dior SS27 #shorts', '2026-11-14T00:00:00Z', 'P', 0, 'v2sw', 0, 1, 'Dior'),
      ('S2sssssssss', 'UCb', 'Atelier #shorts', '2026-11-13T00:00:00Z', 'K', 1, 'v2s', 0, 1, NULL),
      ('S3sssssssss', 'UCa', 'Chit-chat', '2026-11-12T00:00:00Z', 'P', 0, 'v2s', 1, 1, NULL),
      ('S4sssssssss', 'UCa', 'Dev Short', '2026-11-11T00:00:00Z', 'P', 0, NULL, 0, 1, NULL)`)
  const db = d1(sq)
  const kv = new Map()
  const RL = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) }
  const texts = []
  const calls = [] // [model, input] of every model call
  // Workers AI fake for both profiles: qwen3 ({documents} -> number[][] of 1024) and gemma-2 ({input, dimensions} ->
  // OpenAI-style rows of `dimensions`, in reverse order to check they are placed by index)
  const AI = { run: async (model, input) => {
    calls.push([model, input])
    if (input.documents) {
      texts.push(...input.documents)
      return { data: input.documents.map(() => [1, ...new Array(1023).fill(0)]), shape: [input.documents.length, 1024], usage: { prompt_tokens: 10 * input.documents.length } }
    }
    texts.push(...input.input)
    const rows = input.input.map((_, i) => ({ object: 'embedding', index: i, embedding: [0, 1, ...new Array(input.dimensions - 2).fill(0)] }))
    return { object: 'list', data: rows.reverse(), usage: { prompt_tokens: 12 * input.input.length } }
  } }
  const vecIndex = (name) => {
    const ix = { name, upserts: [], deleted: [], values: [], upsert: async (vs) => { ix.upserts.push(...vs.map((v) => v.id)); ix.values.push(...vs.map((v) => v.values)) },
      deleteByIds: async (ids) => void ix.deleted.push(...ids), describe: async () => ({ dimensions: 256, vectorCount: ix.upserts.length }) }
    return ix
  }
  const env = { DB: db, RL, AI, VEC: vecIndex('long'), VEC_G256: vecIndex('long-g256'), VEC_SHORTS: vecIndex('shorts'), ...vars }
  const q = (sql) => sq.prepare(sql).all().map((r) => ({ ...r }))
  return { sq, env, q, texts, kv, calls }
}

testAsync('Shorts vectors: off by default; on (write profile g256): long videos first, listed labeled Shorts fill the run, into VEC_SHORTS, same daily cap', async () => {
  const quiet = console.log
  console.log = () => {}
  const G = { AI_EMBED_SHORTS: '1', AI_EMBED_WRITE: 'g256' }
  try {
    const off = embedWorld()
    const r0 = await E.runEmbedJob(off.env, { n: 10, source: 'admin' })
    assert.equal('shorts' in r0, false)
    assert.deepEqual([r0.embedded, off.env.VEC_G256.upserts.sort(), off.env.VEC_SHORTS.upserts, off.env.VEC.upserts], [2, ['L1lllllllll', 'L2lllllllll'], [], []])
    assert.equal((await E.embedStatus(off.env)).shorts.enabled, false)

    // the flag alone is enough now: the job writes g256 by default, the Shorts index's profile
    const q = embedWorld({ vars: { AI_EMBED_SHORTS: '1' } })
    const rq = await E.runEmbedJob(q.env, { n: 3, source: 'admin' })
    assert.deepEqual([rq.profile, rq.embedded, rq.shorts, q.env.VEC_SHORTS.upserts], ['g256', 3, { selected: 1, embedded: 1 }, ['S1sssssssss']])
    assert.equal((await E.embedStatus(q.env)).shorts.enabled, true)

    const on = embedWorld({ vars: G })
    assert.deepEqual((await E.embedStatus(on.env)).shorts, { enabled: true, flag: true, vectorize: true, profile: 'g256', query: true, index: { dimensions: 256, vectorCount: 0 }, pending: 2 })
    const r1 = await E.runEmbedJob(on.env, { n: 3, source: 'admin' }) // 2 long + the first Short (featured channel first)
    assert.deepEqual([r1.profile, r1.selected, r1.embedded, r1.shorts], ['g256', 3, 3, { selected: 1, embedded: 1 }])
    assert.deepEqual([on.env.VEC_G256.upserts.sort(), on.env.VEC.upserts], [['L1lllllllll', 'L2lllllllll'], []])
    assert.deepEqual(on.env.VEC_SHORTS.upserts, ['S1sssssssss'])
    assert.ok(on.texts.includes('title: none | text: Dior SS27\nChannel: A\nTier: Runway\nTags: Dior'), on.texts.join(' | '))
    const r2 = await E.runEmbedJob(on.env, { n: 10, source: 'admin' })
    assert.deepEqual(r2.shorts, { selected: 1, embedded: 1 })
    // channel-only and unlabeled Shorts get no vector; every row embedded counts toward the same daily cap
    assert.deepEqual(on.q(`SELECT video_id FROM videos WHERE embedded_at IS NULL ORDER BY video_id`).map((r) => r.video_id), ['S3sssssssss', 'S4sssssssss'])
    assert.equal(on.kv.get(`embed:${etDay()}:n`), '4')
    assert.equal((await E.embedStatus(on.env)).shorts.pending, 0)
    assert.equal((await E.embedStatus(embedWorld({ vars: { ...G, AI_EMBED_READ: 'g256' } }).env)).shorts.query, true)
    const capped = embedWorld({ vars: { ...G, AI_EMBED_DAILY_MAX: '2' } })
    const r3 = await E.runEmbedJob(capped.env, { n: 10, source: 'admin' })
    assert.deepEqual([r3.embedded, r3.shorts.selected], [2, 0])

    // before migration 0012 the Shorts are left alone (the status says why); long videos go on
    const noIx = embedWorld({ index: false, vars: G })
    const r4 = await E.runEmbedJob(noIx.env, { n: 10, source: 'admin' })
    assert.deepEqual([r4.embedded, r4.shorts], [2, { selected: 0, embedded: 0, skipped: 'no_index' }])
    assert.match((await E.embedStatus(noIx.env)).shorts.pending.error, /0012/)
  } finally {
    console.log = quiet
  }
})

testAsync('embedding profiles: g256 by default (gemma-2 vectors into VEC_G256; the deleted q256 binding VEC is never written); status; the write index missing', async () => {
  const quiet = console.log
  console.log = () => {}
  try {
    const d = embedWorld()
    const st = await E.embedStatus(d.env)
    assert.deepEqual([st.model, st.dims, st.vectorize, st.read.profile, st.write.profile, st.read.floor, st.read.approx_floor, st.read.floor_from, st.read.index_name, st.videos.pending],
      ['@cf/google/embeddinggemma-2', 256, true, 'g256', 'g256', 0.76, 0.54, 'profile', 'fashiontube-videos-g256', 2])

    // unset vars (the default) and AI_EMBED_WRITE g256 write the same: gemma-2 vectors into VEC_G256 only
    const g = embedWorld({ vars: { AI_EMBED_WRITE: 'g256' } })
    const rg = await E.runEmbedJob(g.env, { n: 10, source: 'admin' })
    const r = await E.runEmbedJob(d.env, { n: 10, source: 'admin' })
    assert.deepEqual([r.profile, r.embedded, d.env.VEC.upserts, d.env.VEC_G256.upserts.length], ['g256', 2, [], 2])
    assert.deepEqual([rg.profile, rg.embedded, g.env.VEC.upserts, g.env.VEC_G256.upserts.sort()], ['g256', 2, [], ['L1lllllllll', 'L2lllllllll']])
    assert.equal(g.calls[0][0], '@cf/google/embeddinggemma-2')
    assert.equal(g.calls[0][1].dimensions, 256)
    assert.ok(g.calls[0][1].input.every((t) => t.startsWith('title: none | text: ')))
    // rows came back in reverse order: placed by their index (one-hot on component 1, unit length)
    assert.ok(g.env.VEC_G256.values.every((v) => v.length === 256 && v[1] === 1))
    assert.equal(rg.tokens, 24)
    const sg = await E.embedStatus(g.env)
    assert.deepEqual([sg.read.profile, sg.read.binding, sg.write.profile, sg.write.binding, sg.write.index_name, sg.write.batch, sg.model, sg.index.vectorCount],
      ['g256', 'VEC_G256', 'g256', 'VEC_G256', 'fashiontube-videos-g256', 64, '@cf/google/embeddinggemma-2', 2])
    // a value that names no profile (a typo, the deleted q256) is shown and the default used: never keyword-only search
    const sr = await E.embedStatus(embedWorld({ vars: { AI_EMBED_READ: 'q256', AI_EMBED_WRITE: 'g265' } }).env)
    assert.deepEqual([sr.read.profile, sr.read.floor, sr.read.approx_floor, sr.write.profile, sr.write.unknown], ['g256', 0.76, 0.54, 'g256', 'g265'])
    // the write profile's index missing: nothing is embedded or stamped
    const u = embedWorld({ vars: { VEC_G256: undefined } })
    const ru = await E.runEmbedJob(u.env, { n: 10, source: 'admin' })
    assert.deepEqual([ru.ok, ru.skipped, ru.embedded, u.calls.length], [false, 'unconfigured', 0, 0])
    assert.match(ru.error, /VEC_G256/)
    assert.equal(u.q(`SELECT COUNT(*) AS n FROM videos WHERE embedded_at IS NOT NULL`)[0].n, 0)
  } finally {
    console.log = quiet
  }
})

testAsync('removal: a long video leaves every bound long-video index (whatever embedded_at says), a Short VEC_SHORTS', async () => {
  const w = embedWorld()
  // L1 reset during a model switch (NULL, vector still in the old index), L2 and the Short embedded
  w.sq.exec(`UPDATE videos SET embedded_at = '2026-11-15T00:00:00Z' WHERE video_id <> 'L1lllllllll'`)
  const ids = [{ video_id: 'S1sssssssss', channel_id: 'UCa' }, { video_id: 'L1lllllllll', channel_id: 'UCb' }, { video_id: 'L2lllllllll', channel_id: 'UCa' }]
  await removeVideos(w.env, ids, 'gone', newReport('admin', false))
  // VEC (the deleted q256 index's binding) is no profile's any more: bound or not, it is not touched
  assert.deepEqual([w.env.VEC.deleted, w.env.VEC_G256.deleted, w.env.VEC_SHORTS.deleted], [[], ['L1lllllllll', 'L2lllllllll'], ['S1sssssssss']])
  const t = embedWorld({ vars: { VEC_G256: undefined } })
  await removeVideos(t.env, ids.slice(1, 2), 'gone', newReport('admin', false))
  assert.deepEqual(t.env.VEC.deleted, [])
})

testAsync('embedding race: a video removed while its group was embedded gets no vector left behind (deleted again after the upsert)', async () => {
  const quiet = console.log
  console.log = () => {}
  try {
    const w = embedWorld()
    const real = w.env.AI
    // the daily update removes L1 (row and vector) while the model is embedding its group
    w.env.AI = { run: async (m, input) => (w.sq.exec(`DELETE FROM videos WHERE video_id = 'L1lllllllll'`), real.run(m, input)) }
    const r = await E.runEmbedJob(w.env, { n: 10, source: 'admin' })
    assert.equal(r.ok, true, r.error)
    assert.deepEqual(w.env.VEC_G256.upserts.sort(), ['L1lllllllll', 'L2lllllllll'])
    assert.deepEqual(w.env.VEC_G256.deleted, ['L1lllllllll'], 'its vector leaves the index again')
    assert.equal(r.embedded, 1)
    assert.deepEqual(w.q(`SELECT video_id, embedded_at IS NOT NULL AS done FROM videos WHERE is_short = 0`), [{ video_id: 'L2lllllllll', done: 1 }])
  } finally {
    console.log = quiet
  }
})

testAsync('About page index line: the time on every run, the total when a run has counted, the export rows untouched', async () => {
  const sq = new DatabaseSync(':memory:')
  sq.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta (key, value) VALUES ('videos', '988476'), ('exported_at', '2026-11-10T12:28:59Z')`)
  const db = d1(sq)
  const get = (k) => sq.prepare(`SELECT value FROM meta WHERE key = ?`).get(k)?.value
  await touchIndexMeta(db)
  assert.equal(get('videos_total'), undefined)
  assert.match(get('updated_at'), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
  await touchIndexMeta(db, 1244553)
  assert.equal(get('videos_total'), '1244553')
  await touchIndexMeta(db, 0) // a failed count never wipes the total
  await touchIndexMeta(db, undefined)
  assert.equal(get('videos_total'), '1244553')
  assert.equal(get('videos'), '988476')
  assert.equal(get('exported_at'), '2026-11-10T12:28:59Z') // the daily update's "since" still reads this
})

testAsync('channel refresh: a 404 marks no channel gone, and a channel marked gone is asked again and polled once found', async () => {
  // audit 2026-12-04: one channels.list reply (a 404 too) marked every asked channel gone for good: no feed, no refresh
  const sq = new DatabaseSync(':memory:')
  migrate(sq)
  const chans = ['UCaxxxxxxxxxxxxxxxxxxxxx', 'UCbxxxxxxxxxxxxxxxxxxxxx']
  for (const id of chans) sq.prepare(`INSERT INTO channels (channel_id, name, tier, band, band_rank, site_videos, score) VALUES (?, 'C', 'P', 'x', 0, 0, 50)`).run(id)
  sq.exec(`INSERT INTO ingest_usage (day, kind, n) VALUES ('${ptDay()}', 'refresh_target', 0)`)
  let answer = 'notfound'
  const feeds = []
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    if (u.pathname === '/feeds/videos.xml') {
      feeds.push(u.searchParams.get('channel_id'))
      return new Response('<feed></feed>', { status: 200 })
    }
    if (u.pathname.endsWith('/channels')) {
      if (answer === 'notfound') return new Response('<html>404</html>', { status: 404 })
      return new Response(JSON.stringify({ items: u.searchParams.get('id').split(',').map((id) => ({ id, snippet: { title: 'C' }, statistics: {} })) }), { status: 200 })
    }
    return new Response(JSON.stringify({ items: [] }), { status: 200 })
  }
  const run = () => {
    const kv = new Map()
    const RL = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) }
    return runIngest({ DB: d1(sq), RL, INGEST_ENABLED: '1', YOUTUBE_API_KEY: 'test' }, { source: 'cron' })
  }
  const [err, log] = [console.error, console.log]
  console.error = () => {}
  console.log = () => {}
  try {
    await run()
    assert.deepEqual(sq.prepare(`SELECT COALESCE(SUM(gone), 0) AS n FROM ingest_channels`).get().n, 0, 'a 404 marks nothing gone')
    // marked gone by an earlier reply, due for the channel refresh and the feed again
    sq.exec(`INSERT INTO ingest_channels (channel_id, gone, api_at, rss_at) VALUES ('${chans[0]}', 1, '2000-01-01T00:00:00Z', '2000-01-01T00:00:00Z'), ('${chans[1]}', 0, '2000-01-01T00:00:00Z', '2000-01-01T00:00:00Z')
      ON CONFLICT(channel_id) DO UPDATE SET gone = excluded.gone, api_at = excluded.api_at, rss_at = excluded.rss_at`)
    answer = 'ok'
    const rep = await run()
    assert.equal(rep.refresh.channels, 2, 'the gone channel is asked again')
    assert.equal(sq.prepare(`SELECT gone FROM ingest_channels WHERE channel_id = ?`).get(chans[0]).gone, 0, 'found again: not gone')
    feeds.length = 0
    sq.exec(`UPDATE ingest_channels SET rss_at = '2000-01-01T00:00:00Z'`)
    await run()
    assert.ok(feeds.includes(chans[0]), 'its feed is polled again')
  } finally {
    globalThis.fetch = real
    ;[console.error, console.log] = [err, log]
  }
})

testAsync('status: a row fetched 30 days and an hour ago counts as over 30 days', async () => {
  // audit 2026-12-04: fetched_at ("…T…Z") was compared as text with datetime('now', '-30 days') ("… …"), so rows of the
  // boundary day never counted
  const w = shortsWorld()
  const at = (ms) => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
  w.sq.exec(`INSERT INTO videos (video_id, channel_id, fetched_at) VALUES ('OLDxxxxxxxx', 'UCa', '${at(30 * 86_400_000 + 3_600_000)}'), ('NEWxxxxxxxx', 'UCa', '${at(29 * 86_400_000)}')`)
  assert.equal((await ingestStatus(w.env)).refresh.over_30d, 1)
})

testAsync('Shorts sent to the model count against INGEST_SHORTS_LABEL_DAY even when the long videos\' write fails', async () => {
  // audit 2026-12-04: the Shorts' counts were added after the long videos' D1 write; a write that threw left them out of
  // the day's cap, and as their attempts did not move either, every run sent and paid for the same Shorts again
  const sq = new DatabaseSync(':memory:')
  migrate(sq)
  sq.exec(`INSERT INTO channels (channel_id, name, tier, band, band_rank, site_videos) VALUES ('UCa', 'A', 'P', 'x', 0, 0)`)
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const api = (id, dur) => JSON.stringify({ video_id: id, channel_id: 'UCa', title: `T ${id}`, description: 'd', published_at: now, duration_sec: dur, view_count: 1, has_caption: 0,
    thumbnail: null, scheduled_start: null, actual_start: null, mfk: 0, tags: [], privacy: 'public', embeddable: 1, live_broadcast: 'none', is_live: 0, status: 'none', fetched_at: now })
  const ins = sq.prepare(`INSERT INTO ingest_videos (video_id, channel_id, state, reason, attempts, data, created_at, updated_at) VALUES (?, 'UCa', ?, NULL, 0, ?, ?, ?)`)
  ins.run('LONGlllllll', 'label', api('LONGlllllll', 600), now, now)
  for (const id of ['S1sssssssss', 'S2sssssssss', 'S3sssssssss']) ins.run(id, 'label_short', api(id, 30), now, now)
  const base = d1(sq)
  // D1 refusing the long videos' write batch (as "D1 DB is overloaded" would), and nothing else
  const db = {
    prepare: (sql) => {
      const wrap = (st) => ({ ...st, sql, bind: (...a) => wrap(st.bind(...a)) })
      return wrap(base.prepare(sql))
    },
    batch: async (list) => {
      if (list.some((s) => /^\s*INSERT INTO videos \(video_id/.test(s.sql ?? '') && !/is_short/.test(s.sql))) throw new Error('D1_ERROR: D1 DB is overloaded.')
      return base.batch(list)
    },
  }
  let sent = 0
  const AI = {
    run: async (model, input) => {
      const [system, user] = input.messages.map((m) => m.content)
      const ids = user.split('\n').slice(1).map((l) => JSON.parse(l).id)
      if (system === LABEL_SYSTEM_SHORTS) sent += ids.length
      return { response: ids.map((id) => JSON.stringify({ id, fmt: 'runway', rel: 3, com: 'none', time: 'seasonal' })).join('\n'), usage: { prompt_tokens: 180 * ids.length, completion_tokens: 55 * ids.length } }
    },
  }
  const [err, log] = [console.error, console.log]
  console.error = () => {}
  console.log = () => {}
  try {
    for (let i = 0; i < 2; i++) {
      const kv = new Map()
      const RL = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) }
      await runIngest({ DB: db, RL, AI, INGEST_ENABLED: '1', INGEST_SHORTS: '1', INGEST_RSS_PER_RUN: '0', INGEST_REFRESH_MAX_PER_RUN: '0' }, { source: 'cron' })
    }
  } finally {
    ;[console.error, console.log] = [err, log]
  }
  const counted = sq.prepare(`SELECT COALESCE(SUM(n), 0) AS n FROM ingest_usage WHERE kind = 'shorts_label'`).get().n
  assert.ok(sent > 0, 'the Shorts were sent')
  assert.equal(counted, sent, 'every Short sent is counted on the day')
})

for (const [name, fn] of tests) {
  await fn()
  n++
  console.log('ok', name)
}
console.log(`\n${n} tests passed`)
