// The page's own questions, in its flow (2026-12-04; src/ai/entry.ts, AI_PAGE_ASK / AI_HOME_ASK; markup
// views/components.tsx PageAskRow; styles app.css .page-ask, the panel ai.css .companion__panel). Loaded by app.js when the
// row is shown. The three questions the round Ask button's sheet has, where the question arises: in the head of a name,
// a channel or a channel-category page, under the home page's line about the site. One tap answers in place, under the
// row (window.FTAnswer.mount from /ai.js, loaded when a pointer, a finger or focus reaches the row: streamed, the cited
// videos as cards, web sources as text rows, follow-up questions answered here too); the tapped question again, or the
// panel's close button, closes it. Without scripts each question is a link to /ask.
// A ready question's answer is usually kept (24 h, router.ts fixedForm), and a kept answer is free: no daily count, no
// browser check, no model call. One that is not kept is an ordinary free answer under the usual caps; it is asked even
// while the browser knows today's free answers are used up (tryCached), and the limit card shows when the server says so.
// Counted (anonymous daily totals, beacon.js; nothing on a watch page of a video that may be made for kids, app.js): the
// row came into view (ps:<kind>, once a page view) and a question tapped (pq:<kind>).
// Tells the page (event ft:ai-answer, {from: 'page', state: 'start' | 'done' | 'end'}) while an answer is written, so the
// ring around the Ask button flows with it (ask-ring.js), and (event ft:page-ask, {open}) when the panel opens or closes.
import { track } from './beacon.js'

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches
const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}
const SVG = 'http://www.w3.org/2000/svg'
function closeIcon() {
  const s = document.createElementNS(SVG, 'svg')
  s.setAttribute('viewBox', '0 0 24 24')
  s.setAttribute('aria-hidden', 'true')
  s.setAttribute('class', 'companion__x')
  const p = document.createElementNS(SVG, 'path')
  p.setAttribute('d', 'M6 6l12 12M18 6L6 18')
  s.append(p)
  return s
}

/** /ai.js as the page has it (one instance only, so its boot code never runs twice); other pages load it here. */
let kitLoad = null
function answerKit() {
  if (window.FTAnswer) return Promise.resolve(window.FTAnswer)
  const src = document.querySelector('script[type="module"][src^="/ai.js"]')?.getAttribute('src')
  kitLoad ||= import(src || '/ai.js').then(
    () => window.FTAnswer,
    (err) => ((kitLoad = null), Promise.reject(err)),
  )
  return kitLoad
}

/** Start the row. o: {counts: whether this page counts its entrances}. */
export function initPageAsk(box, o = {}) {
  const kind = box.dataset.pageAsk || 'page'
  const count = (k) => o.counts && track({ t: 'a', k: `${k}:${kind}` })
  const chips = [...box.querySelectorAll('.page-ask__q[data-q]')]
  if (!chips.length) return null

  // the panel: the question asked, a close button, the answer (the watch page's companion's, ai.css)
  const panel = el('div', 'companion__panel page-ask__panel')
  panel.id = `page-ask-panel-${kind}`
  panel.hidden = true
  const head = el('div', 'companion__head')
  const asked = el('p', 'companion__asked')
  asked.dir = 'auto'
  const x = el('button', 'icon-btn companion__close')
  x.type = 'button'
  x.setAttribute('aria-label', box.dataset.close || 'Close')
  x.append(closeIcon())
  head.append(asked, x)
  const out = el('div', 'ai-out companion__out')
  out.setAttribute('aria-live', 'polite')
  panel.append(head, out)
  box.append(panel)

  // the chips are links to /ask (without scripts); here a tap answers in place, so they are disclosure buttons: role
  // button (aria-expanded is not allowed on a link), Space presses them like Enter
  for (const c of chips) {
    c.setAttribute('role', 'button')
    c.setAttribute('aria-expanded', 'false')
    c.setAttribute('aria-controls', panel.id)
  }

  let run = null
  let openQ = ''
  let writing = false
  const answerState = (state) => {
    if (state === 'start' ? writing : !writing) return
    writing = state === 'start'
    document.dispatchEvent(new CustomEvent('ft:ai-answer', { detail: { from: 'page', state } }))
  }
  const tell = (open) => document.dispatchEvent(new CustomEvent('ft:page-ask', { detail: { open } }))
  const mark = (q) => {
    for (const c of chips) {
      const on = !!q && c.dataset.q === q
      c.classList.toggle('is-active', on)
      c.setAttribute('aria-expanded', String(on))
    }
  }
  function shut() {
    run?.abort?.()
    run = null
    answerState('end')
    openQ = ''
    panel.hidden = true
    out.replaceChildren()
    mark('')
    tell(false)
  }
  x.addEventListener('click', () => {
    const back = chips.find((c) => c.dataset.q === openQ)
    shut()
    back?.focus({ preventScroll: true })
  })

  async function ask(q) {
    run?.abort?.()
    run = null
    openQ = q
    asked.textContent = q
    mark(chips.some((c) => c.dataset.q === q) ? q : '')
    let kit = null
    try {
      kit = await answerKit()
      await kit.css() // the panel's styles come with the answer's (ai.css)
    } catch {
      kit = null
    }
    if (openQ !== q) return // another question (or the close button) came first
    if (!kit?.mount) {
      location.href = `/ask?q=${encodeURIComponent(q)}` // the answer could not load (offline, an old cached page)
      return
    }
    out.replaceChildren()
    panel.hidden = false
    tell(true)
    // on a phone the panel opens under the row: bring its top into view when it starts below the screen
    const r = panel.getBoundingClientRect()
    if (r.top > innerHeight - 96) panel.scrollIntoView({ block: 'nearest', behavior: still() ? 'auto' : 'smooth' })
    let mine = null // (mount may report its first state before it returns)
    mine = run = kit.mount(out, {
      question: q,
      compact: true,
      tryCached: true,
      limitSearch: true,
      // only /ask and /search allow pictures from other sites (their CSP): web sources as text rows here
      textSources: true,
      // a follow-up question in the answer is answered here too
      onAsk: (next) => ask(String(next || '').trim().slice(0, 500)),
      onState: (st) => {
        if (mine && run !== mine) return // a later question took over (or the panel closed)
        if (st === 'start') answerState('start')
        else if (st === 'done') answerState('done')
        else if (st !== 'text') answerState('end')
      },
    })
  }

  box.addEventListener('click', (e) => {
    const c = e.target.closest?.('.page-ask__q[data-q]')
    if (!c || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return // a new tab: the link to /ask
    e.preventDefault()
    const q = c.dataset.q
    if (openQ === q) return shut()
    count('pq')
    ask(q)
  })
  box.addEventListener('keydown', (e) => {
    if (e.key !== ' ' || e.repeat) return
    const c = e.target.closest?.('.page-ask__q[data-q]')
    if (!c) return
    e.preventDefault()
    c.click()
  })
  // a pointer over, a finger on or focus in the row: the answer's code and styles start loading, so a tap paints sooner
  const early = () => answerKit().then((k) => k?.css?.(), () => {})
  for (const ev of ['pointerover', 'touchstart', 'focusin']) box.addEventListener(ev, early, { once: true, passive: true })
  // shown: once a page view, when most of the row first comes into view
  if (o.counts && 'IntersectionObserver' in window) {
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((en) => en.isIntersecting)) return
        io.disconnect()
        count('ps')
      },
      { threshold: 0.6 },
    )
    io.observe(box.querySelector('.ask-row') || box)
  }
  return {
    /** The Ask button brings an answer the visitor has not seen into view (the ring's dot). */
    reveal() {
      if (!panel.hidden) panel.scrollIntoView({ block: 'nearest', behavior: still() ? 'auto' : 'smooth' })
      return !panel.hidden
    },
  }
}
