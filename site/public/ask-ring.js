// The ring around the round Ask button (AI_FLOAT_RING in wrangler.jsonc, src/ai/entry.ts; app.css .ask-ring, .ask-peek;
// docs/DESIGN.md, the ring). The ask box's light bent round the button, so the expert reads as here, with the visitor,
// attentive to what they look at. Five behaviours, each small:
//   rest       the ring turns once every --ai-lap and breathes (5.6 s): CSS only
//   notices    on a page with a subject, 1.5 s after arriving, one quicker turn, and the page's question (ask-ctx `peek`,
//              entry.ts peekIndex) slides out beside the button toward the page, stays 4.6 s, then goes back into the
//              ring; a tap asks it (the sheet answers, streamed; on a watch page the companion, in place)
//   follows    while the page scrolls the ring turns with it, 10° a screen, eased, and settles when it stops; after 6 s
//              without a scroll on a subject's page (following a scroll of half a screen or more), one soft pulse
//   answers    while an answer is written (the sheet, the companion, the page's own questions: event ft:ai-answer) the
//              ring flows three times faster in the sweep's warm colours; done: one bright turn; a finished answer not
//              seen yet: a dot
//   knows you  a signed-in visitor (the browser's account note): the first time the button shows in a session, the
//              ring draws itself once round
// The label's rules (peekWait): at most once per page view, not again for a subject already shown in this session, the
// home page once a session, never under reduced motion, never while a field has focus, the page scrolls (or scrolled
// in the last 0.7 s), a dialog or the side menu is open or the button has stepped aside, not before 5 s after a tap on a
// card brought the visitor here, never over the tab bar, the player, the subtitle strip, the companion's answer, the page's
// own answer or a card's buttons, never while the page itself shows the same question on screen (12-04: the row in the
// head of a name, channel or category page and on the home page; 12-05: also the watch page's companion and the search
// page's Ask chips; once it has scrolled away the label may bring the question back) (each tried again until 15 s after
// arriving), and after 3 labels in a row that nobody tapped, none for
// the rest of the session. It goes back at once on a scroll of 120 px, a tap elsewhere, a key, a resize, the tab hidden.
// Stored: session storage of this tab only (gone when it closes; nothing is sent): ft:ring:v1 = {s: short hashes of the
// subjects whose label was shown, h: the home page's was, g: greeted, n: labels in a row not tapped}, ft:ring:tap = when
// a card was last tapped (read and removed by the next page), ft:ring:look = the look chosen with ?ring= (preview only).
// Counted: the label shown (fs) and tapped (fl), anonymous daily totals per kind of page (beacon.js, as the entrances).
// Cost: CSS animations of rotate, scale and opacity (the compositor's), a style write on one element about six times a
// second while scrolling (the scroll's share of the turn, eased by CSS), a timer per scroll pause; everything stops while
// the tab is hidden.

export const LOOKS = ['a', 'b', 'c']
/** a, the hairline: the ask box's own outline bent into a circle (docs/DESIGN.md, the ring: why it is the default). */
export const DEFAULT_LOOK = 'a'
export const LOOK_KEY = 'ft:ring:look'
const STATE_KEY = 'ft:ring:v1'
const TAP_KEY = 'ft:ring:tap'

/** Timings in ms (since the page started loading, performance.now()), and the rest of the numbers. */
export const T = {
  settle: 1500, // the label waits this long after arriving
  cardHold: 5000, // ... and this long when a tap on a card brought the visitor here
  cardWindow: 20000, // a card tap older than this did not bring them here
  stay: 4600, // the label stays out
  turnLead: 360, // the quick turn starts this long before the label leaves the ring
  retry: 1200, // a label that has to wait tries again after this
  giveUp: 15000, // ... until this long after arriving
  quietScroll: 700, // no label while the page scrolled in the last 0.7 s
  retractScroll: 120, // a scroll this long sends it back
  ignoredMax: 3, // labels in a row nobody tapped: then none for the session
  idle: 6000, // still this long on a subject's page: one soft pulse
  pulseGap: 20000, // at most one pulse in this long
  degPerScreen: 10, // the scroll's share of the turn
  followMs: 160, // ... given a new target at most this often while scrolling
  writingRate: 3, // the turn while an answer is written
  maxSeen: 80, // subjects remembered (short hashes)
}

/** The look in use: ?ring= or the one kept for the tab, both only for a browser in the preview; else the default. */
export function pickLook(param, stored, preview) {
  if (preview && LOOKS.includes(param)) return param
  if (preview && LOOKS.includes(stored)) return stored
  return DEFAULT_LOOK
}

/** A short hash (FNV-1a, 8 hex): the subjects are remembered by it, not by name. */
export function hash(s) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** What the label is about on this page (null: no label here): the home page, a video, or the page's subject by kind. */
export function subjectKey(ctx, path = '') {
  const kind = ctx?.kind
  if (!kind || kind === 'page') return null
  if (kind === 'home') return 'home'
  if (kind === 'watch') {
    const id = /^\/v\/([A-Za-z0-9_-]{11})/.exec(path)?.[1]
    return id ? `watch:${id}` : null
  }
  const s = String(ctx.subject ?? '').trim().toLowerCase()
  return s ? `${kind}:${s}` : null
}

/** The label's question: the page's question at ctx.peek (entry.ts peekIndex), or '' for none. */
export function peekQuestion(ctx) {
  const i = Number.isInteger(ctx?.peek) ? ctx.peek : -1
  const q = i >= 0 && Array.isArray(ctx?.qs) ? ctx.qs[i] : null
  return q && typeof q.q === 'string' ? q.q.trim() : ''
}

/** Reasons that end the label for this page view (any other reason is a wait: it is tried again). */
export const STOPS = new Set(['reduced', 'none', 'seen', 'home', 'quiet', 'late'])

/**
 * Why the label may not slide out now ('' = it may). s: {reduced, hidden, key, question, state (ft:ring:v1), now,
 * holdUntil, lastScroll (performance.now() of the last scroll, 0 = none), typing, away, dialog, onPage (the page shows
 * the same question in its own row, on screen), covers}.
 */
export function peekWait(s) {
  if (s.reduced) return 'reduced'
  if (!s.key || !s.question) return 'none'
  const st = s.state || {}
  if (s.key === 'home' && st.h) return 'home'
  if (Array.isArray(st.s) && st.s.includes(hash(s.key))) return 'seen'
  if ((st.n || 0) >= T.ignoredMax) return 'quiet'
  if (s.now > T.giveUp) return 'late'
  if (s.hidden) return 'hidden'
  if (s.now < (s.holdUntil ?? T.settle)) return 'early'
  if (s.lastScroll && s.now - s.lastScroll < T.quietScroll) return 'scroll'
  if (s.typing) return 'typing'
  if (s.dialog) return 'dialog'
  if (s.away) return 'away'
  if (s.onPage) return 'onpage'
  if (s.covers) return 'covers'
  return ''
}

/** Where a page shows its own questions as chips: the row of page-ask.js (a name, channel or category page, the home
 *  page), the watch page's companion (the one the layout shows: the other has no box) and the search page's Ask chips. */
export const ON_PAGE_QS = '[data-page-ask]:not([hidden]) .page-ask__q, [data-companion]:not([hidden]) .companion__q, #search-answer .ask-chip'
/** A chip's question: data-q (the page's row, the companion), data-ask (a search chip answered in place), else its words
 *  (a search chip that is a plain link to /ask). */
const chipQuestion = (c) => String(c.dataset?.q ?? c.dataset?.ask ?? c.textContent ?? '').trim()

/** The page shows this question on screen as one of its own chips (ON_PAGE_QS): the label would only repeat it. */
export function onPageNow(question, doc = document, vh = innerHeight) {
  if (!question) return false
  for (const c of doc.querySelectorAll(ON_PAGE_QS)) {
    if (chipQuestion(c) !== question) continue
    const r = c.getBoundingClientRect()
    if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh) return true
  }
  return false
}

/** The session state after a label was shown for `key` (one more in a row not tapped, until a tap says otherwise). */
export function noteShown(state, key) {
  const st = { ...(state || {}) }
  if (key === 'home') st.h = 1
  else st.s = [...(Array.isArray(st.s) ? st.s : []).filter((x) => x !== hash(key)), hash(key)].slice(-T.maxSeen)
  st.n = (st.n || 0) + 1
  return st
}
/** ... and after the label was tapped: the count of labels nobody tapped starts again. */
export const noteTapped = (state) => ({ ...(state || {}), n: 0 })

function session(key, fallback) {
  try {
    const v = JSON.parse(sessionStorage.getItem(key) || 'null')
    return v ?? fallback
  } catch {
    return fallback
  }
}
function keep(key, v) {
  try {
    if (v == null) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify(v))
  } catch {
    /* storage blocked: the rules hold for this page view only */
  }
}

/** Card taps: noted for the next page, which then waits longer before its label (the visitor came for the video). */
const CARD_LINK = '.card a, .short-card a, .tile a, a.tile, a.card'

/** What a label must never cover (the companion's panel class is also the page's own answer panel, page-ask.js). */
const AVOID = '.tabbar, .player, .sub-strip, .later-btn, .card button, .short-card button, .shorts-nav, .scroller__arrow, .companion__panel:not([hidden])'
// a box that only touches the label does not count (a card's clock: its 44 px target around a 24 px icon)
const overlaps = (a, r, pad = 0) => r.width > 0 && r.height > 0 && r.right > a.left - pad && r.left < a.right + pad && r.bottom > a.top - pad && r.top < a.bottom + pad

/**
 * Start the ring on the shown button. o: {ctx, look, counts?, track(k), ask(q), reduceMotion(), isTyping(el),
 * signedIn}. Returns {away(on)} for app.js, which knows when the button steps aside.
 */
export function initRing(fab, peekEl, o) {
  const ring = fab.querySelector('.ask-ring')
  if (!ring) return null
  const turn = ring.querySelector('.ask-ring__turn')
  const spin = ring.querySelector('.ask-ring__spin')
  const warm = ring.querySelector('.ask-ring__warm')
  const flash = ring.querySelector('.ask-ring__flash')
  const still = () => o.reduceMotion()
  const rtl = document.documentElement.dir === 'rtl'
  let st = session(STATE_KEY, {})
  let away = fab.classList.contains('is-away')
  const shown = () => !away && !fab.hidden && !document.hidden
  fab.dataset.ring = o.look
  fab.classList.add('has-ring')
  document.addEventListener('click', (e) => e.target.closest?.(CARD_LINK) && keep(TAP_KEY, Date.now()), { capture: true, passive: true })

  // ---------------------------------------------------------------- the tab hidden: everything stops
  const paintPaused = () => fab.classList.toggle('is-paused', document.hidden)
  document.addEventListener('visibilitychange', () => {
    paintPaused()
    if (document.hidden) retract(true)
  })
  paintPaused()

  // ---------------------------------------------------------------- one bright light, once round
  let flashRun = null
  function turnOnce(kind) {
    if (still() || !shown() || !flash.animate) return
    flashRun?.cancel()
    const peak = kind === 'arrive' ? 0.7 : 1
    const frames =
      kind === 'greet'
        ? [{ rotate: '0deg', opacity: 1 }, { opacity: 1, offset: 0.82 }, { rotate: '360deg', opacity: 0 }]
        : [{ rotate: '0deg', opacity: 0 }, { opacity: peak, offset: 0.18 }, { opacity: peak, offset: 0.66 }, { rotate: '360deg', opacity: 0 }]
    // the greeting keeps the drawn edge's pace (app.css ask-ring-draw: 1.3 s, --ease-out)
    const timing = kind === 'greet' ? { duration: 1300, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' } : { duration: kind === 'arrive' ? 900 : 1000, easing: 'cubic-bezier(0.45, 0, 0.2, 1)' }
    flashRun = flash.animate(frames, timing)
  }

  // ---------------------------------------------------------------- it answers back
  const writing = new Set()
  let sheetOpen = false
  let unreadFrom = ''
  // the companion's panel on a watch page, the page's own answer elsewhere (page-ask.js: the same panel's look)
  const panelOf = (from) => (from === 'page' ? document.querySelector('.page-ask__panel:not([hidden])') : document.querySelector('.companion__panel:not(.page-ask__panel):not([hidden])'))
  const inView = (el) => {
    const r = el?.getBoundingClientRect()
    return !!r && r.height > 0 && r.bottom > 0 && r.top < innerHeight
  }
  function unread(from) {
    unreadFrom = from
    fab.classList.toggle('has-unread', !!from)
    // app.js: the button then brings that answer into view (the companion's, the page's) instead of opening the sheet
    if (from) fab.dataset.unread = from
    else delete fab.dataset.unread
  }
  function paintWriting() {
    const on = writing.size > 0
    fab.classList.toggle('is-writing', on)
    for (const a of spin.getAnimations?.() ?? []) a.updatePlaybackRate ? a.updatePlaybackRate(on ? T.writingRate : 1) : (a.playbackRate = on ? T.writingRate : 1)
  }
  document.addEventListener('ft:ai-answer', (e) => {
    const { from, state } = e.detail || {}
    if (from !== 'sheet' && from !== 'companion' && from !== 'page') return
    if (state === 'start') writing.add(from)
    else writing.delete(from)
    paintWriting()
    if (state !== 'done') return
    turnOnce('done')
    if (from === 'sheet' ? !sheetOpen : !inView(panelOf(from))) unread(from)
  })
  document.addEventListener('ft:ask-sheet', (e) => {
    sheetOpen = !!e.detail?.open
    if (sheetOpen) {
      retract(true)
      if (unreadFrom === 'sheet') unread('')
    }
  })
  document.addEventListener('ft:companion', (e) => !e.detail?.open && unreadFrom === 'companion' && unread(''))
  document.addEventListener('ft:page-ask', (e) => !e.detail?.open && unreadFrom === 'page' && unread(''))
  fab.addEventListener('click', () => {
    retract(true)
    if (unreadFrom === 'companion' || unreadFrom === 'page') unread('') // the button brings that answer into view
  })

  // ---------------------------------------------------------------- it follows the scroll
  const key = subjectKey(o.ctx, location.pathname)
  const dir = rtl ? -1 : 1 // the side that faces the page moves with it
  let followTimer = 0
  let lastScroll = 0
  let lastY = scrollY
  let travelled = 0
  let idleTimer = 0
  let lastPulse = -Infinity
  // a new target at most every T.followMs (app.css eases the turn over 1.1 s, so a few targets a second read as one
  // smooth motion): a style write a few times a second while scrolling, not every frame
  const follow = () => {
    followTimer = 0
    turn.style.rotate = `${((scrollY / Math.max(1, innerHeight)) * T.degPerScreen * dir).toFixed(2)}deg`
  }
  function pulse() {
    if ((unreadFrom === 'companion' || unreadFrom === 'page') && inView(panelOf(unreadFrom))) unread('')
    if (!key || still() || !shown() || peekOut || writing.size || travelled < innerHeight / 2) return
    const now = performance.now()
    if (now - lastPulse < T.pulseGap) return
    lastPulse = now
    travelled = 0
    const timing = { duration: 1200, easing: 'ease-in-out' }
    turn.animate?.([{ transform: 'scale(1)' }, { transform: 'scale(1.07)', offset: 0.4 }, { transform: 'scale(1)' }], timing)
    warm.animate?.([{ opacity: 0 }, { opacity: 0.45, offset: 0.4 }, { opacity: 0 }], timing)
  }
  addEventListener(
    'scroll',
    () => {
      lastScroll = performance.now()
      travelled += Math.abs(scrollY - lastY)
      lastY = scrollY
      if (!followTimer && !still()) followTimer = setTimeout(follow, T.followMs)
      if (peekOut && Math.abs(scrollY - peekY) > T.retractScroll) retract()
      clearTimeout(idleTimer)
      idleTimer = setTimeout(pulse, T.idle)
    },
    { passive: true },
  )
  // a page opened lower down (back, a reload): where the scroll is, without a turn to get there
  if (scrollY && !still()) {
    turn.style.transition = 'none'
    follow()
    void getComputedStyle(turn).rotate
    turn.style.transition = ''
  }

  // ---------------------------------------------------------------- it knows you
  if (o.signedIn && !st.g && !still()) {
    let tries = 0
    const greet = () => {
      if (!shown()) return ++tries < 12 && setTimeout(greet, 1500)
      st = { ...session(STATE_KEY, {}), g: 1 }
      keep(STATE_KEY, st)
      fab.classList.add('is-greeting')
      turnOnce('greet')
      setTimeout(() => fab.classList.remove('is-greeting'), 1400)
    }
    setTimeout(greet, 350)
  }

  // ---------------------------------------------------------------- it notices where you are: the label
  const question = peekQuestion(o.ctx)
  const text = peekEl?.querySelector('.ask-peek__text')
  let peekOut = false
  let peekY = 0
  let stayTimer = 0
  let hideTimer = 0
  let holdUntil = T.settle
  const tapped = session(TAP_KEY, 0)
  keep(TAP_KEY, null)
  if (typeof tapped === 'number' && Date.now() - tapped < T.cardWindow) holdUntil = T.cardHold
  if (text) text.textContent = question

  /** Beside the button toward the page ('side'), or, where that would cover a card's buttons, above it, aligned with its
   *  end edge ('above'). Measured once, from the button's own box. */
  function place(where) {
    const r = fab.getBoundingClientRect()
    const vw = document.documentElement.clientWidth
    const gap = 12 // from the button's edge: the ring and 8 px of air
    const s = peekEl.style
    peekEl.classList.remove('is-tight')
    if (where === 'side') {
      s.top = `${Math.round(r.top + r.height / 2 - 19)}px`
      s.setProperty('--peek-room', `${Math.floor((rtl ? vw - r.right : r.left) - gap - 12)}px`)
      s.setProperty('--peek-from', rtl ? '-14px, 0px' : '14px, 0px')
      s.setProperty('--peek-origin', rtl ? 'left center' : 'right center')
    } else {
      s.top = `${Math.round(r.top - gap - 38)}px`
      s.setProperty('--peek-room', `${Math.floor((rtl ? vw - r.left : r.right) - 12)}px`)
      s.setProperty('--peek-from', '0px, 12px')
      s.setProperty('--peek-origin', rtl ? 'left bottom' : 'right bottom')
    }
    const edge = where === 'side' ? (rtl ? r.right + gap : vw - r.left + gap) : rtl ? r.left : vw - r.right
    s.left = rtl ? `${Math.round(edge)}px` : 'auto'
    s.right = rtl ? 'auto' : `${Math.round(edge)}px`
    peekEl.hidden = false // laid out, still transparent and out of reach (app.css: only .is-out takes a tap)
    // one line: 13 px when 14 does not fit; an ellipsis only for what is longer still
    if (text.scrollWidth > text.clientWidth + 1) peekEl.classList.add('is-tight')
  }
  /** What the label placed there would cover ('' = nothing): the screen's edge or the first thing it must leave free. */
  function covers() {
    // where it comes to rest: its layout box (offset*: a fixed element's, in the viewport), not the transformed start
    const a = { left: peekEl.offsetLeft, top: peekEl.offsetTop, right: peekEl.offsetLeft + peekEl.offsetWidth, bottom: peekEl.offsetTop + peekEl.offsetHeight }
    if (a.left < 0 || a.right > document.documentElement.clientWidth || a.top < 0 || a.bottom > innerHeight) return 'edge'
    for (const el of document.querySelectorAll(AVOID)) if (overlaps(a, el.getBoundingClientRect())) return el.className.split(' ')[0] || el.tagName
    return ''
  }
  function state(extra = {}) {
    return {
      reduced: still(),
      hidden: document.hidden,
      key,
      question,
      state: session(STATE_KEY, {}),
      now: performance.now(),
      holdUntil,
      lastScroll,
      typing: !!o.isTyping(document.activeElement),
      dialog: !!document.querySelector('dialog[open]') || document.documentElement.classList.contains('rail-open'),
      away,
      onPage: onPageNow(question),
      ...extra,
    }
  }
  let tryTimer = 0
  function tryPeek() {
    tryTimer = 0
    if (!peekEl || !text || peekOut) return
    let why = peekWait(state())
    if (!why) {
      const hits = []
      for (const where of ['side', 'above']) {
        place(where)
        hits.push(covers())
        if (!hits.at(-1)) break
      }
      if (hits.at(-1)) {
        why = `covers:${hits.join('/')}`
        peekEl.hidden = true
      }
    }
    peekEl.dataset.why = why || 'shown' // what held it back last (for a look in the developer tools)
    if (STOPS.has(why)) return
    if (why) {
      if (performance.now() + T.retry <= T.giveUp) tryTimer = setTimeout(tryPeek, T.retry)
      return
    }
    st = noteShown(session(STATE_KEY, {}), key)
    keep(STATE_KEY, st)
    turnOnce('arrive')
    peekOut = true
    peekY = scrollY
    setTimeout(() => {
      if (!peekOut) return
      peekEl.classList.add('is-out')
      o.track('fs')
      stayTimer = setTimeout(retract, T.stay)
    }, T.turnLead)
  }
  function retract(now) {
    clearTimeout(stayTimer)
    if (!peekOut) return
    peekOut = false
    peekEl.classList.remove('is-out')
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => (peekEl.hidden = true), now === true ? 0 : 450)
  }
  if (peekEl && text && question) {
    peekEl.addEventListener('click', () => {
      if (!peekOut) return
      keep(STATE_KEY, noteTapped(session(STATE_KEY, {})))
      o.track('fl')
      retract(true)
      o.ask(question)
    })
    // a pointer resting on it keeps it out; leaving gives it a moment more
    peekEl.addEventListener('pointerenter', (e) => e.pointerType === 'mouse' && clearTimeout(stayTimer))
    peekEl.addEventListener('pointerleave', (e) => e.pointerType === 'mouse' && peekOut && (stayTimer = setTimeout(retract, 1500)))
    document.addEventListener('pointerdown', (e) => peekOut && !peekEl.contains(e.target) && !fab.contains(e.target) && retract(), { capture: true, passive: true })
    document.addEventListener('keydown', () => retract(), { capture: true })
    document.addEventListener('focusin', (e) => o.isTyping(e.target) && retract(true))
    addEventListener('resize', () => retract(true), { passive: true })
    // counted from the start of the page's load (performance.now()), not from its load event, which thumbnails from
    // another site can hold back for seconds
    tryTimer = setTimeout(tryPeek, Math.max(0, holdUntil - performance.now()))
  }

  return {
    /** The button stepped aside (a field has focus, a sheet, the player under it) or came back. */
    away(on) {
      away = on
      if (on) retract(true)
    },
  }
}
