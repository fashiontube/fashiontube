// Checks for src/i18n/langs.ts (no framework). Run: node --test src/i18n/*.test.mjs  (Node 22.6+ strips types)
import assert from 'node:assert/strict'
import { LANGS, WITH_STRINGS, acceptLang, htmlLang, isChinese, matchLang, pickLang } from './langs.ts'

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}

test('switcher order: English first, Simplified Chinese last; every language has strings', () => {
  assert.deepEqual(LANGS.map((l) => l.label), ['English', '繁體中文', '日本語', '한국어', 'Español', 'Português', 'Deutsch', 'Français', 'Italiano', 'العربية', '简体中文'])
  assert.deepEqual([...WITH_STRINGS], LANGS.map((l) => l.code))
})

test('Accept-Language: Traditional Chinese by region or script', () => {
  for (const a of ['zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant', 'zh-Hant-TW', 'zh-Hant-HK', 'zh-hant', 'zh_TW', 'yue-HK', 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7', 'zh-HK,en;q=0.9']) {
    assert.equal(pickLang(null, null, a), 'zh-Hant', a)
  }
})

test('Accept-Language: Simplified Chinese', () => {
  for (const a of ['zh-CN', 'zh-SG', 'zh-MY', 'zh', 'zh-Hans', 'zh-Hans-CN', 'zh-Hans-HK', 'zh-CN,zh;q=0.9,en;q=0.8']) {
    assert.equal(pickLang(null, null, a), 'zh', a)
  }
})

test('Accept-Language: the eight other languages by primary subtag', () => {
  const cases = {
    ja: 'ja', 'ja-JP': 'ja', ko: 'ko', 'ko-KR': 'ko', es: 'es', 'es-MX': 'es', 'es-419': 'es', 'es-ES,es;q=0.9': 'es',
    pt: 'pt', 'pt-BR': 'pt', 'pt-PT': 'pt', de: 'de', 'de-AT': 'de', 'de-CH,de;q=0.9': 'de', fr: 'fr', 'fr-FR,fr;q=0.9': 'fr',
    'fr-CA': 'fr', it: 'it', 'it-IT': 'it', ar: 'ar', 'ar-SA': 'ar', 'ar-EG,ar;q=0.9,en;q=0.8': 'ar', 'de;q=0.8': 'de',
  }
  for (const [a, want] of Object.entries(cases)) assert.equal(pickLang(null, null, a), want, a)
})

test('Accept-Language: English and everything unsupported -> en', () => {
  for (const a of [null, undefined, '', '*', 'en', 'en-US,en;q=0.9', 'en-GB', 'ru', 'ru-RU,ru;q=0.9', 'nl', 'xx', ';;;', 'zh;q=0', 'fr;q=0']) {
    assert.equal(pickLang(null, null, a), 'en', String(a))
  }
})

test('Accept-Language: q order, then header order; unsupported tags are skipped', () => {
  assert.equal(acceptLang('en;q=0.5,zh-TW;q=0.9'), 'zh-Hant')
  assert.equal(acceptLang('zh-CN;q=0.8,zh-TW;q=0.8'), 'zh')
  assert.equal(acceptLang('fr-FR,fr;q=0.9,zh-HK;q=0.8,en;q=0.7'), 'fr')
  assert.equal(acceptLang('ru,uk;q=0.9,de;q=0.8,en;q=0.7'), 'de')
  assert.equal(acceptLang('ru,nl'), null)
})

test('?lang= beats cookie beats Accept-Language', () => {
  assert.equal(pickLang('zh-Hant', 'en', 'zh-CN'), 'zh-Hant')
  assert.equal(pickLang('zh', 'zh-Hant', 'en'), 'zh')
  assert.equal(pickLang('en', 'zh', 'zh-TW'), 'en')
  assert.equal(pickLang(null, 'zh-Hant', 'en-US'), 'zh-Hant')
  assert.equal(pickLang(null, 'zh', 'zh-TW'), 'zh')
  assert.equal(pickLang('', 'fr', 'zh-TW'), 'fr')
  assert.equal(pickLang('ar', 'ja', 'de'), 'ar')
  assert.equal(pickLang('ru', null, 'ko'), 'ko') // an unknown ?lang= is ignored
  assert.equal(pickLang('bogus', 'nope', 'zh-HK'), 'zh-Hant')
  assert.equal(pickLang(null, null, null), 'en')
})

test('?lang= aliases', () => {
  assert.equal(pickLang('zh-TW', null, null), 'zh-Hant')
  assert.equal(pickLang('zh-HK', null, null), 'zh-Hant')
  assert.equal(pickLang('zh-hant', null, null), 'zh-Hant')
  assert.equal(pickLang('zh-CN', null, null), 'zh')
  assert.equal(pickLang('zh-Hans', null, null), 'zh')
  assert.equal(matchLang('en-US'), 'en')
  assert.equal(matchLang('PT_br'), 'pt')
  assert.equal(matchLang('ru'), null)
  assert.equal(matchLang('xx-YY'), null)
  assert.equal(matchLang(42), null)
})

test('html lang and isChinese', () => {
  assert.equal(htmlLang('zh'), 'zh-Hans')
  assert.equal(htmlLang('zh-Hant'), 'zh-Hant')
  assert.equal(htmlLang('en'), 'en')
  assert.equal(htmlLang('pt'), 'pt-BR')
  assert.equal(htmlLang('ar'), 'ar')
  assert.equal(isChinese('zh'), true)
  assert.equal(isChinese('zh-Hant'), true)
  assert.equal(isChinese('en'), false)
  assert.equal(isChinese(null), false)
})

console.log(`langs: ${n} checks passed`)
