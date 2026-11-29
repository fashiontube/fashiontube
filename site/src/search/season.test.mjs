// Seasons across spellings (search/season.ts). Run: node --test src/search/season.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { cardSeasons, foldSame, querySeason, seasonFit, seasonFts, seasonRestName, seasonsIn, seasonTitleFts } from './season.ts'

const keys = (t) => seasonsIn(t).map((m) => m.keys)
const one = (t) => {
  const ms = seasonsIn(t)
  assert.equal(ms.length, 1, `${t}: one season (${JSON.stringify(ms)})`)
  return ms[0].keys
}

test('season: Fall/Winter in every spelling the brief lists is FW24', () => {
  for (const t of ['FW24', 'F/W 24', 'AW24', 'A/W 2024', 'Fall 2024', 'Fall/Winter 2024', 'Fall-Winter 2024/25', 'Autumn/Winter 2024-2025', 'FW 2024-25',
    '2024秋冬', '2024年秋冬', '24AW', '24FW', '2024AW', 'Automne-Hiver 2024', 'Otoño-Invierno 2024', 'Autunno-Inverno 2024', 'Herbst/Winter 2024', '秋冬 2024',
    "fw'24", "Fall '24", 'Fall Winter 24/25', 'Fall Winter 2024 2025', '2024 Fall/Winter', '2024-25年秋冬', 'ＦＷ２４'])
    assert.deepEqual(one(t), ['FW24'], t)
})

test('season: Arabic autumn-winter and spring-summer with the year', () => {
  for (const t of ['خريف وشتاء 2024', 'لخريف وشتاء 2024', 'خريف/شتاء 2024', 'خريف 2024', 'عرض شانيل لخريف وشتاء 2024؟']) assert.deepEqual(one(t), ['FW24'], t)
  for (const t of ['ربيع وصيف 2025', 'ربيع 2025']) assert.deepEqual(one(t), ['SS25'], t)
  assert.deepEqual(keys('خريف الموضة'), [], 'the word alone, no year: no season')
  assert.deepEqual(querySeason('شانيل لخريف وشتاء 2024').restWords, ['شانيل'], 'the joined preposition goes with the season')
})

test('season: Spring/Summer spellings are SS25', () => {
  for (const t of ['SS25', 'S/S 2025', 'Spring 2025', 'Spring/Summer 2025', 'Spring Summer 2025', 'Printemps-Été 2025', 'Primavera-Verano 2025', 'Primavera Estate 2025',
    'Frühjahr/Sommer 2025', '2025春夏', '25SS', '2025 SS'])
    assert.deepEqual(one(t), ['SS25'], t)
})

test('season: resort, cruise, pre-fall, pre-spring and couture', () => {
  assert.deepEqual(one('Resort 2025'), ['Resort 2025'])
  assert.deepEqual(one('Chanel Cruise 2025'), ['Resort 2025'])
  assert.deepEqual(one('CHANEL Cruise 2024/25 Show'), ['Resort 2024', 'Resort 2025'], 'a range names both years')
  assert.deepEqual(one('Pre-Fall 2024'), ['Pre-Fall 2024'])
  assert.deepEqual(one('Chanel Pre Fall Winter 2024'), ['Pre-Fall 2024'], 'pre-fall, not FW24')
  assert.deepEqual(one('Pre-Spring 2025'), ['Pre-Spring 2025'])
  assert.deepEqual(one('Dior Haute Couture Fall Winter 2024/2025'), ['Couture FW24'])
  assert.deepEqual(one('Fall 2024 Couture'), ['Couture FW24'])
  assert.deepEqual(one('Balenciaga couture 2024'), ['Couture SS24', 'Couture FW24'], 'couture of a year: both halves')
})

test('season: the year pivot and the first year of a range', () => {
  assert.deepEqual(one('FW98'), ['FW98'])
  assert.deepEqual(one('Fall Winter 2023/2024'), ['FW23'], '2023/24 is FW23')
  assert.deepEqual(one('Fall 1993 Paris'), ['FW93'])
  assert.deepEqual(keys('FW45'), [], '1945: before 1950')
  assert.deepEqual(keys('Fall Winter 2024 2019 retrospective').length, 1)
})

test('season: a year alone, summer or winter alone, and loose numbers are no season', () => {
  for (const t of ['chanel 2024', 'met gala 2024', 'summer 2025 street style', 'winter 2024 coats', 'fall 10 outfits', 'spring 2', 'best bags 2024', 'class of 2024', 'SS', 'fall in love 2024'])
    assert.deepEqual(keys(t), [], t)
})

test('season: inside other words and scripts', () => {
  assert.deepEqual(one('ガルアワ2024AW スペシャルステージ'), ['FW24'])
  assert.deepEqual(one('LOEWE 2024秋冬女装系列'), ['FW24'])
  assert.deepEqual(keys('Chanel FW24 vs SS25'), [['FW24'], ['SS25']])
})

test('season: foldSame keeps the length (indices stay those of the text)', () => {
  for (const t of ['Otoño-Invierno', 'Printemps-Été', 'Frühjahr', 'İstanbul', '秋冬'])
    assert.equal(foldSame(t).length, t.length, t)
})

test('season: querySeason takes one season out of the query', () => {
  const q = querySeason('Chanel FW24 runway')
  assert.deepEqual(q.keys, ['FW24', 'Couture FW24'], 'a plain half takes its couture show too')
  assert.equal(q.slug, 'fw24')
  assert.equal(q.rest, 'Chanel runway')
  assert.deepEqual(q.restWords, ['Chanel'], 'runway is not required next to a season and another word')
  assert.equal(q.show, true)
  assert.equal(q.prefix, false, 'runway came last and is dropped: Chanel is no prefix')
  assert.equal(seasonRestName(q), 'Chanel')
  const only = querySeason('FW24 runway')
  assert.deepEqual(only.restWords, ['runway'], 'runway alone stays required')
  assert.equal(only.show, false)
  const m = querySeason('Prada fall 2023 menswear')
  assert.deepEqual(m.restWords, ['Prada', 'menswear'])
  assert.equal(seasonRestName(m), 'Prada', 'menswear only qualifies the season')
  assert.equal(querySeason('Dior SS25').prefix, false, 'the season ends the query')
  assert.equal(m.prefix, true, 'menswear is the last word typed')
  assert.equal(querySeason('Balenciaga couture 2024').slug, null, 'two pages: no card')
  assert.equal(querySeason('Haute Couture Fall 2024').slug, 'couture-fw24')
  assert.equal(querySeason('Chanel FW24 vs SS25'), null, 'two seasons: no season handling')
  assert.equal(querySeason('chanel 2024'), null)
  assert.equal(querySeason('FW24 fall 2024').slug, 'fw24', 'the same season twice is one season')
})

test('season: cardSeasons reads the title first, then the labels', () => {
  assert.deepEqual(cardSeasons('Chanel | Spring Summer 2025 | Paris Fashion Week', 'Chanel; FW24'), ['SS25'], 'the title over a wrong label')
  assert.deepEqual(cardSeasons('Impressions of the show', 'Chanel; FW24; Couture SS24; Resort 2025; Pre-Fall 2024; FW23 Menswear'), ['FW24', 'Couture SS24', 'Resort 2025', 'Pre-Fall 2024', 'FW23'])
  assert.deepEqual(cardSeasons('A day in Paris', null), [])
})

test('season: seasonFit', () => {
  const want = querySeason('Chanel FW24').keys
  assert.equal(seasonFit(want, ['FW24']), 1)
  assert.equal(seasonFit(want, ['Couture FW24']), 1)
  assert.equal(seasonFit(want, ['SS24']), -1)
  assert.equal(seasonFit(want, ['SS24', 'FW24']), 1)
  assert.equal(seasonFit(want, []), 0)
  const couture = querySeason('Balenciaga couture 2024').keys
  assert.equal(seasonFit(couture, ['Couture FW24']), 1)
  assert.equal(seasonFit(couture, ['FW24']), -1, 'a couture query does not take the ready-to-wear show')
})

test('season: seasonFts is a short OR group of codes and NEAR words', () => {
  const fw = seasonFts(['FW24'])
  assert.match(fw, /^\(.*\)$/)
  for (const t of ['"fw24"', '"aw24"', '"24aw"', '"2024aw"', '"fw 2024"', 'NEAR("fall" "2024", 1)', 'NEAR("autumn" "2024", 1)', 'NEAR("2024" "秋 冬", 2)']) assert.ok(fw.includes(t), t)
  assert.ok(fw.split(' OR ').length <= 13, 'kept short: each term costs')
  assert.ok(!fw.includes('"a w'), 'no one-letter A/W phrase')
  const ss = seasonFts(['SS25'])
  for (const t of ['"ss25"', '"25ss"', 'NEAR("spring" "2025", 1)', 'NEAR("2025" "春 夏", 2)']) assert.ok(ss.includes(t), t)
  assert.equal(seasonFts(['Resort 2025']), '(NEAR("resort" "2025", 1) OR NEAR("cruise" "2025", 1))')
  assert.ok(seasonFts(['Pre-Fall 2024']).includes('NEAR("pre fall" "2024", 2)'))
  assert.equal(seasonFts(['Couture SS24', 'Couture FW24']), '(("couture" OR "costura") AND ("2024" OR "fw24" OR "24fw" OR "aw24" OR "24aw" OR "ss24" OR "24ss"))')
  assert.equal(seasonFts(['Couture FW24']), seasonFts(['FW24']), 'couture as a word stays in the rest of the query')
})

test('season: seasonTitleFts, the season alone, in titles, by its codes', () => {
  assert.equal(seasonTitleFts(['FW24', 'Couture FW24']), 'title : ("fw24" OR "24fw" OR "2024fw" OR "aw24" OR "24aw" OR "2024aw")')
  assert.equal(seasonTitleFts(['Resort 2025']), 'title : (NEAR("resort" "2025", 1) OR NEAR("cruise" "2025", 1))')
})
