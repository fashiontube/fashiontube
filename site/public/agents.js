// /agents (src/access/page.tsx): a copy button on the MCP address and on every code block. The page marks each of
// them with data-copy and this script adds the buttons, so without JavaScript there is no button that does nothing.
// A button copies its block's <code> exactly as shown. When the clipboard refuses (or there is none: a page over plain
// http, an older browser), the block's text is selected and the button says which keys finish the copy.
// The page is in English only, so its three strings are here and not in the i18n files.
// Screen readers: the button's name stays "Copy" (aria-label; the visible words are hidden from them) and one polite
// status region says what happened, so each change is read once.

const COPY = 'Copy'
const COPIED = 'Copied'
const PLATFORM = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || ''
const PRESS = /mac|iphone|ipad|ipod/i.test(PLATFORM) ? 'Press ⌘C' : 'Press Ctrl+C'
const DONE_MS = 1500
const HINT_MS = 6000

const SVG_NS = 'http://www.w3.org/2000/svg'
function icon(paths) {
  const s = document.createElementNS(SVG_NS, 'svg')
  s.setAttribute('viewBox', '0 0 24 24')
  s.setAttribute('width', '15')
  s.setAttribute('height', '15')
  s.setAttribute('fill', 'none')
  s.setAttribute('stroke', 'currentColor')
  s.setAttribute('stroke-width', '2')
  s.setAttribute('stroke-linecap', 'round')
  s.setAttribute('stroke-linejoin', 'round')
  s.setAttribute('aria-hidden', 'true')
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path')
    p.setAttribute('d', d)
    s.append(p)
  }
  return s
}
const COPY_ICON = ['M10.5 8.5h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z', 'M15.5 8.5v-3a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3']
const CHECK_ICON = ['m5.5 12.5 4 4 9-9.5']

function makeButton() {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'btn copy-btn'
  b.setAttribute('aria-label', COPY)
  // the three states (icon and words) share one cell, so "Copy" and "Copied" take the same width and the button does
  // not jump; the hint takes its room only while it shows
  const states = document.createElement('span')
  states.className = 'copy-btn__text'
  states.setAttribute('aria-hidden', 'true')
  for (const [cls, paths, text] of [
    ['copy-btn__idle', COPY_ICON, COPY],
    ['copy-btn__done', CHECK_ICON, COPIED],
    ['copy-btn__hint', COPY_ICON, PRESS],
  ]) {
    const s = document.createElement('span')
    s.className = cls
    s.append(icon(paths), text)
    states.append(s)
  }
  b.append(states)
  return b
}

const root = document.querySelector('.agents')
const blocks = root ? root.querySelectorAll('[data-copy]') : []

let status = null
let sayTimer = 0
/** Read once by screen readers; emptied first, so the same words twice in a row are read twice. */
function say(text) {
  if (!status) return
  clearTimeout(sayTimer)
  status.textContent = ''
  sayTimer = setTimeout(() => (status.textContent = text), 50)
}

function selectAll(node) {
  const sel = getSelection()
  if (!sel) return
  const r = document.createRange()
  r.selectNodeContents(node)
  sel.removeAllRanges()
  sel.addRange(r)
}

/** The block whose text was selected for a copy by hand, until that copy happens or the hint goes away. */
let waiting = null

for (const block of blocks) {
  const source = block.querySelector('code') || block
  const btn = makeButton()
  let timer = 0
  const show = (state, ms) => {
    clearTimeout(timer)
    btn.dataset.state = state
    timer = setTimeout(() => {
      btn.dataset.state = ''
      if (waiting?.source === source) waiting = null
    }, ms)
  }
  const copied = () => {
    if (waiting?.source === source) waiting = null
    show('done', DONE_MS)
    say(COPIED)
  }
  btn.addEventListener('click', () => {
    let job
    try {
      // called in the click itself: Safari allows a clipboard write only while the click is being handled
      job = navigator.clipboard.writeText(source.textContent)
    } catch (err) {
      job = Promise.reject(err)
    }
    Promise.resolve(job).then(copied, () => {
      selectAll(source)
      waiting = { source, copied }
      show('hint', HINT_MS)
      say(PRESS)
    })
  })
  block.append(btn)
  block.classList.add('has-copy')
}

if (blocks.length) {
  status = document.createElement('span')
  status.className = 'visually-hidden'
  status.setAttribute('role', 'status')
  root.append(status)
  // the person finished by hand: the button says so too
  document.addEventListener('copy', () => {
    const sel = getSelection()
    if (waiting && sel?.rangeCount && waiting.source.contains(sel.anchorNode)) waiting.copied()
  })
}
