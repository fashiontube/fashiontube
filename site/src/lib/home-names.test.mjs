// The home page's name shelves (lib/home-names.ts): what a house is, the cover of a tile, the third shelf's order.
// Bundled with esbuild first (the module imports search/season.ts without an extension). Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const out = await build({
  stdin: { contents: "export * from './home-names.ts'", resolveDir: dirname(fileURLToPath(import.meta.url)), loader: 'ts' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  logLevel: 'silent',
})
const N = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)

const NOW = Date.parse('2026-11-29T12:00:00Z')
const YEAR = 365.25 * 86_400_000
const iso = (yearsAgo) => new Date(NOW - yearsAgo * YEAR).toISOString()
let n = 0
/** A sample video: cats and format, the rest plain (10 minutes, a year old, a listed magazine channel: tier D). */
const v = (cats, fmt = 'review', more = {}) => ({
  video_id: `v${String(++n).padStart(10, '0')}`,
  title: 'A video',
  published_at: iso(1),
  duration_sec: 600,
  content_type: fmt,
  cats,
  fashion_relevance: 2,
  band_rank: 1,
  tier: 'D',
  ...more,
})
const many = (k, cats, fmt) => Array.from({ length: k }, () => v(cats, fmt))

test('houseKind: houses show collections; clothes labels do not; beauty, sneakers and watches are neither', () => {
  // Dior-like: half beauty, the rest clothes, some runway shows
  assert.equal(N.houseKind([...many(45, 'makeup'), ...many(40, 'apparel'), ...many(9, 'apparel,bags', 'runway'), ...many(6, '')]), 'house')
  // Giorgio Armani-like: mostly beauty, a quarter clothes, many shows
  assert.equal(N.houseKind([...many(70, 'fragrance'), ...many(15, 'apparel'), ...many(13, 'apparel', 'runway')]), 'house')
  // Uniqlo-like: clothes, no shows
  assert.equal(N.houseKind([...many(97, 'apparel'), ...many(3, 'footwear')]), 'label')
  // MAC, Nike, Rolex
  assert.equal(N.houseKind([...many(95, 'makeup'), ...many(5, 'makeup,apparel')]), 'other')
  assert.equal(N.houseKind([...many(90, 'footwear'), ...many(10, 'apparel')]), 'other')
  assert.equal(N.houseKind(many(100, 'watches')), 'other')
  // a sneaker brand with a stray show is still not a house (Asics: 3 % runway, 12 % clothes)
  assert.equal(N.houseKind([...many(85, 'footwear'), ...many(12, 'apparel'), ...many(3, 'footwear', 'runway')]), 'other')
  // nothing to judge by
  assert.equal(N.houseKind([]), 'other')
  assert.equal(N.houseKind(many(5, null)), 'other')
})

test('shouts: an exclamation mark or mostly capitals (lettering on the thumbnail)', () => {
  assert.ok(N.shouts('DIOR! JONATHAN ANDERSON IN HOLLYWOOD! By Loïc Prigent'))
  assert.ok(N.shouts('WHAT DOES THIS LOOK LIKE?'))
  assert.ok(!N.shouts('CHANEL Best Looks SS 2023 | Paris - Fashion Channel'))
  assert.ok(!N.shouts('HERMÈS Menswear Fall 2025 Paris - 4K'))
  assert.ok(!N.shouts('Dior | Cruise 2022 | Full Show'))
  assert.ok(!N.shouts('GUCCI SS24'))
})

test('pickCover: the show from a runway archive, about the name, new; never a clip, a watch video or a cover already used', () => {
  const name = { slug: 'chanel', type: 'house', name: 'Chanel', count: 100 }
  const plain = v('apparel', 'vlog', { published_at: iso(0.1) })
  const show = v('apparel', 'runway', { tier: 'P', title: 'CHANEL Fall-Winter 2026/27 Show', published_at: iso(0.5), band_rank: 0, fashion_relevance: 3 })
  const oldShow = v('apparel', 'runway', { tier: 'P', title: 'Chanel Spring 1995', published_at: iso(30), band_rank: 0, fashion_relevance: 3 })
  const clip = v('apparel', 'runway', { title: 'Chanel show', duration_sec: 40, published_at: iso(0.01) })
  const watch = v('watches', 'review', { title: 'Chanel J12 watch review', published_at: iso(0.01), band_rank: 0, fashion_relevance: 3 })
  const sample = [plain, oldShow, clip, watch, show]
  assert.equal(N.pickCover(sample, name, new Set(), NOW), show.video_id)
  assert.equal(N.pickCover(sample, name, new Set([show.video_id]), NOW), oldShow.video_id)
  assert.equal(N.pickCover(sample, name, new Set([show.video_id, oldShow.video_id]), NOW), plain.video_id)
  assert.equal(N.pickCover([clip, watch], name, new Set(), NOW), null)
  // a creator's commentary is never a cover, however new and named; a shouted title from an editorial channel loses to
  // an old show from a runway archive
  const creator = v('apparel', 'runway', { tier: 'A', title: 'Chanel by a reviewer', published_at: iso(0.01), band_rank: 0, fashion_relevance: 3 })
  const shouted = v('apparel', 'runway', { tier: 'S', title: 'CHANEL! THE SHOW OF THE YEAR!', published_at: iso(0.01), band_rank: 0, fashion_relevance: 3 })
  assert.equal(N.pickCover([creator, shouted, oldShow], name, new Set(), NOW), oldShow.video_id)
  assert.equal(N.pickCover([creator], name, new Set(), NOW), null)
  // diacritics and case do not matter for the name in the title; a season in any spelling counts as its name
  const hermes = { slug: 'hermes', type: 'house', name: 'Hermès', count: 1 }
  const titled = v('bags', 'vlog', { title: 'HERMES Birkin story', published_at: iso(2) })
  assert.equal(N.pickCover([v('bags', 'vlog', { published_at: iso(1.9) }), titled], hermes, new Set(), NOW), titled.video_id)
  const fw24 = { slug: 'fw24', type: 'season', name: 'FW24', count: 1 }
  const spelled = v('apparel', 'vlog', { title: 'Best of Fall/Winter 2024', published_at: iso(2) })
  assert.equal(N.pickCover([v('apparel', 'vlog', { published_at: iso(1.9) }), spelled], fw24, new Set(), NOW), spelled.video_id)
})

test('pickCover for a designer: the title names them (a portrait or their own words first), from an editorial channel', () => {
  const kim = { slug: 'kim-jones', type: 'designer', name: 'Kim Jones', count: 10 }
  const own = v('apparel', 'interview', { tier: 'S', title: 'Kim Jones on Dior, Supreme and Art' })
  const mention = v('apparel', 'interview', { tier: 'D', title: 'A model remembers working with Kim Jones' })
  const unnamed = v('apparel', 'runway', { tier: 'P', title: 'Dior Men Fall 2025 Full Show', band_rank: 0, fashion_relevance: 3, published_at: iso(0.1) })
  const sneaker = v('footwear', 'review', { tier: 'A', title: 'Kim Jones x Nike review', published_at: iso(0.1) })
  assert.equal(N.pickCover([unnamed, sneaker, mention, own], kim, new Set(), NOW), own.video_id)
  assert.equal(N.pickCover([unnamed, sneaker, mention], kim, new Set(), NOW), mention.video_id)
  // no editorial video that names them: no cover, and the designer is left out of the row
  assert.equal(N.pickCover([unnamed, sneaker], kim, new Set(), NOW), null)
})

test('topicOrder: the 4 latest shown seasons (SS27 after FW26), then styles and eras alternately', () => {
  const e = (name, type) => ({ slug: name.toLowerCase(), type, name, count: 1 })
  const seasons = ['SS22', 'SS26', 'FW26', 'Couture SS27', 'SS25', 'FW25', 'SS27', 'Resort 2026'].map((s) => e(s, 'season'))
  const styles = ['streetwear', 'minimalism', 'vintage'].map((s) => e(s, 'style'))
  const eras = ['1990s', '1960s'].map((s) => e(s, 'era'))
  assert.deepEqual(
    N.topicOrder(seasons, styles, eras).map((x) => x.name),
    ['SS27', 'FW26', 'SS26', 'FW25', 'streetwear', '1990s', 'minimalism', '1960s', 'vintage'],
  )
})

test('nameCards: names without a cover are left out, at most NAMES_PER_SHELF, no cover twice on the page', () => {
  const names = Array.from({ length: 20 }, (_, i) => ({ slug: `n${i}`, type: 'house', name: `Name ${i}`, count: 100 - i }))
  const shared = v('apparel', 'runway', { published_at: iso(0.1) })
  const samples = new Map(names.map((x, i) => [x.slug, i === 1 ? [] : i === 2 ? [shared] : i === 3 ? [shared] : [v('apparel', 'interview')]]))
  const used = new Set()
  const cards = N.nameCards(names, samples, used, NOW)
  assert.equal(cards.length, N.NAMES_PER_SHELF)
  // n1 has no sample; n3's only video is n2's cover
  assert.ok(!cards.some((c) => c.slug === 'n1' || c.slug === 'n3'))
  assert.equal(cards.find((c) => c.slug === 'n2').cover, shared.video_id)
  assert.equal(new Set(cards.map((c) => c.cover)).size, cards.length)
  assert.equal(used.size, cards.length)
  assert.deepEqual(Object.keys(cards[0]).sort(), ['count', 'cover', 'name', 'slug', 'type'])
})

test('houseOrder: houses that show collections first, then clothes labels; the rest left out', () => {
  const h = (slug, count) => ({ slug, type: 'house', name: slug, count })
  const houses = [h('nike', 90), h('chanel', 80), h('uniqlo', 70), h('mac', 60), h('dior', 50)]
  const samples = new Map([
    ['nike', many(20, 'footwear')],
    ['chanel', [...many(18, 'apparel'), ...many(2, 'apparel', 'runway')]],
    ['uniqlo', many(20, 'apparel')],
    ['mac', many(20, 'makeup')],
    ['dior', [...many(10, 'makeup'), ...many(8, 'apparel'), ...many(2, 'bags', 'runway')]],
  ])
  assert.deepEqual(N.houseOrder(houses, samples).map((x) => x.slug), ['chanel', 'dior', 'uniqlo'])
})
