// Global client behaviour: watch-later buttons, keyboard shortcuts, list selection, language picker, help,
// and the v2 shell (rail toggle, sheets, horizontal scrollers, iOS large-title collapse, scroll-edge hairline).
import { state } from './state.js'
import { relTime, t, uiLang } from './i18n.js'
import { track as beaconTrack } from './beacon.js' // anonymous click statistics (search results, entity pages, tag chips, the AI's entrances); see /privacy
import { initRing, LOOK_KEY, pickLook } from './ask-ring.js' // the ring around the round Ask button (AI_FLOAT_RING)

// ---------------------------------------------------------------- watch later buttons
function paintLater(root = document) {
  for (const btn of root.querySelectorAll('[data-later]')) {
    const on = state.isLater(btn.dataset.later)
    btn.setAttribute('aria-pressed', on ? 'true' : 'false')
    const label = on ? btn.dataset.labelRemove || t('video.later_remove') : btn.dataset.labelAdd || t('video.later_add')
    btn.title = label
    btn.setAttribute('aria-label', label)
    const text = btn.querySelector('.later-btn__text')
    if (text) text.textContent = label
  }
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('[data-later]')
  if (!btn) return
  e.preventDefault()
  state.toggleLater(btn.dataset.later)
})
document.addEventListener('ft:state', () => paintLater())
document.addEventListener('ft:content', () => {
  paintLater()
  selected = -1
})
paintLater()

// ---------------------------------------------------------------- upcoming streams: countdown in the viewer's own time zone
// The server renders a relative fallback (HTML is edge-cached for everyone); this rewrites it as
// "Starts in 3 hours · Wed, Nov 5, 1:00 PM" and keeps it current.
let whenFmt = null
function paintCountdowns() {
  const els = document.querySelectorAll('time[data-countdown]')
  if (!els.length) return false
  try {
    whenFmt ||= new Intl.DateTimeFormat(uiLang(), { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  } catch {
    whenFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  }
  for (const el of els) {
    const at = Date.parse(el.getAttribute('datetime') || '')
    if (Number.isNaN(at)) continue
    const when = whenFmt.format(at)
    el.title = when
    el.textContent = at > Date.now() ? `${t('live.starts', { when: relTime(at) })} · ${when}` : t('live.starting')
  }
  return true
}
if (paintCountdowns()) setInterval(paintCountdowns, 30_000)
document.addEventListener('ft:content', () => paintCountdowns())

// ---------------------------------------------------------------- selection (j / k / Enter)
let selected = -1
const items = () => [...document.querySelectorAll('main [data-nav-item]')].filter((el) => el.offsetParent !== null)

function select(i) {
  const list = items()
  if (!list.length) return
  list.forEach((el) => el.classList.remove('is-selected'))
  selected = Math.max(0, Math.min(list.length - 1, i))
  const el = list[selected]
  el.classList.add('is-selected')
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' })
}
const current = () => (selected >= 0 ? items()[selected] : null)

// ---------------------------------------------------------------- channel avatars that fail to load -> letter avatar
document.addEventListener(
  'error',
  (e) => {
    const img = e.target
    if (!(img instanceof HTMLImageElement) || !img.matches('img.avatar')) return
    const span = document.createElement('span')
    span.className = 'avatar avatar--letter'
    span.setAttribute('style', img.getAttribute('style') || '')
    span.setAttribute('aria-hidden', 'true')
    const name = img.closest('.card')?.querySelector('.card__channel')?.textContent || img.closest('.channel-row, .channel-head, .channel-line')?.textContent || '?'
    span.textContent = name.trim().charAt(0).toUpperCase()
    img.replaceWith(span)
  },
  true,
)

// ---------------------------------------------------------------- video thumbnails YouTube no longer has -> card left out
// A video removed at YouTube before the 30-day refresh notices: its hqdefault answers 404 with a 120×90 grey placeholder
// (an `error` in some browsers; in others the placeholder loads, so its natural size gives it away; hqdefault is 480×360).
// Its card leaves its grid or row only when that moves nothing on screen: it is after what is in view (below the viewport,
// or past the end of its row's visible part). A card in view, or above it, keeps its place and shows its empty frame
// instead of the placeholder. Never the video the page is about. Video cards and Shorts cards only: the Shorts feed's
// posters (.short__poster), the player and the tier tiles are left alone.
const CARD_THUMB = '.card__thumb img, .short-card__thumb img'
const pageVideo = /^\/(?:v|shorts)\/([A-Za-z0-9_-]{11})(?:$|[/?#])/.exec(location.pathname)?.[1] ?? null
// With a srcset (lib/format.ts thumbSet) the browser reports a picture's size divided by the density it chose, so the
// placeholder is not 120×90 there; it keeps its 4:3 shape, which neither 16:9 file of the set has.
const missingThumb = (img) =>
  img.complete && (img.naturalWidth === 0 || (img.naturalWidth === 120 && img.naturalHeight === 90) || (!!img.getAttribute('srcset') && img.naturalWidth < img.naturalHeight * 1.55))
/** The nearest ancestor that scrolls sideways (a shelf or a Shorts row), or null. */
function rowOf(el) {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (p.scrollWidth > p.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(p).overflowX)) return p
  }
  return null
}
/** True when removing `el` moves nothing the visitor can see now. */
function afterView(el) {
  const r = el.getBoundingClientRect()
  if (r.top >= innerHeight) return true
  if (r.bottom <= 0) return false // above: the page under the visitor would move up
  const row = rowOf(el)
  if (!row) return false
  const box = row.getBoundingClientRect()
  return getComputedStyle(row).direction === 'rtl' ? r.right <= box.left : r.left >= box.right
}
// hq720 / oar2 (the sharp pictures, lib/format.ts: YouTube's WebP copies, hq720 in a srcset with mqdefault) that YouTube
// does not have: back to hqdefault.jpg, which every video has (without the srcset, which the browser would choose from
// again)
const SHARP = /^https:\/\/i\.ytimg\.com\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\/(?:hq720|oar2|mqdefault)\.(?:jpg|webp)(?:$|\?)/
function toPlain(img) {
  const m = SHARP.exec(img.currentSrc || img.src)
  if (!m) return false
  const src = `https://i.ytimg.com/vi/${m[1]}/hqdefault.jpg`
  if (!img.hasAttribute('srcset')) {
    img.src = src
    return true
  }
  // a new element with the same attributes: an <img> with src and srcset keeps the density it chose for its next
  // picture, also with the srcset removed or in a clone (Chromium and WebKit, 11-29), so hqdefault's 120×90 placeholder
  // would not read as 120×90 there
  const plain = document.createElement('img')
  for (const a of img.attributes) if (a.name !== 'srcset' && a.name !== 'sizes' && a.name !== 'src') plain.setAttribute(a.name, a.value)
  plain.src = src
  img.replaceWith(plain)
  return true
}
document.addEventListener('error', (e) => e.target instanceof HTMLImageElement && !e.target.matches(CARD_THUMB) && toPlain(e.target), true)
document.addEventListener('load', (e) => e.target instanceof HTMLImageElement && !e.target.matches(CARD_THUMB) && missingThumb(e.target) && toPlain(e.target), true)
function leaveOut(img) {
  if (toPlain(img)) return
  const card = img.closest('.card, .short-card')
  if (!card || card.hidden || card.dataset.videoId === pageVideo) return
  if (afterView(card)) card.hidden = true
  else img.style.visibility = 'hidden' // the frame's own background shows, nothing moves
}
document.addEventListener('error', (e) => e.target instanceof HTMLImageElement && e.target.matches(CARD_THUMB) && leaveOut(e.target), true)
document.addEventListener('load', (e) => e.target instanceof HTMLImageElement && e.target.matches(CARD_THUMB) && missingThumb(e.target) && leaveOut(e.target), true)
// pictures that failed or loaded before this module ran, and those of content added later (more results, a new page part)
const sweepThumbs = () => {
  for (const img of document.querySelectorAll(CARD_THUMB)) if (missingThumb(img)) leaveOut(img)
}
sweepThumbs()
document.addEventListener('ft:content', sweepThumbs)

// ---------------------------------------------------------------- dialogs: help + sheets
const help = document.getElementById('help-dialog')
const openHelp = () => help && !help.open && help.showModal()
document.querySelectorAll('[data-help-open]').forEach((b) => b.addEventListener('click', openHelp))
const anyDialogOpen = () => !!document.querySelector('dialog[open]')
for (const d of document.querySelectorAll('dialog')) {
  // tap on the scrim (the dialog box itself, outside its content) closes it
  d.addEventListener('click', (e) => {
    if (e.target !== d) return
    const r = d.getBoundingClientRect()
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
    if (!inside) d.close()
  })
}
document.addEventListener('click', (e) => {
  const opener = e.target.closest?.('[data-sheet-open]')
  if (!opener) return
  const d = document.getElementById(opener.dataset.sheetOpen)
  if (d && !d.open) d.showModal()
})

// ---------------------------------------------------------------- rail: collapse (wide desktop) or drawer (tablet, watch)
const root = document.documentElement
const railToggle = document.querySelector('[data-rail-toggle]')
const railScrim = document.querySelector('[data-rail-scrim]')
const wide = matchMedia('(min-width: 1280px)')
/** Wide screens show the full rail beside the page (the button collapses it to the mini rail); elsewhere, and always on
 *  the watch page and Shorts, the button opens the rail as a drawer. */
const railInline = () => wide.matches && !['watch', 'shorts'].includes(document.body.dataset.page)
/** aria-expanded says whether the full rail is out now: beside the page and not collapsed, or the drawer open. */
const paintRailToggle = () =>
  railToggle?.setAttribute('aria-expanded', (railInline() ? !root.classList.contains('rail-collapsed') : root.classList.contains('rail-open')) ? 'true' : 'false')
const setDrawer = (open) => {
  root.classList.toggle('rail-open', open)
  if (railScrim) railScrim.hidden = !open
  paintRailToggle()
}
railToggle?.addEventListener('click', () => {
  if (railInline()) {
    const mini = root.classList.toggle('rail-collapsed')
    document.cookie = `rail=${mini ? 'mini' : 'full'}; path=/; max-age=31536000; SameSite=Lax`
    paintRailToggle()
  } else setDrawer(!root.classList.contains('rail-open'))
})
railScrim?.addEventListener('click', () => setDrawer(false))
wide.addEventListener('change', () => setDrawer(false))
paintRailToggle()

// ---------------------------------------------------------------- the Home Screen app's back button (layout.tsx Header)
// Back in history when the visitor came from one of our pages (as the Shorts page's ‹ does), else the link goes home.
document.querySelector('[data-back]')?.addEventListener('click', (e) => {
  try {
    if (document.referrer && new URL(document.referrer).origin === location.origin && history.length > 1) {
      e.preventDefault()
      history.back()
    }
  } catch {
    /* follow the link home */
  }
})

// ---------------------------------------------------------------- horizontal scrollers (chips row, shelf)
for (const box of document.querySelectorAll('[data-scroll]')) {
  const track = box.querySelector('[data-scroll-track]')
  if (!track) continue
  const rtl = getComputedStyle(track).direction === 'rtl'
  const update = () => {
    const x = Math.abs(track.scrollLeft)
    box.toggleAttribute('data-can-prev', x > 4)
    box.toggleAttribute('data-can-next', x < track.scrollWidth - track.clientWidth - 4)
  }
  box.querySelectorAll('[data-scroll-step]').forEach((b) =>
    b.addEventListener('click', () => {
      const dir = Number(b.dataset.scrollStep) * (rtl ? -1 : 1)
      track.scrollBy({ left: dir * track.clientWidth * 0.8, behavior: reduceMotion() ? 'auto' : 'smooth' })
    }),
  )
  // keep the active chip in view (instant, before the user looks)
  const on = track.querySelector('.is-active')
  if (on && on !== track.firstElementChild) track.scrollLeft = on.offsetLeft - (track.clientWidth - on.offsetWidth) / 2
  track.addEventListener('scroll', update, { passive: true })
  addEventListener('resize', update, { passive: true })
  update()
}

// ---------------------------------------------------------------- app bar: scroll-edge hairline + iOS large-title collapse
const onScroll = () => root.classList.toggle('is-scrolled', scrollY > 2)
addEventListener('scroll', onScroll, { passive: true })
onScroll()
const largeTitle = document.querySelector('main .page-head__title, main .ai-page__title, main .ai-chat__title')
const bar = document.getElementById('appbar')
if (largeTitle && bar && 'IntersectionObserver' in window) {
  // the bar's height changes with the layout (one or two rows; a folding phone opened or closed): observe again then
  let io = null
  let barH = -1
  const watchTitle = () => {
    const h = bar.offsetHeight
    if (h === barH) return
    barH = h
    io?.disconnect()
    io = new IntersectionObserver(([en]) => root.classList.toggle('title-collapsed', !en.isIntersecting && en.boundingClientRect.top < h), {
      rootMargin: `-${h}px 0px 0px 0px`,
    })
    io.observe(largeTitle)
  }
  watchTitle()
  addEventListener('resize', watchTitle, { passive: true })
}

// ---------------------------------------------------------------- keyboard
const isTyping = (el) => el?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]')
function reduceMotion() {
  return matchMedia('(prefers-reduced-motion: reduce)').matches
}

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
  if (e.key === 'Escape') {
    if (isTyping(e.target)) e.target.blur()
    if (root.classList.contains('rail-open')) setDrawer(false)
    return
  }
  if (isTyping(e.target) || anyDialogOpen()) return
  switch (e.key) {
    case 'j':
      select(selected + 1)
      break
    case 'k':
      select(selected < 0 ? 0 : selected - 1)
      break
    case 'Enter': {
      if (e.target.closest?.('a, button')) return // let the focused control act
      const link = current()?.querySelector('a[href]')
      if (!link) return
      link.click()
      break
    }
    case '/': {
      const input = document.getElementById('search-input')
      if (!input) return
      input.focus()
      input.select()
      break
    }
    case 'l': {
      const id = current()?.dataset.videoId || document.body.dataset.videoId
      if (!id) return
      state.toggleLater(id)
      break
    }
    case '?':
      openHelp()
      break
    default:
      return
  }
  e.preventDefault()
})

// ---------------------------------------------------------------- language menu (header) and language links
// Every language choice is a plain ?lang= link (the server keeps the cookie); the choice also goes to local state.
// The header menu is a <details>: Escape and a click outside close it, ↑ ↓ Home End move between the languages,
// and opening it from the keyboard puts focus on the current language.
for (const a of document.querySelectorAll('a[data-lang]')) a.addEventListener('click', () => state.setLang(a.dataset.lang))
// The phone "More" tab is /browse, so its language rows (?lang= links to /browse) took the visitor off the page they
// were on. Point them at that page instead: the same-origin referrer, unless it is /browse itself. The server renders
// /browse links (the page is edge-cached for everyone), so this is done here; without a referrer they stay on /browse.
if (document.body.dataset.page === 'browse') {
  let from = null
  try {
    const r = new URL(document.referrer)
    if (r.origin === location.origin && r.pathname !== '/browse') from = r
  } catch {
    /* no referrer */
  }
  if (from)
    for (const a of document.querySelectorAll('.lang-list a[data-lang]')) {
      const u = new URL(from.pathname + from.search, location.origin)
      u.searchParams.set('lang', a.dataset.lang)
      a.href = u.pathname + u.search
    }
}
for (const menu of document.querySelectorAll('[data-lang-menu]')) {
  const btn = menu.querySelector('summary')
  const links = () => [...menu.querySelectorAll('a[data-lang]')]
  let viaKey = false
  const close = (refocus) => {
    if (!menu.open) return
    menu.open = false
    if (refocus) btn.focus()
  }
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') viaKey = true
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !menu.open) {
      e.preventDefault()
      viaKey = true
      menu.open = true
    }
  })
  menu.addEventListener('toggle', () => {
    if (menu.open && viaKey) (menu.querySelector('a[aria-current]') || links()[0])?.focus()
    viaKey = false
  })
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && menu.open) {
      e.preventDefault()
      e.stopPropagation()
      return close(true)
    }
    const list = links()
    const i = list.indexOf(document.activeElement)
    let j = null
    if (e.key === 'ArrowDown') j = i < 0 ? 0 : (i + 1) % list.length
    else if (e.key === 'ArrowUp') j = i < 0 ? list.length - 1 : (i - 1 + list.length) % list.length
    else if (e.key === 'Home' && i >= 0) j = 0
    else if (e.key === 'End' && i >= 0) j = list.length - 1
    if (j == null || !menu.open) return
    e.preventDefault()
    list[j].focus()
  })
  document.addEventListener('pointerdown', (e) => menu.open && !menu.contains(e.target) && close(false))
  menu.addEventListener('focusout', (e) => menu.open && e.relatedTarget && !menu.contains(e.relatedTarget) && close(false))
}

// ---------------------------------------------------------------- small menus (<details data-pop>, e.g. "Ask about …")
// Escape and a click outside close them; opening one closes the others.
const pops = [...document.querySelectorAll('details[data-pop]')]
if (pops.length) {
  document.addEventListener('pointerdown', (e) => {
    for (const d of pops) if (d.open && !d.contains(e.target)) d.open = false
  })
  for (const d of pops) {
    d.addEventListener('toggle', () => d.open && pops.forEach((o) => o !== d && (o.open = false)))
    d.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !d.open) return
      e.preventDefault()
      e.stopPropagation()
      d.open = false
      d.querySelector('summary')?.focus()
    })
  }
}

// ---------------------------------------------------------------- search or ask: typed example questions
// .ask-hint (header field, /ask composer) shows the placeholder, then example questions (nav.ask_ex_N) typed in,
// held about 2 s and erased, one after another. It runs while the field is empty (with or without focus), on screen
// and the page is visible; text in the field stops it, clearing the field starts it again. Tab or → in the empty
// field takes the example shown; the Ask / send button with an empty field asks it. aria-hidden: screen readers
// get the real placeholder. Nothing of this under prefers-reduced-motion (the native placeholder shows, as without
// JavaScript). It rests after two examples or 30 s without the field being used (the placeholder comes back, and no
// timer runs); focus or typing in the field starts it again.
const EXAMPLES = []
for (let i = 1; i <= 12; i++) {
  const s = t(`nav.ask_ex_${i}`)
  if (s !== `nav.ask_ex_${i}`) EXAMPLES.push(s)
}
const TYPE_MS = 46
const ERASE_MS = 18
const HOLD_MS = 2100
const GAP_MS = 380
const FIRST_MS = 1300
const REST_AFTER = 2 // examples shown since the field was last used
const REST_MS = 30_000 // or this long since then

const hintShown = (f) => (f.isExample ? f.text : null)
const hintRunning = (f) => !document.hidden && f.onScreen && !f.input.value && !f.resting
/** The field was used (focus, typing, cleared): the examples may run again. */
function hintWake(f) {
  f.resting = false
  f.shown = 0
  f.since = Date.now()
}
/** Back to the placeholder and no timer, until the field is used again. */
function hintRest(f) {
  hintStop(f)
  f.resting = true
  f.isExample = false
  f.text = null
  f.chars = Array.from(f.input.placeholder || '')
  f.n = f.chars.length
  f.phase = 'hold'
  f.form?.classList.remove('has-example')
  hintRender(f)
}
function hintRender(f) {
  f.hint.textContent = f.chars.slice(0, f.n).join('')
  f.hint.classList.toggle('is-typing', f.phase === 'type' || f.phase === 'erase')
}
function hintStop(f) {
  clearTimeout(f.timer)
  f.timer = null
}
function hintSchedule(f, ms) {
  clearTimeout(f.timer)
  f.timer = setTimeout(() => hintStep(f), ms)
}
function hintKick(f, ms) {
  if (hintRunning(f) && !f.timer) hintSchedule(f, ms)
}
/** The next example that fits the field uncut (a narrow phone field skips the longest ones). */
function hintPick(f) {
  let pick = EXAMPLES[(f.i + 1) % EXAMPLES.length]
  for (let k = 0; k < EXAMPLES.length; k++) {
    f.i = (f.i + 1) % EXAMPLES.length
    f.hint.textContent = EXAMPLES[f.i]
    if (f.hint.scrollWidth <= f.hint.clientWidth + 1) {
      pick = EXAMPLES[f.i]
      break
    }
  }
  f.hint.textContent = ''
  return pick
}
function hintStep(f) {
  f.timer = null
  if (!hintRunning(f)) return
  if (f.phase === 'type') {
    f.n++
    if (f.n >= f.chars.length) f.phase = 'hold'
    hintRender(f)
    hintSchedule(f, f.phase === 'hold' ? HOLD_MS : TYPE_MS + Math.random() * 40 - 12)
  } else if (f.phase === 'hold') {
    f.phase = 'erase'
    hintSchedule(f, ERASE_MS)
  } else if (f.phase === 'erase') {
    f.n--
    if (f.n <= 0) f.phase = 'gap'
    hintRender(f)
    hintSchedule(f, f.phase === 'gap' ? GAP_MS : ERASE_MS)
  } else {
    if (f.shown >= REST_AFTER || Date.now() - f.since > REST_MS) return hintRest(f)
    f.shown++
    f.text = hintPick(f)
    f.chars = Array.from(f.text)
    f.isExample = true
    f.n = 0
    f.phase = 'type'
    f.form?.classList.add('has-example')
    hintRender(f)
    hintSchedule(f, TYPE_MS)
  }
}
function useExample(f, ex) {
  hintStop(f)
  f.hadText = true
  f.input.value = ex
  f.input.dispatchEvent(new Event('input', { bubbles: true })) // the composer grows to fit; the hint hides
  try {
    f.input.setSelectionRange(ex.length, ex.length)
  } catch {
    /* not a text control */
  }
}

const hintFields = []
if (EXAMPLES.length && !reduceMotion()) {
  for (const hint of document.querySelectorAll('.ask-hint')) {
    const wrap = hint.parentElement
    const input = wrap?.querySelector('input, textarea')
    if (!input) continue
    const chars = Array.from(input.placeholder || '')
    const f = { hint, wrap, input, form: input.form, i: Math.floor(Math.random() * EXAMPLES.length), chars, n: chars.length, phase: 'hold', text: null, isExample: false, timer: null, onScreen: true, hadText: !!input.value, resting: false, shown: 0, since: Date.now() }
    hintFields.push(f)
    wrap.classList.add('has-hint')
    hint.classList.add('is-live')
    hintRender(f)
    hint.hidden = !!input.value

    // text in the field stops the examples; clearing it starts a fresh one
    const sync = () =>
      setTimeout(() => {
        const empty = !input.value
        hint.hidden = !empty
        if (!empty) {
          f.hadText = true
          return hintStop(f)
        }
        if (f.hadText) {
          f.hadText = false
          hintWake(f)
          f.phase = 'gap'
          f.n = 0
          hintRender(f)
        }
        hintKick(f, f.phase === 'gap' ? 250 : 600)
      }, 0)
    for (const ev of ['input', 'blur']) input.addEventListener(ev, sync)
    input.form?.addEventListener('submit', sync)
    addEventListener('pageshow', sync) // a form restored from the back/forward cache keeps its text
    // focus while the placeholder still shows: go on to the first example now (also after the examples rested)
    input.addEventListener('focus', () => {
      hintWake(f)
      if (!f.isExample && f.phase === 'hold' && hintRunning(f)) hintSchedule(f, 350)
    })
    // Tab (or → / ← in right-to-left) in the empty field takes the example shown
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || input.value) return
      const ex = hintShown(f)
      const endKey = getComputedStyle(input).direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight'
      if (!ex || !((e.key === 'Tab' && !e.shiftKey) || e.key === endKey)) return
      e.preventDefault()
      useExample(f, ex)
    })
    // the Ask (header) or send (/ask) button with an empty field asks the example shown
    input.form?.querySelector('.ask-btn')?.addEventListener('click', () => {
      const ex = hintShown(f)
      if (!input.value.trim() && ex) input.value = ex
    })
    hintKick(f, FIRST_MS)
  }
  const io = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
    for (const en of entries) {
      const f = hintFields.find((x) => x.wrap === en.target)
      if (!f) continue
      f.onScreen = en.isIntersecting
      if (f.onScreen) hintKick(f, 500)
      else hintStop(f)
    }
  }) : null
  for (const f of hintFields) io?.observe(f.wrap)
  document.addEventListener('visibilitychange', () => {
    for (const f of hintFields) document.hidden ? hintStop(f) : hintKick(f, 500)
  })
}

// ---------------------------------------------------------------- the Ask button once today's free answers are used
// ai-limit.js (loaded only when the browser remembers a limit, or ai.js just learned one) marks the header field
// (data-ai-limit) and gives the Ask button a title saying until when; the button still opens /ask, where the limit card
// shows at once. Repainted when the limit ends.
let askLimitTimer = null
function paintAskLimit(force) {
  let has = force
  try {
    has ||= !!localStorage.getItem('ft:ai-limit:v1')
  } catch {
    /* no storage: only what ai.js learns on this page */
  }
  if (!has) return
  import('./ai-limit.js')
    .then((m) => {
      clearTimeout(askLimitTimer)
      const lim = m.paintAskButtons(uiLang())
      if (lim) askLimitTimer = setTimeout(() => paintAskLimit(true), Math.min(lim.until - Date.now() + 500, 2 ** 31 - 1))
    })
    .catch(() => {})
}
paintAskLimit(false)
document.addEventListener('ft:ai-limit', () => paintAskLimit(true))
addEventListener('storage', (e) => e.key === 'ft:ai-limit:v1' && paintAskLimit(true))

// ---------------------------------------------------------------- the ask box's outline: two lights travelling along it
// app.css .ai-ring. The lights follow the box's own rounded edge at a steady speed, half a lap apart, one lap every
// --ai-lap, on the path `offset-path: inset(0 round var(--ai-r))` takes (from the end of the top-left corner,
// clockwise). Drawn as transform keyframes, which the compositor runs in every engine: Chromium runs an
// offset-distance animation on the main thread and repaints the header every frame, on every page. Rebuilt when the
// box changes size, keeping the lights where they are; stopped while the box is hidden or reduced motion is on (the
// still line shows, as it does without JavaScript): a running animation on a hidden light still costs Chromium a
// main-thread frame every frame.
function ringFrames(w, h, r, light) {
  const pts = [[r, 0]]
  // the four corners clockwise: centre and the angle each arc starts at (y grows downward); 8 steps per quarter
  for (const [cx, cy, a0] of [
    [w - r, r, -90],
    [w - r, h - r, 0],
    [r, h - r, 90],
    [r, r, 180],
  ]) {
    for (let i = 0; i <= 8; i++) {
      const a = ((a0 + i * 11.25) * Math.PI) / 180
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
    }
  }
  const at = [0]
  for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
  const len = at[at.length - 1] || 1
  const half = light / 2
  return pts.map(([x, y], i) => ({ offset: at[i] / len, transform: `translate(${(x - half).toFixed(2)}px, ${(y - half).toFixed(2)}px)` }))
}
const ringFlows = new WeakMap()
function ringFlow(ring) {
  const old = ringFlows.get(ring)
  ringFlows.delete(ring)
  const start = old?.[0]?.startTime ?? null
  old?.forEach((a) => a.cancel())
  const w = ring.offsetWidth
  const h = ring.offsetHeight
  if (!w || !h || reduceMotion()) return
  try {
    ring.classList.add('is-flowing')
    const cs = getComputedStyle(ring)
    const lapVar = cs.getPropertyValue('--ai-lap').trim()
    const lap = parseFloat(lapVar) * (lapVar.endsWith('ms') ? 1 : 1000) || 7000
    const r = Math.min(parseFloat(cs.getPropertyValue('--ai-r')) || 999, w / 2, h / 2)
    const frames = ringFrames(w, h, r, parseFloat(getComputedStyle(ring, '::before').width) || 68)
    ringFlows.set(
      ring,
      ['::before', '::after'].map((pseudoElement, i) => {
        const a = ring.animate(frames, { pseudoElement, duration: lap, delay: (-i * lap) / 2, iterations: Infinity, easing: 'linear' })
        if (start != null) a.startTime = start
        return a
      }),
    )
  } catch {
    ring.classList.remove('is-flowing')
  }
}
if (typeof KeyframeEffect !== 'undefined' && 'pseudoElement' in KeyframeEffect.prototype) {
  const rings = document.querySelectorAll('.ai-ring')
  const sizes = new WeakMap()
  const flow = (ring) => {
    const size = `${ring.offsetWidth}x${ring.offsetHeight}`
    if (sizes.get(ring) === size) return
    sizes.set(ring, size)
    ringFlow(ring)
  }
  const ro = 'ResizeObserver' in window ? new ResizeObserver((entries) => entries.forEach((en) => flow(en.target))) : null
  for (const ring of rings) ro ? ro.observe(ring) : flow(ring)
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener?.('change', () => rings.forEach(ringFlow))
}

// ---------------------------------------------------------------- cross-document view transitions (app.css @view-transition)
// A transition the browser skips (a quick second navigation, a page restored from the back/forward cache) rejects its
// promises; nothing here waits on them, so they are caught instead of reaching the console as uncaught errors.
const quietTransition = (e) => {
  const vt = e.viewTransition
  if (!vt) return
  for (const p of [vt.ready, vt.finished, vt.updateCallbackDone]) p?.catch?.(() => {})
}
addEventListener('pageswap', quietTransition)
addEventListener('pagereveal', quietTransition)

// ---------------------------------------------------------------- press feedback on touch (app.css .is-pressed)
// A card's picture, a chip, a tile, a tab or a button gives under a finger that rests on it. Not :active: once a
// touchstart listener exists, iOS Safari sets :active as soon as a finger lands, also when that finger goes on to
// scroll the page, so the picture under the finger shrank (and got a layer of its own) as the feed began to move.
// Here the press shows once the finger has rested PRESS_MS (on the tab bar, which never
// scrolls, at once; a quick tap shows it briefly when the finger lifts) and ends when the finger moves, lifts or
// anything scrolls.
const PRESS_SEL = '.card, .short-card, .btn, .chip, .tile, .tabbar__item, .segmented__item, .later-btn--label, .player__play, .ask-fab'
const PRESS_MS = 80
let press = null
function pressEnd() {
  if (!press) return
  clearTimeout(press.timer)
  press.el.classList.remove('is-pressed')
  press = null
}
document.addEventListener(
  'touchstart',
  (e) => {
    pressEnd()
    const el = e.touches.length === 1 && e.target.closest?.(PRESS_SEL)
    if (!el) return
    press = { el, x: e.touches[0].clientX, y: e.touches[0].clientY }
    press.timer = setTimeout(() => el.classList.add('is-pressed'), el.closest('.tabbar') ? 0 : PRESS_MS)
  },
  { passive: true },
)
document.addEventListener('touchmove', (e) => press && Math.hypot(e.touches[0].clientX - press.x, e.touches[0].clientY - press.y) > 8 && pressEnd(), { passive: true })
document.addEventListener(
  'touchend',
  () => {
    if (!press) return
    if (press.el.classList.contains('is-pressed')) return pressEnd()
    // a quick tap: the press had not shown yet
    clearTimeout(press.timer)
    press.el.classList.add('is-pressed')
    press.timer = setTimeout(pressEnd, 110)
  },
  { passive: true },
)
document.addEventListener('touchcancel', pressEnd, { passive: true })
document.addEventListener('scroll', pressEnd, { capture: true, passive: true })
addEventListener('pageshow', pressEnd)

// ---------------------------------------------------------------- the AI's entrances (src/ai/entry.ts)
// The switches AI_COMPANION and AI_FLOAT under "preview": the watch page's companion and the round Ask button show only
// in a browser that opened a page with ?ai_preview=1 (a cookie for 30 days, which the server never reads; ?ai_preview=0
// clears it). Pages are edge-cached and the same for everyone, so the switch is applied here: under "preview" the
// markup has both the companion (hidden) and the old "Ask about this video" box (data-ai-fallback), and this keeps one.
// At the end of the module: it runs once everything above is defined.
const PREVIEW = 'ai_preview'
{
  const u = new URL(location.href)
  const v = u.searchParams.get(PREVIEW)
  if (v === '1' || v === '0') {
    const secure = location.protocol === 'https:' ? '; Secure' : ''
    document.cookie = v === '1' ? `${PREVIEW}=1; path=/; max-age=2592000; SameSite=Lax${secure}` : `${PREVIEW}=; path=/; max-age=0; SameSite=Lax${secure}`
    u.searchParams.delete(PREVIEW)
    history.replaceState(history.state, '', u.pathname + u.search + u.hash)
  }
}
const previewOn = document.cookie.split(/;\s*/).includes(`${PREVIEW}=1`)
const gateOpen = (el) => el.dataset.aiGate === 'on' || (el.dataset.aiGate === 'preview' && previewOn)
// The ring's look for a browser in the preview: ?ring=a|b|c, kept for the tab (session storage), taken out of the address
// like ?ai_preview. Everyone else gets the default look (ask-ring.js DEFAULT_LOOK).
const ringLook = (() => {
  const u = new URL(location.href)
  const v = u.searchParams.get('ring')
  let kept = null
  try {
    kept = sessionStorage.getItem(LOOK_KEY)
    if (previewOn && v && pickLook(v, null, true) === v) sessionStorage.setItem(LOOK_KEY, v)
  } catch {
    /* storage blocked: the look holds for this page */
  }
  if (v && /^[abc]$/.test(v)) {
    u.searchParams.delete('ring')
    history.replaceState(history.state, '', u.pathname + u.search + u.hash)
  }
  return pickLook(v, kept, previewOn)
})()
for (const el of document.querySelectorAll('[data-companion][data-ai-gate="preview"]')) el.hidden = !previewOn
// the companion is on for this browser: the old box goes (ai.js then sets up the companion instead)
if (document.querySelector('[data-companion]:not([hidden])')) document.querySelectorAll('[data-ai-fallback]').forEach((el) => el.remove())

/** Entrances are counted on watch pages only where the video is known not to be made for kids (watch-data.track). */
const entryCounts = () => {
  if (document.body.dataset.page !== 'watch') return true
  try {
    return JSON.parse(document.getElementById('watch-data')?.textContent || '{}').track === true
  } catch {
    return false
  }
}

// The page's own questions in its flow (AI_PAGE_ASK / AI_HOME_ASK; views/components.tsx PageAskRow, page-ask.js): under
// "preview" only for this browser. Where the row shows, a name page's old "Ask about" menu goes (data-page-ask-fallback);
// page-ask.js answers a tap in place (without it the questions are links to /ask).
for (const el of document.querySelectorAll('[data-page-ask][data-ai-gate="preview"]')) el.hidden = !previewOn
const pageAskRow = document.querySelector('[data-page-ask]:not([hidden])')
let pageAsk = null
if (pageAskRow) {
  document.querySelectorAll('[data-page-ask-fallback]').forEach((el) => el.remove())
  import('./page-ask.js').then(
    (m) => (pageAsk = m.initPageAsk(pageAskRow, { counts: entryCounts() })),
    () => {},
  )
}

// The round Ask button (app.css .ask-fab; layout.tsx AskFloat). It steps aside while a text field has focus (the phone's
// keyboard is up, and the field is where the question goes), while its own sheet is open on a touch screen, and on a
// watch page while the player, the subtitle strip or the companion's open answer is under it. The sheet's code
// (/ask-sheet.js, with /ai.js) loads on the first tap, or a moment before it when a pointer or a finger reaches the
// button. The ring around it (AI_FLOAT_RING, ask-ring.js) is started here when its switch is on for this browser.
const fab = document.querySelector('[data-ask-fab]')
if (fab && gateOpen(fab)) {
  document.body.classList.add('has-fab')
  fab.hidden = false
  let ctx = {}
  try {
    ctx = JSON.parse(document.getElementById('ask-ctx')?.textContent || '{}')
  } catch {
    /* the page's questions are missing: the sheet still has the field */
  }
  const kind = ctx.kind || 'page'
  let ring = null
  const away = new Set()
  const paintFab = () => {
    const off = away.size > 0
    fab.classList.toggle('is-away', off)
    fab.inert = off
    ring?.away(off)
  }
  const step = (why, on) => {
    if (on === away.has(why)) return
    if (on) away.add(why)
    else away.delete(why)
    paintFab()
  }
  document.addEventListener('focusin', (e) => step('typing', !!isTyping(e.target)))
  document.addEventListener('focusout', () => setTimeout(() => step('typing', !!isTyping(document.activeElement)), 0))
  // a sheet from the bottom covers the corner; the small panel of a pointer stands above the button, which stays as its anchor
  document.addEventListener('ft:ask-sheet', (e) => step('sheet', !!e.detail?.open && matchMedia('(pointer: coarse)').matches))
  // on a watch page the button never covers the player or its subtitle strip (an unfolded phone on its side: they fill
  // the first screen, and the strip's language picker sits in the button's corner), nor the companion's answer while it
  // is under it (12-01: before, it stepped aside while the answer was open anywhere; now it stays where the answer is
  // elsewhere, so its ring can show the answer being written); it comes back once they scroll on
  if (document.body.dataset.page === 'watch') {
    let raf = 0
    const over = () => {
      raf = 0
      const f = fab.getBoundingClientRect()
      const parts = document.querySelectorAll('.player, .sub-strip, .companion__panel:not([hidden])')
      step('stage', [...parts].some((p) => {
        const r = p.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && r.bottom > f.top - 8 && r.top < f.bottom + 8 && r.right > f.left - 8 && r.left < f.right + 8
      }))
    }
    const queue = () => raf || (raf = requestAnimationFrame(over))
    addEventListener('scroll', queue, { passive: true })
    addEventListener('resize', queue, { passive: true })
    // the answer opens or closes, and grows while it is written
    document.addEventListener('ft:companion', queue)
    document.addEventListener('ft:ai-answer', queue)
    over()
  }
  // a card's buttons under the button where the scroll stops (app.css .is-over-action: the glass turns nearly opaque, so
  // the card's watch-later clock does not show through as part of it): a few hit tests once the page is still
  if (matchMedia('(pointer: coarse)').matches) {
    let overTimer = 0
    const overAction = () => {
      const r = fab.getBoundingClientRect()
      if (!r.width || fab.classList.contains('is-away')) return
      const cx = r.left + r.width / 2
      const cy = r.top + r.height / 2
      const k = r.width * 0.34
      const under = [[0, 0], [k, 0], [-k, 0], [0, k], [0, -k]].some(([dx, dy]) =>
        document.elementsFromPoint(cx + dx, cy + dy).some((el) => !fab.contains(el) && el.closest?.('.later-btn, .card button, .short-card button')),
      )
      fab.classList.toggle('is-over-action', under)
    }
    addEventListener('scroll', () => (clearTimeout(overTimer), (overTimer = setTimeout(overAction, 140))), { passive: true })
    addEventListener('resize', () => (clearTimeout(overTimer), (overTimer = setTimeout(overAction, 140))), { passive: true })
    if (document.readyState === 'complete') overAction()
    else addEventListener('load', overAction, { once: true })
  }
  let sheet = null
  const loadSheet = () => (sheet ||= import('./ask-sheet.js').catch((err) => ((sheet = null), Promise.reject(err))))
  for (const ev of ['pointerenter', 'touchstart', 'focus']) fab.addEventListener(ev, () => loadSheet().catch(() => {}), { once: true, passive: true })
  /** The companion answers on a watch page where it is shown: the button (and the ring's label) call it there. */
  const companionShown = () => kind === 'watch' && !!document.querySelector('[data-companion]:not([hidden])')
  const openSheet = async (o = {}) => {
    try {
      ;(await loadSheet()).openAsk(fab, ctx, { counts: entryCounts(), ...o })
    } catch {
      location.href = o.ask ? `/ask?q=${encodeURIComponent(o.ask)}` : '/ask' // the sheet could not load (offline, an old cached page)
    }
  }
  fab.addEventListener('click', () => {
    if (entryCounts()) beaconTrack({ t: 'a', k: `fo:${kind}` })
    // an answer to one of the page's own questions, finished out of view (the ring's dot): the button brings it back
    if (fab.dataset.unread === 'page' && pageAsk?.reveal()) return
    // a watch page with its companion on screen: the button calls the companion instead of a sheet
    if (companionShown()) return document.dispatchEvent(new CustomEvent('ft:companion-call'))
    openSheet()
  })
  // the ring: "1" for everyone, "preview" for a browser in the preview (ask-ring.js: what it does, what it keeps)
  const rg = fab.dataset.ringGate
  if (rg === 'on' || (rg === 'preview' && previewOn)) {
    ring = initRing(fab, document.querySelector('[data-ask-peek]'), {
      ctx,
      look: ringLook,
      reduceMotion,
      isTyping,
      // the browser's note that it is signed in (account.js HINT_KEY; read here, the module is loaded on its own)
      signedIn: (() => {
        try {
          return typeof JSON.parse(localStorage.getItem('ft:acct:v1') || 'null')?.uid === 'string'
        } catch {
          return false
        }
      })(),
      track: (k) => entryCounts() && beaconTrack({ t: 'a', k: `${k}:${kind}` }),
      // the label's question, asked: in the companion where it answers on this page, else in the sheet
      ask: (q) => (companionShown() ? document.dispatchEvent(new CustomEvent('ft:companion-call', { detail: { q } })) : openSheet({ ask: q })),
    })
    paintFab()
  }
}
