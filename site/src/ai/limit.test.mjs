// Checks for public/ai-limit.js: what the browser keeps when the free AI answers run out, the "left" notice, the card's
// strings in every language, and reading the search page's cards (no framework). Run: node --test src/ai/limit.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LANGS } from '../i18n/langs.ts'
import { activeLimit, agentsOn, knownLimit, LIMIT_KEY, LIMIT_S, limitFromReply, IP_RECHECK_MS, lt, noteReply, pruneStore, resetWords, searchHref, searchPageCards, SITE_RECHECK_MS, usageKind } from '../../public/ai-limit.js'

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}

const NOW = Date.parse('2026-11-19T15:00:00Z') // 10:00 ET
const MIDNIGHT = '2026-11-20T05:00:00.000Z' // next midnight ET
const at = Date.parse(MIDNIGHT)

// ---------------------------------------------------------------- what a reply says

test('429 per person: kept for that bucket 30 minutes at a time, never past midnight ET', () => {
  const r = limitFromReply(429, { error: 'limit', scope: 'ip', limit: 5, remaining: 0, resets_at: MIDNIGHT }, 'agent', NOW)
  assert.deepEqual(r, { key: 'agent', entry: { scope: 'ip', limit: 5, resets_at: MIDNIGHT, until: NOW + IP_RECHECK_MS } })
  const late = at - 5 * 60000 // five minutes before the reset: only until then
  assert.equal(limitFromReply(429, { error: 'limit', scope: 'ip', limit: 5, remaining: 0, resets_at: MIDNIGHT }, 'agent', late).entry.until, at)
})

test('429 site-wide: the day budget stops every bucket ("site"), checked again after 15 minutes', () => {
  const r = limitFromReply(429, { error: 'limit', scope: 'budget', limit: 3000000, remaining: 0, resets_at: MIDNIGHT }, 'agent', NOW)
  assert.equal(r.key, 'site')
  assert.equal(r.entry.scope, 'site')
  assert.equal(r.entry.until, NOW + SITE_RECHECK_MS)
  assert.equal(r.entry.resets_at, MIDNIGHT)
  // an endpoint's own site-wide count stays with that endpoint
  const g = limitFromReply(429, { error: 'limit', scope: 'global', limit: 2000, resets_at: MIDNIGHT }, 'ask_video', NOW)
  assert.equal(g.key, 'ask_video')
  assert.equal(g.entry.scope, 'site')
  // a reset closer than 15 minutes ends it then
  const soon = new Date(NOW + 5 * 60000).toISOString()
  assert.equal(limitFromReply(429, { error: 'limit', scope: 'budget', resets_at: soon }, 'agent', NOW).entry.until, NOW + 5 * 60000)
})

test('429 without a usable reset time: held 15 minutes, never forever', () => {
  for (const resets_at of [undefined, '', 'nope', '2026-11-18T05:00:00Z']) {
    const r = limitFromReply(429, { error: 'limit', scope: 'ip', resets_at }, 'agent', NOW)
    assert.equal(r.entry.until, NOW + SITE_RECHECK_MS, String(resets_at))
  }
})

test('an answer with 0 left is the limit too; other replies are not', () => {
  const r = limitFromReply(200, { usage: { limit: 5, remaining: 0, resets_at: MIDNIGHT } }, 'agent', NOW)
  assert.deepEqual(r, { key: 'agent', entry: { scope: 'ip', limit: 5, resets_at: MIDNIGHT, until: NOW + IP_RECHECK_MS } })
  assert.equal(limitFromReply(200, { usage: { limit: 5, remaining: 1, resets_at: MIDNIGHT } }, 'agent', NOW), null)
  assert.equal(limitFromReply(200, { cached: true }, 'agent', NOW), null) // a cached answer carries no usage
  assert.equal(limitFromReply(429, { error: 'too_many' }, 'agent', NOW), null)
  assert.equal(limitFromReply(403, { error: 'turnstile_required' }, 'agent', NOW), null)
  assert.equal(limitFromReply(502, { error: 'ai_unavailable' }, 'agent', NOW), null)
  assert.equal(limitFromReply(429, { error: 'limit', scope: 'ip', resets_at: MIDNIGHT }, 'nope', NOW), null)
  assert.equal(limitFromReply(429, null, 'agent', NOW), null)
})

// ---------------------------------------------------------------- what holds now

test('activeLimit: the bucket first, else the site-wide one; ended or malformed entries never hold', () => {
  const ip = { scope: 'ip', limit: 5, resets_at: MIDNIGHT, until: at }
  const site = { scope: 'site', limit: null, resets_at: MIDNIGHT, until: NOW + 60000 }
  assert.equal(activeLimit({ agent: ip }, 'agent', NOW), ip)
  assert.equal(activeLimit({ agent: ip }, 'ask_video', NOW), null) // "Ask about this video" has its own allowance
  assert.equal(activeLimit({ site }, 'ask_video', NOW), site)
  assert.equal(activeLimit({ site }, 'agent', NOW + 120000), null)
  assert.equal(activeLimit({ agent: ip }, 'agent', at), null) // midnight ET
  assert.equal(activeLimit({ agent: { scope: 'ip', until: 'x' } }, 'agent', NOW), null)
  assert.equal(activeLimit({ agent: { scope: 'other', until: at } }, 'agent', NOW), null)
  assert.equal(activeLimit(null, 'agent', NOW), null)
  assert.deepEqual(pruneStore({ agent: ip, ask_video: { ...ip, until: NOW - 1 }, junk: ip, site: 3 }, NOW), { agent: ip })
})

test('noteReply / knownLimit: remembered in localStorage, cleared by an answer that went through', () => {
  const data = new Map()
  globalThis.localStorage = {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
  }
  try {
    const later = new Date(Date.now() + 3600e3).toISOString()
    assert.equal(knownLimit('agent'), null)
    const e = noteReply(429, { error: 'limit', scope: 'ip', limit: 5, resets_at: later }, 'agent')
    assert.equal(e.scope, 'ip')
    assert.equal(knownLimit('agent').resets_at, later)
    assert.equal(knownLimit('ask_video'), null)
    assert.ok(JSON.parse(data.get(LIMIT_KEY)).agent)
    // a cached answer (no usage) changes nothing
    noteReply(200, { cached: true }, 'agent')
    assert.ok(knownLimit('agent'))
    // an answer with some left: the limit no longer holds (midnight passed, another network)
    noteReply(200, { usage: { limit: 5, remaining: 3, resets_at: later } }, 'agent')
    assert.equal(knownLimit('agent'), null)
    assert.equal(data.has(LIMIT_KEY), false)
    // the day budget: every bucket
    noteReply(429, { error: 'limit', scope: 'budget', resets_at: later }, 'translate')
    assert.equal(knownLimit('agent').scope, 'site')
    assert.equal(knownLimit('ask_video').scope, 'site')
    // storage that throws: the same rules in memory for this page view
    globalThis.localStorage = {
      getItem() {
        throw new Error('blocked')
      },
      setItem() {
        throw new Error('blocked')
      },
      removeItem() {
        throw new Error('blocked')
      },
    }
    noteReply(200, { usage: { limit: 5, remaining: 0, resets_at: later } }, 'ask_video')
    assert.equal(knownLimit('ask_video').scope, 'ip')
  } finally {
    delete globalThis.localStorage
  }
})

// ---------------------------------------------------------------- the early notice

test('usageKind: "left" at 20% or less (at least the last one), "last" at 0', () => {
  const u = (remaining, limit) => ({ remaining, limit, resets_at: MIDNIGHT })
  // AI_LIMIT_AGENT_IP 5: after the 4th answer "1 left", after the 5th "that was the last"
  assert.deepEqual([4, 3, 2, 1, 0].map((r) => usageKind(u(r, 5))), ['', '', '', 'left', 'last'])
  // translations, 20 a day: from 4 left
  assert.deepEqual([5, 4, 1, 0].map((r) => usageKind(u(r, 20))), ['', 'left', 'left', 'last'])
  assert.equal(usageKind(u(1, 1)), 'left')
  assert.equal(usageKind(undefined), '')
  assert.equal(usageKind({ remaining: 0 }), '')
  assert.equal(usageKind({ remaining: 0, limit: 0 }), '') // admin runs
})

// ---------------------------------------------------------------- strings

test('every site language has every string, with the same placeholders as English', () => {
  const codes = LANGS.map((l) => l.code).sort()
  assert.deepEqual(Object.keys(LIMIT_S).sort(), codes)
  const holes = (s) => (s.match(/\{[a-z]+\}/g) || []).sort().join(',')
  for (const [lang, table] of Object.entries(LIMIT_S)) {
    assert.deepEqual(Object.keys(table).sort(), Object.keys(LIMIT_S.en).sort(), lang)
    for (const [k, s] of Object.entries(table)) {
      assert.ok(s.trim(), `${lang}.${k} empty`)
      assert.equal(holes(s), holes(LIMIT_S.en[k]), `${lang}.${k}`)
      if (lang !== 'en' && k !== 'own_ai_sub') assert.notEqual(s, LIMIT_S.en[k], `${lang}.${k} untranslated`)
    }
  }
})

test('nothing on the card promises more than /agents gives (its own limits), nor prices', () => {
  for (const [lang, table] of Object.entries(LIMIT_S)) {
    for (const s of Object.values(table)) {
      assert.doesNotMatch(s, /unlimited|no limit|without limit|sin límite|sem limite|ohne limit|sans limite|senza limit|無制限|无限|無限|무제한|غير محدود|\$|€|¥/i, `${lang}: ${s}`)
    }
  }
})

test('the card and its notices print no count of answers in any language', () => {
  for (const [lang, table] of Object.entries(LIMIT_S)) {
    for (const [k, s] of Object.entries(table)) {
      // no digit of any script, and no placeholder that would put one in (the times and dates are not counts); Japanese
      // writes "a day" and "a month" the Japanese way (one day, one month)
      const words = lang === 'ja' ? s.replace(/1(日|か月)/g, '') : s
      assert.doesNotMatch(words, /[0-9٠-٩۰-۹０-９]|\{(n|limit|used|remaining|cap)\}/, `${lang}.${k}: ${s}`)
    }
  }
})

test('lt fills placeholders and falls back to English', () => {
  assert.equal(lt('en', 'ph_ip', { time: '12:00 AM' }), 'More free answers at 12:00 AM')
  assert.equal(lt('es', 'nearly', { time: '0:00' }), 'Las respuestas de IA de hoy están casi agotadas · habrá más a las 0:00')
  // a script loaded before 2026-11-20 asks for "one_left": it gets the same notice, without a count
  assert.equal(lt('es', 'one_left', { time: '0:00' }), lt('es', 'nearly', { time: '0:00' }))
  assert.equal(lt('zh', 'ph_ip', { time: '00:00' }), '免费回答 00:00 恢复')
  assert.equal(lt('xx', 'see_all'), 'See all results')
  assert.equal(lt('en', 'nope'), 'nope')
})

test('resetWords: the reset in the viewer\'s language, relative to now', () => {
  const w = resetWords(MIDNIGHT, 'en', NOW)
  assert.match(w.time, /\d/)
  assert.equal(w.rel, 'in 14 hours')
  assert.equal(resetWords(new Date(NOW + 20 * 60000).toISOString(), 'en', NOW).rel, 'in 20 minutes')
  assert.deepEqual(resetWords('nope', 'en', NOW), { time: '', rel: '', date: '' })
  assert.match(resetWords('2026-12-01T05:00:00.000Z', 'en', NOW).date, /^(December 1|November 30)$/) // the viewer's own zone
})

// ---------------------------------------------------------------- the search page's cards

/** A tiny stand-in for a parsed /search page: elements with classList, getAttribute and querySelector. */
function fakeCard({ id, title, channel, dur, short = false }) {
  const kids = { '.card__link': title, '.card__channel': channel, '.card__dur': dur }
  return {
    classList: { contains: (c) => c === 'card--short' && short },
    getAttribute: (a) => (a === 'data-video-id' ? id : null),
    querySelector: (s) => (kids[s] == null ? null : { textContent: `\n  ${kids[s]}  ` }),
  }
}
test('searchPageCards: the first long videos of /search, in page order, at most n', () => {
  const cards = [
    fakeCard({ id: 'aaaaaaaaaaa', title: 'Margiela Tabi, explained', channel: 'Vogue', dur: '12:01' }),
    fakeCard({ id: 'bbbbbbbbbbb', title: 'A Short', channel: 'X', dur: 'Shorts', short: true }),
    fakeCard({ id: 'aaaaaaaaaaa', title: 'dup', channel: 'Vogue', dur: '1:00' }),
    fakeCard({ id: 'bad id', title: 'broken', channel: 'X' }),
    fakeCard({ id: 'ccccccccccc', title: 'Tabi history', channel: 'Loren Gray', dur: undefined }),
    fakeCard({ id: 'ddddddddddd', title: 'Third', channel: 'C', dur: '3:00' }),
    fakeCard({ id: 'eeeeeeeeeee', title: 'Fourth', channel: 'D', dur: '4:00' }),
    fakeCard({ id: 'fffffffffff', title: 'Fifth', channel: 'E', dur: '5:00' }),
  ]
  let asked = ''
  const doc = { querySelectorAll: (s) => ((asked = s), cards) }
  const out = searchPageCards(doc, 4)
  assert.equal(asked, '.sr-videos article.card[data-video-id]')
  assert.deepEqual(out, [
    { video_id: 'aaaaaaaaaaa', title: 'Margiela Tabi, explained', channel: 'Vogue', dur: '12:01' },
    { video_id: 'ccccccccccc', title: 'Tabi history', channel: 'Loren Gray', dur: '' },
    { video_id: 'ddddddddddd', title: 'Third', channel: 'C', dur: '3:00' },
    { video_id: 'eeeeeeeeeee', title: 'Fourth', channel: 'D', dur: '4:00' },
  ])
  assert.deepEqual(searchPageCards({ querySelectorAll: () => [] }), [])
})

test('searchHref: the same query the search page reads (trimmed, at most 200 characters)', () => {
  assert.equal(searchHref('  how do I style a trench coat? '), '/search?q=how%20do%20I%20style%20a%20trench%20coat%3F')
  assert.equal(searchHref('x'.repeat(300)), `/search?q=${'x'.repeat(200)}`)
  assert.equal(searchHref('羊绒 & co'), `/search?q=${encodeURIComponent('羊绒 & co')}`)
})

test('"Use FashionTube in your own AI" only while the agent access is on: the page says off with body[data-agents]', () => {
  const had = Object.hasOwn(globalThis, 'document')
  const before = globalThis.document
  try {
    assert.equal(agentsOn(), true, 'no document: on (the card as before)')
    globalThis.document = { body: { dataset: {} } }
    assert.equal(agentsOn(), true, 'a page kept from before the switch: on')
    globalThis.document = { body: { dataset: { agents: 'off' } } }
    assert.equal(agentsOn(), false)
  } finally {
    if (had) globalThis.document = before
    else delete globalThis.document
  }
})

test('a 429 that is not the day\'s limit (too many requests a minute, "rate_limited"): nothing kept, no card, the answer says so', () => {
  // nothing is kept for it (the card and the ask boxes' "used up" come only from {error: "limit"})
  assert.equal(limitFromReply(429, { error: 'rate_limited', scope: 'heavy', retry_after_s: 60, message: 'Too many tries. Try again in 1 minute.' }, 'agent', NOW), null)
  // ai.js (a page script: read, not run): the line is the server's own ("Too many tries. Try again in 1 minute." in the
  // reader's language, lib/rate.ts), not "Something went wrong"; the answer's state is "error", not "limit"
  const ai = readFileSync(new URL('../../public/ai.js', import.meta.url), 'utf8')
  const errorText = ai.slice(ai.indexOf('function errorText('), ai.indexOf('function usageText('))
  assert.match(errorText, /if \(res\.status === 429\) return typeof d\.message === 'string' && d\.message \? d\.message : tr\('error'\)/)
  assert.ok(errorText.indexOf("d.error === 'limit'") < errorText.indexOf('if (res.status === 429) return'), 'the day\'s limit first')
  assert.doesNotMatch(ai, /res\??\.status === 429 \? 'limit'/, 'no state "limit" from the status alone')
  assert.match(ai, /setState\(lim \? 'limit' : 'error', errorText\(res, 'translate', 'alt_translate'\)\)/)
  const rate = readFileSync(new URL('../lib/rate.ts', import.meta.url), 'utf8') + readFileSync(new URL('../index.tsx', import.meta.url), 'utf8')
  assert.match(rate, /error: 'rate_limited', scope: cls, retry_after_s: RATE_PERIOD_S, message/)
})

console.log(`${n} checks passed`)
