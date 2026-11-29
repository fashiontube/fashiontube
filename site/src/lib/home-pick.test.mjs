// The home page's choice per reader language (lib/home-pick.ts). Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { baseLang, fashionFirst, LIVE_TIERS, liveEligible, liveForReader, NEXT_TO_FASHION, nextToFashion, pickForReader, readable } from './home-pick.ts'

/** Cards named by their channel language and position: 'ja1' = the first ja card. */
const cards = (...langs) => {
  const n = {}
  return langs.map((l) => {
    const k = l ?? 'none'
    n[k] = (n[k] ?? 0) + 1
    return { video_id: `${k}${n[k]}`, channel_language: l }
  })
}
const ids = (list) => list.map((x) => x.video_id)

test('readable: the reader\'s own language, English and multi; regional variants read as their base language', () => {
  assert.ok(readable('ja', 'ja'))
  assert.ok(readable('en', 'ja'))
  assert.ok(readable('multi', 'ja'))
  assert.ok(!readable('ko', 'ja'))
  assert.ok(!readable('ja', 'en'))
  // zh-Hant and zh readers both read channel language zh; variants of zh, pt, en are their base
  assert.ok(readable('zh', 'zh-Hant'))
  assert.ok(readable('zh', 'zh'))
  assert.ok(readable('zh-TW', 'zh-Hant'))
  assert.ok(readable('yue', 'zh-Hant'))
  assert.ok(readable('zh-Hans', 'zh'))
  assert.ok(readable('pt-BR', 'pt'))
  assert.ok(readable('EN_GB', 'ko'))
  assert.ok(!readable('ja', 'zh-Hant'))
  assert.deepEqual(['zh-Hant', 'zh', 'pt-BR', 'yue', 'cmn', ' FR ', 'multi'].map(baseLang), ['zh', 'zh', 'pt', 'zh', 'zh', 'fr', 'multi'])
})

test('a missing or unknown channel language counts as readable', () => {
  for (const l of [null, undefined, '', 'und', 'unknown', 'zxx', '??']) assert.ok(readable(l, 'ja'), String(l))
  assert.deepEqual(ids(pickForReader(cards(null, 'ko', undefined, 'und'), 'ja', 4, false)), ['none1', 'none2', 'und1'])
})

test('order kept among readable; the others only fill, after every readable one, in their own order', () => {
  const c = cards('ja', 'en', 'ko', 'ja', 'fr', 'multi', 'ko', 'en')
  // a ja reader: ja, en, multi are readable
  assert.deepEqual(ids(pickForReader(c, 'ja', 4, true)), ['ja1', 'en1', 'ja2', 'multi1'], 'enough readable: no fill')
  assert.deepEqual(ids(pickForReader(c, 'ja', 6, true)), ['ja1', 'en1', 'ja2', 'multi1', 'en2', 'ko1'], 'one short: the first other one fills')
  assert.deepEqual(ids(pickForReader(c, 'ja', 8, true)), ['ja1', 'en1', 'ja2', 'multi1', 'en2', 'ko1', 'fr1', 'ko2'])
  // an en reader: en and multi only
  assert.deepEqual(ids(pickForReader(c, 'en', 3, true)), ['en1', 'multi1', 'en2'])
  assert.deepEqual(ids(pickForReader(c, 'en', 5, true)), ['en1', 'multi1', 'en2', 'ja1', 'ko1'])
})

test('Live (no fill): readable streams only, and nothing when none is readable', () => {
  const c = cards('ja', 'ja', 'en', 'ko')
  assert.deepEqual(ids(pickForReader(c, 'en', 6, false)), ['en1'])
  assert.deepEqual(ids(pickForReader(c, 'ja', 6, false)), ['ja1', 'ja2', 'en1'])
  assert.deepEqual(pickForReader(cards('ja', 'ko', 'fr'), 'es', 6, false), [])
  assert.deepEqual(pickForReader([], 'en', 6, false), [])
})

test('an English reader with only Japanese candidates: a normal shelf is filled, Live stays empty', () => {
  const c = cards('ja', 'ja', 'ja', 'ja', 'ja', 'ja', 'ja', 'ja')
  assert.deepEqual(ids(pickForReader(c, 'en', 6, true)), ['ja1', 'ja2', 'ja3', 'ja4', 'ja5', 'ja6'])
  assert.deepEqual(pickForReader(c, 'en', 6, false), [])
})

test('fewer candidates than asked: all of them (readable first), never more', () => {
  const c = cards('ko', 'en', 'ja')
  assert.deepEqual(ids(pickForReader(c, 'en', 6, true)), ['en1', 'ko1', 'ja1'])
  assert.deepEqual(ids(pickForReader(c, 'ko', 6, true)), ['ko1', 'en1', 'ja1'])
  assert.deepEqual(ids(pickForReader(c, 'en', 6, false)), ['en1'])
  assert.deepEqual(ids(pickForReader(c, 'en', 0, true)), [])
})

test('cards without channel_language (a value stored before it existed): the first n, as before', () => {
  const c = Array.from({ length: 12 }, (_, i) => ({ video_id: `v${i}` }))
  for (const lang of ['en', 'ja', 'zh-Hant', 'ar']) {
    assert.deepEqual(ids(pickForReader(c, lang, 6, true)), ids(c.slice(0, 6)))
    assert.deepEqual(ids(pickForReader(c, lang, 6, false)), ids(c.slice(0, 6)))
  }
})

test('Live shelf: only streams of fashion institutions (K, P, D, E, F, J, Q, R), then the language rule', () => {
  assert.deepEqual([...LIVE_TIERS], ['K', 'P', 'D', 'E', 'F', 'J', 'Q', 'R'])
  for (const t of LIVE_TIERS) assert.ok(liveEligible({ tier: t }), t)
  // a sneaker creator's game stream, a beauty shopping stream, a craft stream, a card without a tier
  for (const t of ['A', 'B', 'I', 'S', 'Y', 'Z', null, undefined, '']) assert.ok(!liveEligible({ tier: t }), String(t))
  const streams = [
    { video_id: 'gta', tier: 'Y', channel_language: 'en' },
    { video_id: 'shop', tier: 'I', channel_language: 'en' },
    { video_id: 'show', tier: 'P', channel_language: 'en' },
    { video_id: 'museum', tier: 'J', channel_language: 'ja' },
    { video_id: 'mag', tier: 'D', channel_language: 'fr' },
  ]
  // as index.tsx picks the home Live shelf: eligible first, then readable only (no fill)
  const shelf = (lang) => ids(pickForReader(streams.filter(liveEligible), lang, 6, false))
  assert.deepEqual(shelf('en'), ['show'])
  assert.deepEqual(shelf('ja'), ['show', 'museum'])
  assert.deepEqual(shelf('fr'), ['show', 'mag'])
})

test("readable / pickForReader: `also` adds the languages of a search query's script (the search page, 2026-11-26)", () => {
  assert.equal(readable('ko', 'en'), false)
  assert.equal(readable('ko', 'en', ['ko']), true)
  assert.equal(readable('zh-Hant', 'en', ['zh', 'ja']), true)
  const row = cards('ko', 'ko', 'en', 'ko', 'multi')
  assert.deepEqual(pickForReader(row, 'en', 3, true).map((x) => x.video_id), ['en1', 'multi1', 'ko1'], 'the Shorts row of an English reader')
  assert.deepEqual(pickForReader(row, 'en', 3, true, ['ko']).map((x) => x.video_id), ['ko1', 'ko2', 'en1'], 'a Korean query keeps its order')
})

test('next to fashion (2026-11-29): watch channels, watch dealers, resellers for profit, and watch-only labels', () => {
  assert.deepEqual([...NEXT_TO_FASHION], ['watch', 'watch-review', 'watch-media', 'watch-podcast', 'watch-resale', 'resale-creator'])
  // by the channel: IWC (watch), Hodinkee (watch-review), Vookum (watch-resale), a reseller, whatever the label says
  for (const cat of NEXT_TO_FASHION) assert.ok(nextToFashion({ channel_category: cat, cats: 'apparel' }), cat)
  assert.ok(nextToFashion({ channel_category: ' Watch ' }))
  // by the label: a jeweller's or a house's watch (Jacob & Co. is a jewelry channel, Louis Vuitton a house)
  assert.ok(nextToFashion({ channel_category: 'jewelry', cats: 'watches' }))
  assert.ok(nextToFashion({ channel_category: 'house', cats: 'watches,jewelry' }))
  assert.ok(nextToFashion({ channel_category: 'house', cats: 'eyewear,watches,accessories' }))
  // fashion: something worn next to the watch, jewelry alone, resale platforms and stores, no label, no category
  assert.ok(!nextToFashion({ channel_category: 'magazine', cats: 'watches,apparel' }))
  assert.ok(!nextToFashion({ channel_category: 'jewelry', cats: 'lingerie,jewelry' }))
  assert.ok(!nextToFashion({ channel_category: 'jewelry', cats: 'jewelry' }))
  for (const cat of ['resale', 'resale-platform', 'luxury-resale', 'vintage-store', 'sneaker-resale']) assert.ok(!nextToFashion({ channel_category: cat }), cat)
  assert.ok(!nextToFashion({}))
  assert.ok(!nextToFashion({ channel_category: null, cats: null }))
})

test('fashionFirst: the ones next to fashion after all others, both in their own order; then the language rule', () => {
  const c = [
    { video_id: 'w1', channel_category: 'watch', channel_language: 'en' },
    { video_id: 'f1', channel_category: 'house', channel_language: 'en' },
    { video_id: 'flip', channel_category: 'watch-resale', channel_language: 'en' },
    { video_id: 'f2', channel_category: 'magazine', cats: 'apparel', channel_language: 'ja' },
    { video_id: 'lv', channel_category: 'house', cats: 'watches', channel_language: 'multi' },
    { video_id: 'f3', channel_category: 'makeup', channel_language: 'en' },
  ]
  assert.deepEqual(ids(fashionFirst(c)), ['f1', 'f2', 'f3', 'w1', 'flip', 'lv'])
  // as index.tsx picks a home shelf: an English reader gets the readable fashion first, the readable watches only to fill,
  // the unreadable ones last
  assert.deepEqual(ids(pickForReader(fashionFirst(c), 'en', 3, true)), ['f1', 'f3', 'w1'])
  assert.deepEqual(ids(pickForReader(fashionFirst(c), 'en', 6, true)), ['f1', 'f3', 'w1', 'flip', 'lv', 'f2'])
  // nothing next to fashion, or cards stored before the fields existed: the same list
  const plain = cards('en', 'ja', 'en')
  assert.equal(fashionFirst(plain), plain)
  assert.deepEqual(fashionFirst([]), [])
})

test('/live for one reader (2026-11-29): readable first, fashion institutions first among live and upcoming, nothing left out', () => {
  // the upcoming list of 2026-11-29, soonest first: a Japanese sneaker gacha (A), a Japanese shop stream (H), a Spanish
  // sales stream (M), an English fragrance creator (Y), a Spanish school graduation (R), a French couture house (K, multi)
  const up = [
    { video_id: 'gacha', tier: 'A', channel_language: 'ja' },
    { video_id: 'shop', tier: 'H', channel_language: 'ja' },
    { video_id: 'sale', tier: 'M', channel_language: 'es' },
    { video_id: 'perfume', tier: 'Y', channel_language: 'en' },
    { video_id: 'graduation', tier: 'R', channel_language: 'es' },
    { video_id: 'couture', tier: 'K', channel_language: 'multi' },
  ]
  assert.deepEqual(ids(liveForReader(up, 'en', true)), ['couture', 'perfume', 'graduation', 'gacha', 'shop', 'sale'])
  assert.deepEqual(ids(liveForReader(up, 'es', true)), ['graduation', 'couture', 'sale', 'perfume', 'gacha', 'shop'])
  assert.deepEqual(ids(liveForReader(up, 'ja', true)), ['couture', 'gacha', 'shop', 'perfume', 'graduation', 'sale'])
  // replays (labeled): by language only
  assert.deepEqual(ids(liveForReader(up, 'en', false)), ['perfume', 'couture', 'gacha', 'shop', 'sale', 'graduation'])
  // cards without a language (a stored value from before): only the institutions rule moves anything
  assert.deepEqual(ids(liveForReader([{ video_id: 'a', tier: 'A' }, { video_id: 'k', tier: 'K' }], 'en', true)), ['k', 'a'])
  assert.deepEqual(liveForReader([], 'en', true), [])
})
