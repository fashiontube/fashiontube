// The ring around the round Ask button: the browser's rules (public/ask-ring.js) for the look, the subject of a page,
// the label's question, when the label may slide out (once per page view and per subject a session, the home page once
// a session, never under reduced motion, not while typing, scrolling, early, after a tap on a card, or over what it must
// leave free), and what the tab's session storage keeps. The markup, the switch and the counters are in entry.test.mjs.
// Run: node --test src/ai/ring.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as R from '../../public/ask-ring.js'

test('the look: ?ring= or the kept one, only for a browser in the preview; everyone else the hairline (a)', () => {
  assert.equal(R.DEFAULT_LOOK, 'a')
  assert.deepEqual(R.LOOKS, ['a', 'b', 'c'])
  assert.equal(R.pickLook('b', null, true), 'b')
  assert.equal(R.pickLook(null, 'c', true), 'c')
  assert.equal(R.pickLook('b', 'c', true), 'b', 'the address wins over the kept one')
  assert.equal(R.pickLook('b', 'c', false), 'a', 'not in the preview: the default')
  assert.equal(R.pickLook('z', 'q', true), 'a')
})

test('the subject of a page: the home page, a video, a name, a channel, a category, a search; none elsewhere', () => {
  assert.equal(R.subjectKey({ kind: 'home' }, '/'), 'home')
  assert.equal(R.subjectKey({ kind: 'watch' }, '/v/abcdefghijk'), 'watch:abcdefghijk')
  assert.equal(R.subjectKey({ kind: 'entity', subject: 'Chanel' }, '/e/chanel'), 'entity:chanel')
  assert.equal(R.subjectKey({ kind: 'search', subject: 'CHANEL ' }, '/search'), 'search:chanel')
  assert.equal(R.subjectKey({ kind: 'channel', subject: 'Vogue' }), 'channel:vogue')
  assert.equal(R.subjectKey({ kind: 'tier', subject: 'Runway' }), 'tier:runway')
  assert.equal(R.subjectKey({ kind: 'page' }, '/about'), null)
  assert.equal(R.subjectKey({ kind: 'entity' }, '/e/x'), null, 'a name page without its name')
  assert.equal(R.subjectKey(null), null)
})

test('the label\'s question: the one at `peek` (entry.ts peekIndex), or none', () => {
  const ctx = { kind: 'entity', subject: 'Chanel', peek: 1, qs: [{ id: 'house_known', q: 'What is Chanel known for?' }, { id: 'house_now', q: 'Who designs Chanel now?' }] }
  assert.equal(R.peekQuestion(ctx), 'Who designs Chanel now?')
  assert.equal(R.peekQuestion({ ...ctx, peek: -1 }), '')
  assert.equal(R.peekQuestion({ ...ctx, peek: undefined }), '', 'the ring off: no peek in the data block')
  assert.equal(R.peekQuestion({ ...ctx, peek: 7 }), '')
})

const go = (o = {}) => ({ reduced: false, hidden: false, key: 'entity:chanel', question: 'Who designs Chanel now?', state: {}, now: 2000, holdUntil: R.T.settle, lastScroll: 0, typing: false, dialog: false, away: false, covers: false, ...o })

test('when the label may slide out: the reasons, in order; the ones that end it for the page view', () => {
  assert.equal(R.peekWait(go()), '')
  assert.equal(R.peekWait(go({ reduced: true })), 'reduced')
  assert.equal(R.peekWait(go({ key: null })), 'none')
  assert.equal(R.peekWait(go({ question: '' })), 'none')
  assert.equal(R.peekWait(go({ now: 1000 })), 'early', 'it settles 1.5 s first')
  assert.equal(R.peekWait(go({ now: 3000, holdUntil: R.T.cardHold })), 'early', 'a tap on a card brought the visitor: 5 s')
  assert.equal(R.peekWait(go({ now: 5200, holdUntil: R.T.cardHold })), '')
  assert.equal(R.peekWait(go({ lastScroll: 1600 })), 'scroll', 'the page scrolled 0.4 s ago')
  assert.equal(R.peekWait(go({ lastScroll: 1000 })), '')
  assert.equal(R.peekWait(go({ typing: true })), 'typing')
  assert.equal(R.peekWait(go({ dialog: true })), 'dialog')
  assert.equal(R.peekWait(go({ away: true })), 'away')
  assert.equal(R.peekWait(go({ hidden: true })), 'hidden')
  assert.equal(R.peekWait(go({ covers: true })), 'covers')
  assert.equal(R.peekWait(go({ now: R.T.giveUp + 1 })), 'late', 'tried for 15 s at most')
  for (const why of ['reduced', 'none', 'seen', 'home', 'quiet', 'late']) assert.ok(R.STOPS.has(why), why)
  for (const why of ['early', 'scroll', 'typing', 'dialog', 'away', 'hidden', 'covers']) assert.ok(!R.STOPS.has(why), why)
  // reduced motion ends it before anything else
  assert.equal(R.peekWait(go({ reduced: true, typing: true, now: 100 })), 'reduced')
})

test('once per subject a session, the home page once, and none after 3 in a row that nobody tapped', () => {
  let st = {}
  st = R.noteShown(st, 'entity:chanel')
  assert.equal(R.peekWait(go({ state: st })), 'seen', 'not again for Chanel in this session')
  assert.equal(R.peekWait(go({ state: st, key: 'entity:dior', question: 'Who designs Dior now?' })), '', 'another subject')
  assert.ok(!JSON.stringify(st).includes('chanel'), 'kept as a short hash, not by name')
  st = R.noteShown(st, 'home')
  assert.equal(st.h, 1)
  assert.equal(R.peekWait(go({ state: st, key: 'home' })), 'home')
  assert.equal(st.n, 2)
  st = R.noteShown(st, 'entity:dior')
  assert.equal(R.peekWait(go({ state: st, key: 'entity:prada' })), 'quiet', 'three shown, none tapped: quiet for the session')
  st = R.noteTapped(st)
  assert.equal(R.peekWait(go({ state: st, key: 'entity:prada' })), '', 'a tap: it may come again')
  // the list of subjects stays short
  let many = {}
  for (let i = 0; i < 200; i++) many = R.noteTapped(R.noteShown(many, `entity:name-${i}`))
  assert.equal(many.s.length, R.T.maxSeen)
  assert.equal(R.hash('entity:chanel'), R.hash('entity:chanel'))
  assert.match(R.hash('entity:chanel'), /^[0-9a-f]{8}$/)
})

test('the numbers the design names: settle 1.5 s, stay 4.6 s, 10° a screen, a pulse after 6 s, three times faster while writing', () => {
  assert.equal(R.T.settle, 1500)
  assert.ok(R.T.stay >= 4000 && R.T.stay <= 5000)
  assert.equal(R.T.degPerScreen, 10)
  assert.equal(R.T.idle, 6000)
  assert.equal(R.T.writingRate, 3)
  assert.equal(R.T.ignoredMax, 3)
})

test('the label never repeats a question the page shows in its own row on screen; once the row has scrolled away it may', () => {
  assert.equal(R.peekWait(go({ onPage: true })), 'onpage')
  assert.ok(!R.STOPS.has('onpage'), 'a wait: tried again while the visitor scrolls on (until 15 s after arriving)')
  assert.equal(R.peekWait(go({ onPage: true, reduced: true })), 'reduced')
  // the check itself, on a fake document: the row's question at a place on the screen
  const chip = (q, top, h = 40, hidden = false) => ({ dataset: { q }, getBoundingClientRect: () => ({ top, bottom: top + h, width: hidden ? 0 : 200, height: hidden ? 0 : h }) })
  const doc = (chips) => ({ querySelectorAll: (sel) => (sel === R.ON_PAGE_QS ? chips : []) })
  const q = 'Who designs Chanel now?'
  assert.equal(R.onPageNow(q, doc([chip('What is Chanel known for?', 300), chip(q, 300)]), 844), true)
  assert.equal(R.onPageNow(q, doc([chip(q, -60)]), 844), false, 'scrolled away above')
  assert.equal(R.onPageNow(q, doc([chip(q, 900)]), 844), false, 'below the screen')
  assert.equal(R.onPageNow(q, doc([chip(q, 300, 40, true)]), 844), false, 'not laid out')
  assert.equal(R.onPageNow(q, doc([chip('What is Chanel known for?', 300)]), 844), false, 'another question')
  assert.equal(R.onPageNow('', doc([chip(q, 300)]), 844), false)
})

test('the label also waits while the watch page\'s companion or the search page\'s Ask chips show its question on screen (12-05)', () => {
  // the places it looks: the page's own row, the companion (the one the layout shows) and the search page's chips
  for (const sel of ['[data-page-ask]:not([hidden]) .page-ask__q', '[data-companion]:not([hidden]) .companion__q', '#search-answer .ask-chip']) assert.ok(R.ON_PAGE_QS.split(', ').includes(sel), sel)
  const box = (top, h = 40, w = 200) => () => ({ top, bottom: top + h, width: w, height: w ? h : 0 })
  const doc = (chips) => ({ querySelectorAll: (sel) => (sel === R.ON_PAGE_QS ? chips : []) })
  const q = 'Who designs Chanel now?'
  // the companion: a button with data-q
  const companion = (top, w) => ({ dataset: { q, qid: 'cq1', route: 'expert' }, textContent: q, getBoundingClientRect: box(top, 40, w) })
  assert.equal(R.onPageNow(q, doc([companion(500)]), 844), true, 'the companion shows it')
  assert.equal(R.onPageNow(q, doc([companion(500, 0)]), 844), false, 'the companion copy the layout hides (no box)')
  assert.equal(R.onPageNow(q, doc([companion(-80)]), 844), false, 'scrolled away')
  // the search page: a chip answered in place (data-ask), or a plain link (its words)
  assert.equal(R.onPageNow(q, doc([{ dataset: { ask: q }, textContent: q, getBoundingClientRect: box(220) }]), 844), true, 'a chip with data-ask')
  assert.equal(R.onPageNow(q, doc([{ dataset: {}, textContent: `  ${q} `, getBoundingClientRect: box(220) }]), 844), true, 'a plain link: its words')
  assert.equal(R.onPageNow(q, doc([{ dataset: { ask: 'What is Chanel known for?' }, textContent: 'What is Chanel known for?', getBoundingClientRect: box(220) }]), 844), false, 'another question')
  assert.equal(R.peekWait(go({ onPage: R.onPageNow(q, doc([companion(500)]), 844) })), 'onpage')
})
