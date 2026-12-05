// /search client (src/views/search.tsx renders the page).
//   answer   #search-answer[data-mode]: "auto" (the query reads as a question) mounts the AI answer once the results are
//            painted; "chips" and "thin" (fewer than 3 videos: the first chip is drawn as the main offer) wait for a
//            tap on an "Ask" chip, so a keyword search never spends one of the visitor's free answers by itself. On a
//            failed browser check the answer says so with a "Try again" button (state "check"). The answer's stylesheet is loaded when it is needed (a pointer or focus on a chip starts it early); the
//            panel shows the waiting lines until the answer can paint styled. The answer is window.FTAnswer from /ai.js
//            (loaded before this module):
//            FTAnswer.mount(container, {question, lang, compact: true, onState}) -> {abort()}, onState 'start' | 'text' |
//            'done' | 'limit' | 'error'. On 'error' the panel folds to one line with a link to /ask (on 'limit' it keeps
//            the limit card FTAnswer put there: when more answers come, your own AI); without
//            FTAnswer the chips stay plain links to /ask?q= and a question gets that link. Every answer counts against
//            the viewer's daily AI limit (unless cached), so nothing is mounted for keywords without a tap.
//            Counted (anonymous daily totals, beacon.js, since 2026-12-04, as the page's own questions elsewhere): the
//            Ask chips came into view (ps:search, once a page view), one tapped (pq:search).
//   late     #search-late (the page's vector search timed out): GET /api/search/semantic?q=&tier=&channel= waits for
//            the query vector and returns the cards the page does not show yet; they appear as "More matches". A page
//            with no result renders its "Nothing in the library" line hidden ([data-late-empty]): it is shown only
//            when no late card came (none found, or the request failed).
import { uiLang } from './i18n.js'
import { track } from './beacon.js'

const box = document.getElementById('search-answer')
let current = null // the mounted answer: {abort()}

/** After the results are painted (two frames), when the browser is idle. */
const afterPaint = (f) =>
  requestAnimationFrame(() => requestAnimationFrame(() => (window.requestIdleCallback ? requestIdleCallback(f, { timeout: 1200 }) : setTimeout(f, 120))))

/** window.FTAnswer, once every module script has run (ai.js normally defines it before this file runs). */
function answerApi() {
  if (window.FTAnswer?.mount) return Promise.resolve(window.FTAnswer)
  return new Promise((resolve) => {
    const done = () => resolve(window.FTAnswer?.mount ? window.FTAnswer : null)
    if (document.readyState === 'complete') done()
    else addEventListener('load', done, { once: true })
  })
}

/** Fold the answer to one line: a short note (limit / error) and the link to /ask with this question. */
function foldToLine(question, why) {
  const panel = box.querySelector('[data-answer-panel]')
  const line = box.querySelector('[data-answer-line]')
  if (panel) {
    panel.hidden = true
    panel.replaceChildren()
  }
  if (!line) return
  const msg = line.querySelector('[data-answer-msg]')
  if (msg) msg.hidden = !why
  const a = line.querySelector('a')
  if (a) a.href = `/ask?q=${encodeURIComponent(question)}`
  line.hidden = false
  box.dataset.state = why || 'link'
}

/** The panel's waiting lines (src/views/search.tsx Answer renders the same for a question). */
function waitLines() {
  const w = document.createElement('div')
  w.className = 'answer-wait'
  w.setAttribute('aria-hidden', 'true')
  const k = document.createElement('span')
  k.className = 'answer-wait__kicker'
  k.textContent = box.getAttribute('aria-label') || ''
  w.append(k, document.createElement('i'), document.createElement('i'), document.createElement('i'))
  return w
}

async function open(question, chip) {
  if (!box || !question) return
  current?.abort?.()
  current = null
  for (const c of box.querySelectorAll('.ask-chip')) {
    const on = c === chip
    c.classList.toggle('is-active', on)
    if (c.dataset.ask) c.setAttribute('aria-pressed', on ? 'true' : 'false')
  }
  const api = await answerApi()
  if (!api) return foldToLine(question, null)
  const panel = box.querySelector('[data-answer-panel]')
  const line = box.querySelector('[data-answer-line]')
  if (!panel) return
  if (line) line.hidden = true
  // the waiting lines (app.css .answer-wait, the same as a question's) until the answer paints in its place
  if (!panel.querySelector('.answer-wait')) panel.replaceChildren(waitLines())
  panel.hidden = false
  box.dataset.state = 'start'
  let mine = null
  try {
    mine = api.mount(panel, {
      question,
      lang: uiLang(),
      compact: true,
      onState: (s) => {
        if (current !== mine && mine) return // a newer question took over
        box.dataset.state = s
        if (s === 'error') {
          mine?.abort?.()
          foldToLine(question, s)
        }
      },
    })
    current = mine
  } catch {
    foldToLine(question, 'error')
  }
}

if (box) {
  const mode = box.dataset.mode
  const q = box.dataset.q || ''
  // the chips are links to /ask (without scripts); here a tap opens the answer in place, so they are toggle buttons:
  // role button (aria-pressed is not allowed on a link) and Space presses them like Enter
  for (const c of box.querySelectorAll('.ask-chip[data-ask]')) {
    c.setAttribute('role', 'button')
    c.setAttribute('aria-pressed', 'false')
  }
  box.addEventListener('keydown', (e) => {
    if (e.key !== ' ' || e.repeat) return
    const chip = e.target.closest?.('.ask-chip[data-ask]')
    if (!chip) return
    e.preventDefault()
    chip.click()
  })
  // a chip opens the answer in place (a plain link to /ask without the panel, or with a modifier key)
  box.addEventListener('click', (e) => {
    const chip = e.target.closest?.('.ask-chip[data-ask]')
    if (!chip || e.button) return
    track({ t: 'a', k: 'pq:search' }) // a question asked (in place, or on /ask in a new tab)
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    if (!window.FTAnswer?.mount) return
    e.preventDefault()
    open(chip.dataset.ask, chip)
  })
  // a pointer over, a finger on or focus in a chip: start loading the answer's styles, so a tap paints sooner
  const early = () => window.FTAnswer?.css?.()
  for (const ev of ['pointerover', 'touchstart', 'focusin']) box.addEventListener(ev, early, { once: true, passive: true })
  // a question reads as a request for an answer; keywords (also a thin page: its first chip is drawn as the main offer,
  // app.css) wait for a tap: an answer is never spent without one
  if (mode === 'auto') afterPaint(() => open(q, null))
  // the chips shown: once a page view, when most of their row first comes into view
  const row = box.querySelector('.ask-row')
  if (row && mode !== 'auto' && 'IntersectionObserver' in window) {
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((en) => en.isIntersecting)) return
        io.disconnect()
        track({ t: 'a', k: 'ps:search' })
      },
      { threshold: 0.6 },
    )
    io.observe(row)
  }
}

// ---------------------------------------------------------------- late semantic results ("More matches")
const late = document.getElementById('search-late')
if (late) {
  const p = new URLSearchParams({ q: late.dataset.q || '' })
  if (late.dataset.tier) p.set('tier', late.dataset.tier)
  if (late.dataset.handle) p.set('channel', late.dataset.handle)
  const empty = document.querySelector('[data-late-empty]')
  const none = () => {
    if (empty) empty.hidden = false
  }
  fetch(`/api/search/semantic?${p}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (!d || typeof d.html !== 'string' || !d.html) return none()
      const shown = new Set([...document.querySelectorAll('main [data-video-id]')].map((n) => n.dataset.videoId))
      const grid = document.createElement('div')
      grid.className = 'video-grid video-grid--list'
      grid.dataset.navList = ''
      grid.innerHTML = d.html // server-rendered card markup (the same component as the rest of the page)
      for (const card of [...grid.children]) if (shown.has(card.dataset.videoId)) card.remove()
      if (!grid.children.length) return none()
      late.querySelector('[data-late-list]')?.replaceChildren(grid)
      late.hidden = false
      document.dispatchEvent(new CustomEvent('ft:content'))
    })
    .catch(none)
}
