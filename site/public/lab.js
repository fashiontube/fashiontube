// Guides client (src/lab/router.tsx renders the pages and embeds #lab-data; the API stays /api/lab).
//   /guides       the ask box (Enter sends), the viewer's saved guides
//   /guides/play  renders a result (path list, board grid, syllabus weeks; an explicit ?ids= list plays like a path, with
//               nothing to generate) around one YouTube player (IFrame API, the
//               watch page's parameters). Plays item 1, moves to the next when a video ends, ticks watched items
//               (ended, or 90 % played, or ticked by hand), saves progress. A result that is not cached yet comes from
//               POST /api/lab as a stream: each step shows as it really happens, the videos are playable as soon as
//               they are found, the one-line reasons fill in after. When fewer than 3 videos fit, a short live web note
//               with its sources follows under "From the web" (event "web", result.web).
// Saves and progress live in localStorage only (no accounts yet): ft:lab:v1 = {saved: [{q, shape, n, sec, thumb, at,
// href?}], progress: {key: {w, last}}} (key = the normalized question, or "ids:<id,…>" for a list; href = a list's page);
// every access is wrapped, the page works without it. All text goes in via textContent.
// Guides share the agent's daily AI allowance: over it (429 limit) the page shows the limit card from ai-limit.js (the
// closest videos, "See all results", "Use FashionTube in your own AI"); boards and cached guides never ask for it.
import { limitCard, lt as limitText, noteReply, resetWords as limitWords, usageKind } from './ai-limit.js'

const DATA = (() => {
  try {
    return JSON.parse(document.getElementById('lab-data')?.textContent || '{}')
  } catch {
    return {}
  }
})()
const S = DATA.s || {}
const tr = (k, vars) => {
  let s = S[`lab.${k}`] ?? S[k] ?? k
  if (vars) for (const [a, b] of Object.entries(vars)) s = s.split(`{${a}}`).join(String(b))
  return s
}
const $ = (id) => document.getElementById(id)
const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}
const LANG = DATA.lang || document.documentElement.lang || 'en'
/** "ids:<id,…>" for a list page URL (/guides/play?ids=…), the key its progress is kept under. */
const progressKeyOf = (href) => {
  try {
    return `ids:${new URL(href, location.origin).searchParams.get('ids') || ''}`
  } catch {
    return ''
  }
}
/** The key a saved guide's progress is kept under: a list's ids, a question asked with a shape (?shape=), or the
 *  question alone. */
const savedKey = (s) => {
  if (!s.href) return normQ(s.q)
  if (s.href.includes('ids=')) return progressKeyOf(s.href)
  try {
    const shape = new URL(s.href, location.origin).searchParams.get('shape')
    return shape ? `${normQ(s.q)}:${shape}` : normQ(s.q)
  } catch {
    return normQ(s.q)
  }
}
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches

// ---------------------------------------------------------------- local storage
const KEY = 'ft:lab:v1'
const MAX_KEEP = 60
const normQ = (q) => String(q || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
function loadStore() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || 'null')
    return {
      saved: Array.isArray(v?.saved) ? v.saved.filter((x) => x && typeof x.q === 'string') : [],
      progress: v?.progress && typeof v.progress === 'object' ? v.progress : {},
    }
  } catch {
    return { saved: [], progress: {} }
  }
}
function writeStore(st) {
  try {
    const keys = Object.keys(st.progress)
    if (keys.length > MAX_KEEP) {
      keys.sort((a, b) => (st.progress[a]?.at || 0) - (st.progress[b]?.at || 0))
      for (const k of keys.slice(0, keys.length - MAX_KEEP)) delete st.progress[k]
    }
    st.saved = st.saved.slice(0, MAX_KEEP)
    localStorage.setItem(KEY, JSON.stringify(st))
  } catch {
    /* private mode, quota, blocked storage: the page keeps working for this visit */
  }
}

// ---------------------------------------------------------------- formatting
const fmtDur = (sec) => {
  if (!sec || sec < 0) return ''
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  return `${h ? h + ':' + String(m).padStart(2, '0') : m}:${String(s).padStart(2, '0')}`
}
const fmtTotal = (sec) => {
  const mins = Math.max(1, Math.round((sec || 0) / 60))
  return mins >= 60 ? tr('dur_hm', { h: Math.floor(mins / 60), m: mins % 60 }) : tr('dur_m', { m: mins })
}
const fmtLabel = (fmt) => (fmt && fmt !== 'other' && S[`ct.${fmt}`]) || ''
const SHAPE_ICON = {
  path: '<circle cx="6" cy="6" r="2.2"/><circle cx="18" cy="12" r="2.2"/><circle cx="6" cy="18" r="2.2"/><path d="M8.2 6.6 15.8 11M15.8 13 8.2 17.4"/>',
  board: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 9.5h17M3.5 14.5h17M9.5 9.5v10M15 9.5v10"/>',
  syllabus: '<rect x="4" y="5" width="16" height="15" rx="2.5"/><path d="M4 9.5h16M8.5 3.5v3M15.5 3.5v3M8 13.5l1.6 1.6L12.5 12"/>',
  list: '<path d="M9 6.5h11M9 12h11M9 17.5h11"/><path d="M4 5v3l2.4-1.5ZM4 10.5v3l2.4-1.5ZM4 16v3l2.4-1.5Z"/>',
}
/** A result's kind for its label and icon: an explicit list, or its shape. */
const kindOf = (r) => (r?.kind === 'list' ? 'list' : r?.shape || 'path')
/** The page of a saved guide: a list keeps its own URL; a question opens /guides/play?q=. */
const guideHref = (s) => (typeof s.href === 'string' && s.href.startsWith('/guides/play?') ? s.href : `/guides/play?q=${encodeURIComponent(s.q)}`)
function shapeIcon(shape) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.classList.add('lab-ico')
  // static, trusted markup (no data in it)
  svg.innerHTML = SHAPE_ICON[shape] || SHAPE_ICON.path
  return svg
}
const CHECK = '<path d="m5.5 12.5 4 4 9-9.5"/>'
function checkIcon() {
  const svg = shapeIcon('path')
  svg.innerHTML = CHECK
  svg.setAttribute('stroke-width', '2.4')
  return svg
}

// ---------------------------------------------------------------- Turnstile (only when the page carries a site key)
let tsLoad = null
function loadTurnstile() {
  tsLoad ||= new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    s.async = true
    s.onload = () => resolve(window.turnstile)
    s.onerror = () => reject(new Error('turnstile_load'))
    document.head.append(s)
  })
  return tsLoad
}
// /guides gets one token ready in the background (invisible check) once the visitor starts typing a question, so the
// question starts at once on /guides/play; never on page load (the privacy page: the check runs before an AI request).
// Tokens are single-use and valid 300 s: used within 240 s, then dropped.
const TOK_KEY = 'ft:lab:tok'
function takeWarmToken() {
  try {
    const v = JSON.parse(sessionStorage.getItem(TOK_KEY) || 'null')
    sessionStorage.removeItem(TOK_KEY)
    return v && typeof v.tok === 'string' && Date.now() - v.at < 240000 ? v.tok : null
  } catch {
    return null
  }
}

// ================================================================= /guides (index)
if (DATA.page === 'home') {
  let warm = null
  if (DATA.ts) {
    warm = () =>
      loadTurnstile()
        .then((ts) => {
          const box = $('lab-ts')
          if (!box) return
          const id = ts.render(box, {
            sitekey: DATA.ts,
            appearance: 'interaction-only',
            execution: 'execute',
            callback: (tok) => {
              try {
                sessionStorage.setItem(TOK_KEY, JSON.stringify({ tok, at: Date.now() }))
              } catch {
                /* no storage: /guides/play runs its own check */
              }
              ts.remove(id)
            },
            // a check that wants a click is left to /guides/play, where the page says what it is for
            'before-interactive-callback': () => ts.remove(id),
            'error-callback': () => ts.remove(id),
          })
          ts.execute(id)
        })
        .catch(() => {})
  }
  const form = $('lab-form')
  const input = $('lab-input')
  // the first words typed into the question box start the check (a guide card opens /guides/play, which runs its own)
  if (warm && input) {
    const start = () => {
      if (!input.value.trim()) return
      input.removeEventListener('input', start)
      warm()
    }
    input.addEventListener('input', start)
  }
  const grow = () => {
    input.style.height = 'auto'
    input.style.height = Math.min(input.scrollHeight, 168) + 'px'
  }
  input?.addEventListener('input', grow)
  input?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return
    e.preventDefault()
    if (input.value.trim()) form.requestSubmit ? form.requestSubmit() : form.submit()
  })
  form?.addEventListener('submit', (e) => {
    const q = input.value.replace(/\s+/g, ' ').trim()
    if (!q) return e.preventDefault()
    input.value = q
  })

  const st = loadStore()
  const box = $('lab-saved')
  const list = $('lab-saved-list')
  const draw = () => {
    list.replaceChildren()
    for (const s of st.saved) {
      const li = el('li', 'lab-saved__row')
      const a = el('a', 'lab-saved__link')
      a.href = guideHref(s)
      const media = el('span', 'lab-saved__media')
      if (s.thumb) {
        const img = el('img')
        img.src = s.thumb
        img.alt = ''
        img.loading = 'lazy'
        media.append(img)
      }
      const text = el('span', 'lab-saved__text')
      const kind = el('span', 'lab-saved__kind')
      kind.append(shapeIcon(s.shape), document.createTextNode(tr(`shape.${s.shape}`)))
      const q = el('span', 'lab-saved__q', s.q)
      q.dir = 'auto'
      const p = st.progress[savedKey(s)]
      const w = Array.isArray(p?.w) ? p.w.length : 0
      const meta = el('span', 'lab-saved__meta', [s.n ? tr('videos_n', { n: s.n }) : '', s.n ? (w >= s.n ? tr('all_watched') : tr('watched_n', { w, n: s.n })) : ''].filter(Boolean).join(' · '))
      text.append(kind, q, meta)
      a.append(media, text)
      const rm = el('button', 'lab-saved__rm')
      rm.type = 'button'
      rm.setAttribute('aria-label', `${tr('remove')}: ${s.q}`)
      rm.title = tr('remove')
      rm.textContent = '×'
      rm.addEventListener('click', () => {
        st.saved = st.saved.filter((x) => normQ(x.q) !== normQ(s.q))
        writeStore(st)
        draw()
      })
      li.append(a, rm)
      list.append(li)
    }
    box.hidden = !st.saved.length
  }
  if (box && list) draw()
}

// ================================================================= /guides/play
if (DATA.page === 'play') {
  const root = $('lab-play')
  const body = $('lab-body')
  const genEl = $('lab-gen') // the steps box (+ the Turnstile box)
  const stepsEl = $('lab-steps')
  const msg = $('lab-msg')
  const qKey = DATA.key || (DATA.shape ? `${normQ(DATA.q)}:${DATA.shape}` : normQ(DATA.q))
  /** This guide among the saved ones (same key: list ids, question + asked shape, or question). */
  const isMine = (x) => savedKey(x) === qKey
  const st = loadStore()
  const prog = () => (st.progress[qKey] ||= { w: [], last: null, at: Date.now() })

  let res = null
  let queue = [] // items in play order
  let idx = 0
  const watched = new Set(Array.isArray(st.progress[qKey]?.w) ? st.progress[qKey].w : [])
  const rowsById = new Map() // id -> [elements showing this video]

  // ---------------------------------------------------------------- player (YouTube IFrame API)
  let player = null
  let ready = false
  let pending = null // {i, play}
  let poll = null
  function loadApi(cb) {
    if (window.YT?.Player) return cb()
    const prev = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => {
      prev?.()
      cb()
    }
    if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
      const s = document.createElement('script')
      s.src = 'https://www.youtube.com/iframe_api'
      s.async = true
      document.head.append(s)
    }
  }
  // The iframe goes in at once with the watch page's embed URL and parameters (pages.tsx WatchPage), then the IFrame
  // API attaches to it; later items are loaded into the same player.
  let frame = null
  function mountFrame(i, play) {
    const v = queue[i]
    if (!v) return
    const yt = DATA.yt || {}
    const p = new URLSearchParams({ enablejsapi: '1', origin: yt.origin || location.origin, rel: '0', cc_lang_pref: yt.cc || LANG, hl: yt.hl || LANG, playsinline: '1' })
    if (play) p.set('autoplay', '1')
    frame = document.createElement('iframe')
    frame.id = 'lab-yt'
    frame.className = 'player__frame'
    frame.src = `https://www.youtube.com/embed/${encodeURIComponent(v.id)}?${p}`
    frame.title = v.title
    frame.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; fullscreen; gyroscope; picture-in-picture; web-share'
    frame.referrerPolicy = 'strict-origin-when-cross-origin'
    frame.allowFullscreen = true
    $('lab-yt')?.replaceWith(frame)
    loadApi(attach)
  }
  function attach() {
    if (player || !frame) return
    player = new YT.Player(frame, {
      events: {
        onReady: () => {
          ready = true
          if (pending) {
            const p = pending
            pending = null
            go(p.i, p.play)
          }
        },
        onStateChange: (e) => {
          if (e.data === YT.PlayerState.PLAYING) {
            // the viewer may have picked another video inside YouTube's player: follow it when it is one of ours
            const vid = player.getVideoData?.()?.video_id
            const j = vid ? queue.findIndex((x) => x.id === vid) : -1
            if (j >= 0 && j !== idx) setCurrent(j)
            nowLine(true)
            clearInterval(poll)
            poll = setInterval(checkProgress, 1000)
          } else {
            clearInterval(poll)
            poll = null
          }
          if (e.data === YT.PlayerState.ENDED) {
            markWatched(queue[idx]?.id, true)
            if (idx + 1 < queue.length) go(idx + 1, true)
            else nowLine(false, true)
          }
        },
      },
    })
  }
  function checkProgress() {
    if (!ready || !player?.getDuration) return
    const d = player.getDuration()
    const t = player.getCurrentTime()
    if (d > 0 && t / d >= 0.9) markWatched(queue[idx]?.id, true)
  }
  /** Show item i in the player; play it when asked (a tap, Play all, the previous one ended). */
  function go(i, play) {
    if (!queue[i]) return
    setCurrent(i)
    if (!frame) return mountFrame(i, play)
    if (!ready) {
      pending = { i, play }
      return
    }
    if (play) player.loadVideoById(queue[i].id)
    else player.cueVideoById(queue[i].id)
  }
  function setCurrent(i) {
    idx = i
    for (const nodes of rowsById.values()) for (const n of nodes) n.classList.remove('is-current'), n.removeAttribute('aria-current')
    for (const n of rowsById.get(queue[i]?.id) ?? []) {
      n.classList.add('is-current')
      n.setAttribute('aria-current', 'true')
    }
    const p = prog()
    p.last = queue[i]?.id ?? null
    p.at = Date.now()
    writeStore(st)
    nowLine(false)
  }
  function nowLine(playing, finished) {
    const v = queue[idx]
    const now = $('lab-now')
    if (!now || !v) return
    now.replaceChildren()
    const k = el('span', 'lab-now__k', finished ? tr('all_watched') : `${playing ? tr('now') : idx === 0 && !watched.size ? tr('up_first') : tr('now')} · ${tr('of', { i: idx + 1, n: queue.length })}`)
    const tt = el('span', 'lab-now__t', v.title)
    tt.dir = 'auto'
    now.append(k, tt)
  }

  // ---------------------------------------------------------------- watched + progress
  function markWatched(id, on) {
    if (!id) return
    const had = watched.has(id)
    if (on === had) return
    on ? watched.add(id) : watched.delete(id)
    const p = prog()
    p.w = [...watched].filter((x) => queue.some((v) => v.id === x))
    p.at = Date.now()
    writeStore(st)
    for (const n of rowsById.get(id) ?? []) {
      n.classList.toggle('is-watched', on)
      const tick = n.querySelector('.lab-tick')
      if (tick) {
        tick.setAttribute('aria-pressed', String(on))
        tick.setAttribute('aria-label', on ? tr('unmark') : tr('mark'))
        tick.title = on ? tr('unmark') : tr('mark')
      }
    }
    progressBar()
  }
  function progressBar() {
    const n = queue.length
    const w = queue.filter((v) => watched.has(v.id)).length
    $('lab-progress').hidden = !n
    $('lab-progress-bar').style.transform = `scaleX(${n ? w / n : 0})`
    $('lab-progress-text').textContent = w >= n && n ? tr('all_watched') : tr('watched_n', { w, n })
    const label = root.querySelector('[data-lab-play-label]')
    if (label) label.textContent = w >= n && n ? tr('again') : w > 0 ? tr('continue') : tr('play_all')
  }
  function firstUnwatched() {
    const i = queue.findIndex((v) => !watched.has(v.id))
    return i < 0 ? 0 : i
  }

  // ---------------------------------------------------------------- one video row (path list, syllabus day)
  function itemRow(v, i, o = {}) {
    const li = el('li', 'lab-item')
    li.dataset.id = v.id
    const btn = el('button', 'lab-item__btn')
    btn.type = 'button'
    btn.addEventListener('click', () => go(i, true))
    const media = el('span', 'lab-item__media')
    const img = el('img')
    img.src = v.thumb
    img.alt = ''
    img.loading = i < 4 ? 'eager' : 'lazy'
    img.decoding = 'async'
    media.append(img, el('span', 'lab-item__num', String(o.n ?? i + 1)))
    if (v.dur) media.append(el('span', 'lab-item__dur', fmtDur(v.dur)))
    const text = el('span', 'lab-item__text')
    const title = el('span', 'lab-item__title', v.title)
    title.dir = 'auto'
    const meta = el('span', 'lab-item__meta', [v.channel, fmtLabel(v.fmt)].filter(Boolean).join(' · '))
    const why = el('span', 'lab-item__why')
    why.dataset.why = v.id
    text.append(title, meta, why)
    btn.append(media, text)
    const tick = el('button', 'lab-tick')
    tick.type = 'button'
    tick.append(checkIcon())
    tick.setAttribute('aria-pressed', 'false')
    tick.setAttribute('aria-label', tr('mark'))
    tick.title = tr('mark')
    tick.addEventListener('click', () => markWatched(v.id, !watched.has(v.id)))
    li.append(btn, tick)
    track(v.id, li)
    return li
  }
  function track(id, node) {
    rowsById.set(id, [...(rowsById.get(id) ?? []), node])
  }
  function fillLines(lines) {
    for (const n of body.querySelectorAll('[data-why]')) {
      const s = lines?.[n.dataset.why]
      n.textContent = s || ''
      n.classList.toggle('is-pending', false)
    }
  }
  function pendingLines() {
    for (const n of body.querySelectorAll('[data-why]')) {
      n.textContent = tr('line_wait')
      n.classList.add('is-pending')
    }
  }

  // ---------------------------------------------------------------- shapes
  function renderPath() {
    const ol = el('ol', 'lab-seq')
    queue.forEach((v, i) => ol.append(itemRow(v, i)))
    body.append(ol)
  }

  function renderBoard() {
    const b = res.board
    const items = new Map(queue.map((v, i) => [v.id, { v, i }]))
    const grid = el('div', 'lab-board')
    grid.setAttribute('role', 'table')
    grid.setAttribute('aria-label', res.q)
    const head = el('div', 'lab-board__row lab-board__row--head')
    head.setAttribute('role', 'row')
    for (const k of [b.rowsKind === 'year' ? 'col.year' : 'col.season', ...b.cols.map((c) => `col.${c}`)]) {
      const h = el('span', 'lab-board__colhead', tr(k))
      h.setAttribute('role', 'columnheader')
      head.append(h)
    }
    grid.append(head)
    for (const r of b.rows) {
      const row = el('div', 'lab-board__row')
      row.setAttribute('role', 'row')
      const lab = el('span', 'lab-board__label', r.label)
      lab.setAttribute('role', 'rowheader')
      row.append(lab)
      r.cells.forEach((c, ci) => {
        const cell = el('div', 'lab-cell')
        cell.setAttribute('role', 'cell')
        cell.dataset.col = b.cols[ci]
        const it = c && items.get(c.id)
        if (!it) {
          cell.classList.add('lab-cell--empty')
          cell.append(el('span', 'lab-cell__empty', tr('board.empty')))
        } else {
          const v = it.v
          cell.dataset.id = v.id
          const btn = el('button', 'lab-cell__btn')
          btn.type = 'button'
          btn.setAttribute('aria-label', `${r.label} · ${tr(`col.${b.cols[ci]}`)}: ${v.title}`)
          btn.addEventListener('click', () => go(it.i, true))
          const media = el('span', 'lab-cell__media')
          const img = el('img')
          img.src = v.thumb
          img.alt = ''
          img.loading = 'lazy'
          img.decoding = 'async'
          media.append(img)
          if (v.dur) media.append(el('span', 'lab-item__dur', fmtDur(v.dur)))
          const mark = el('span', 'lab-cell__check')
          mark.append(checkIcon())
          media.append(mark)
          const title = el('span', 'lab-cell__title', v.title)
          title.dir = 'auto'
          btn.append(media, title, el('span', 'lab-cell__meta', v.channel))
          if (c.broad) btn.append(el('span', 'lab-cell__note', tr('board.broad', { name: res.entity?.name ?? '' })))
          cell.append(btn)
          track(v.id, cell)
        }
        row.append(cell)
      })
      grid.append(row)
    }
    const wrap = el('div', 'lab-board-wrap')
    wrap.append(grid)
    body.append(wrap)
    if (b.rowsKind === 'year') body.append(el('p', 'lab-note', tr('board.years_note')))
  }

  function renderSyllabus() {
    const s = res.syllabus
    const pos = new Map(queue.map((v, i) => [v.id, i]))
    const byId = new Map(queue.map((v) => [v.id, v]))
    for (const w of s.weeks) {
      const sec = el('section', 'lab-week')
      sec.append(el('h3', 'lab-week__title', tr('syl.week', { n: w.n })))
      const days = el('ol', 'lab-days')
      for (const d of w.days) {
        const li = el('li', 'lab-day')
        const h = el('div', 'lab-day__head')
        h.append(el('span', 'lab-day__n', tr('syl.day', { n: d.n })), el('span', 'lab-day__min', fmtTotal(d.sec)))
        const ul = el('ol', 'lab-seq lab-seq--day')
        d.ids.forEach((id) => {
          const v = byId.get(id)
          if (v) ul.append(itemRow(v, pos.get(id)))
        })
        li.append(h, ul)
        days.append(li)
      }
      sec.append(days)
      body.append(sec)
    }
    const planned = s.plannedDays
    const got = s.weeks.reduce((a, w) => a + w.days.length, 0)
    if (got < planned) body.append(el('p', 'lab-note', tr('syl.short', { d: got, p: planned })))
  }

  // ---------------------------------------------------------------- the page around a result
  function render(result, { linesPending = false } = {}) {
    res = result
    queue = result.items || []
    rowsById.clear()
    body.replaceChildren()
    msg.hidden = true
    root.dataset.shape = result.shape
    root.dataset.state = 'ready'
    const kicker = $('lab-shape')
    kicker.replaceChildren(shapeIcon(kindOf(result)), document.createTextNode(tr(`shape.${kindOf(result)}`)))
    const total = queue.reduce((a, v) => a + (v.dur || 0), 0)
    let meta = []
    if (result.shape === 'board' && result.board) {
      const b = result.board
      const first = b.rows[0]?.label
      const last = b.rows[b.rows.length - 1]?.label
      meta = [result.entity?.name, b.gender ? tr(`board.${b.gender}`) : '', first && last ? `${first}–${last}` : '', tr('videos_n', { n: queue.length })]
    } else if (result.shape === 'syllabus' && result.syllabus) {
      const days = result.syllabus.weeks.reduce((a, w) => a + w.days.length, 0)
      meta = [tr('syl.days', { d: days }), tr('syl.fit', { m: result.syllabus.minutes }), tr('videos_n', { n: queue.length })]
    } else {
      meta = [tr('videos_n', { n: queue.length }), fmtTotal(total)]
    }
    $('lab-meta').textContent = meta.filter(Boolean).join(' · ')

    if (!queue.length) {
      showMsg(result.kind === 'list' ? tr('list_none') : tr('none'))
      renderWeb(result.web)
      return
    }
    if (result.shape === 'board' && result.board) {
      const f = result.board.filled
      body.append(el('p', 'lab-board__sum', tr('board.sum', { rows: result.board.rows.length, show: f.show, backstage: f.backstage, review: f.review })))
      renderBoard()
    } else if (result.shape === 'syllabus' && result.syllabus) renderSyllabus()
    else renderPath()
    // fewer than 3 relevant videos: say so plainly, show what there is (no padding with loosely related ones)
    if (result.shape === 'path' && queue.length < 3) body.prepend(el('p', 'lab-msg lab-msg--thin', tr('thin', { n: queue.length })))
    renderWeb(result.web)

    if (linesPending) pendingLines()
    else fillLines(result.lines)
    byLine(result.lines_by)
    for (const id of watched) for (const n of rowsById.get(id) ?? []) {
      n.classList.add('is-watched')
      const tick = n.querySelector('.lab-tick')
      if (tick) {
        tick.setAttribute('aria-pressed', 'true')
        tick.setAttribute('aria-label', tr('unmark'))
        tick.title = tr('unmark')
      }
    }
    $('lab-actions').hidden = false
    $('lab-sync').hidden = false
    saveButton()
    progressBar()
    // cue where the viewer left off (or item 1); nothing plays until they ask
    const start = st.progress[qKey]?.last ? Math.max(0, queue.findIndex((v) => v.id === st.progress[qKey].last)) : firstUnwatched()
    const at = watched.has(queue[start]?.id) ? firstUnwatched() : start
    go(at, false)
  }
  /** "From the web": a short live-search note (the server adds it when fewer than 3 videos fit), apart from the videos.
   *  Links: http(s) only, new tab, rel="noopener nofollow". */
  function renderWeb(web) {
    body.querySelector('.lab-web')?.remove()
    if (!web || typeof web.text !== 'string' || !web.text) return
    const sec = el('section', 'lab-web')
    sec.append(el('h2', 'lab-web__title', tr('web.title')))
    const p = el('p', 'lab-web__text', web.text)
    p.dir = 'auto'
    sec.append(p)
    const ul = el('ul', 'lab-web__list')
    for (const s of Array.isArray(web.sources) ? web.sources.slice(0, 6) : []) {
      if (!s || typeof s.url !== 'string' || !/^https?:\/\//i.test(s.url)) continue
      const a = el('a', 'lab-web__link')
      a.href = s.url
      a.target = '_blank'
      a.rel = 'noopener nofollow'
      const t = el('span', 'lab-web__t', s.title || s.url)
      t.dir = 'auto'
      a.append(el('span', 'lab-web__site', s.site || ''), t)
      const li = el('li')
      li.append(a)
      ul.append(li)
    }
    if (ul.childElementCount) sec.append(ul)
    sec.append(el('p', 'lab-note', tr('web.note')))
    body.append(sec)
  }
  function byLine(by) {
    const n = $('lab-by')
    const text = by === 'mock' ? tr('by_mock') : by === 'labels' ? tr('by_labels') : ''
    n.textContent = text
    n.hidden = !text
  }
  function showMsg(text, retry) {
    msg.replaceChildren(el('span', null, text))
    if (retry) {
      const b = el('button', 'btn btn--small', tr('retry'))
      b.type = 'button'
      b.addEventListener('click', () => {
        msg.hidden = true
        start()
      })
      msg.append(b)
    }
    msg.hidden = false
  }

  // ---------------------------------------------------------------- actions
  function saveButton() {
    const btn = root.querySelector('[data-lab-save]')
    const on = st.saved.some(isMine)
    btn.setAttribute('aria-pressed', String(on))
    btn.classList.toggle('is-on', on)
    btn.querySelector('[data-lab-save-label]').textContent = on ? tr('saved_btn') : tr('save')
  }
  root.querySelector('[data-lab-save]')?.addEventListener('click', () => {
    if (!res) return
    const on = st.saved.some(isMine)
    if (on) st.saved = st.saved.filter((x) => !isMine(x))
    else
      st.saved.unshift({
        q: res.q,
        shape: kindOf(res),
        n: queue.length,
        sec: queue.reduce((a, v) => a + (v.dur || 0), 0),
        thumb: queue[0]?.thumb ?? null,
        at: Date.now(),
        ...(DATA.key || DATA.shape ? { href: DATA.href } : {}),
      })
    writeStore(st)
    saveButton()
  })
  root.querySelector('[data-lab-play]')?.addEventListener('click', () => {
    if (!queue.length) return
    const all = queue.every((v) => watched.has(v.id))
    const i = all ? 0 : firstUnwatched()
    go(i, true)
    if (matchMedia('(max-width: 767.98px)').matches) scrollTo({ top: 0, behavior: reduceMotion() ? 'auto' : 'smooth' })
    else for (const n of rowsById.get(queue[i]?.id) ?? []) n.scrollIntoView({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' })
  })
  let toastTimer = null
  function toast(text) {
    const t = $('lab-toast')
    t.textContent = text
    t.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => (t.hidden = true), 2600)
  }
  root.querySelector('[data-lab-share]')?.addEventListener('click', async () => {
    const u = new URL(location.href)
    u.searchParams.delete('lang')
    const url = u.toString()
    try {
      await navigator.clipboard.writeText(url)
      toast(tr('copied'))
    } catch {
      toast(tr('copy_failed', { url }))
    }
  })

  // ---------------------------------------------------------------- generation (POST /api/lab, event stream) + Turnstile
  // When the answer will need a model call the page carries the Turnstile site key (DATA.ts): the check starts as the
  // page loads and the first POST carries its token. Without a key the POST goes at once; a 403 turnstile_* answer
  // (key unknown to the page) still works: the key comes back with it and the request is sent again with a token.
  let siteKey = DATA.ts || null
  let tsWidget = null
  let tsWaiter = null
  const tsBox = $('lab-ts')
  // a token /guides made in the background (sessionStorage), else the check starts now, while the page is loading
  let warmToken = siteKey ? takeWarmToken() : null
  const firstToken = siteKey && !warmToken ? turnstileToken().catch((err) => err) : null
  /** A fresh token (they are single-use). Says on screen what is happening: slow after 8 s, a box to tick if needed. */
  async function turnstileToken() {
    note('read', tr('gen.check'))
    const slow = setTimeout(() => note('read', tr('gen.check_slow')), 8000)
    try {
      const ts = await loadTurnstile()
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('turnstile_timeout')), 90000)
        tsWaiter = (tok, err) => {
          clearTimeout(timer)
          tsWaiter = null
          err ? reject(err) : resolve(tok)
        }
        if (tsWidget == null) {
          tsWidget = ts.render(tsBox, {
            sitekey: siteKey,
            appearance: 'interaction-only',
            execution: 'execute',
            callback: (tok) => tsWaiter?.(tok),
            'error-callback': () => tsWaiter?.(null, new Error('turnstile_error')),
            'expired-callback': () => tsWaiter?.(null, new Error('turnstile_expired')),
            'before-interactive-callback': () => {
              tsBox.classList.add('is-open')
              note('read', tr('gen.check_tap'))
            },
            'after-interactive-callback': () => tsBox.classList.remove('is-open'),
          })
        } else ts.reset(tsWidget)
        ts.execute(tsWidget)
      })
    } finally {
      clearTimeout(slow)
      note('read', '')
    }
  }
  async function post() {
    const send = async (first) => {
      const headers = { 'content-type': 'application/json' }
      if (siteKey) {
        let tok = first && warmToken ? warmToken : first && firstToken ? await firstToken : await turnstileToken()
        warmToken = null
        if (tok instanceof Error) throw tok
        headers['cf-turnstile-response'] = tok
      }
      return fetch('/api/lab', { method: 'POST', headers, body: JSON.stringify({ q: DATA.q, lang: LANG, ...(DATA.shape ? { shape: DATA.shape } : {}) }) })
    }
    let r = await send(true)
    if (r.status === 403) {
      const d = await r.clone().json().catch(() => ({}))
      if (/^turnstile_/.test(d.error || '') && d.site_key) {
        siteKey = d.site_key
        r = await send(false) // first time the page learns the key, or a token the server refused: one fresh try
      }
    }
    return r
  }
  function resetWords(iso) {
    const at = new Date(iso)
    if (Number.isNaN(at.getTime())) return { time: '', rel: '' }
    const time = at.toLocaleTimeString(LANG, { hour: 'numeric', minute: '2-digit' })
    const mins = Math.max(1, Math.round((at.getTime() - Date.now()) / 60000))
    let rel = ''
    try {
      const rtf = new Intl.RelativeTimeFormat(LANG, { numeric: 'auto' })
      rel = mins < 60 ? rtf.format(mins, 'minute') : rtf.format(Math.round(mins / 60), 'hour')
    } catch {
      rel = `${Math.round(mins / 60)} h`
    }
    return { time, rel }
  }
  const STEPS = ['read', 'find', 'write']
  function step(name) {
    const at = STEPS.indexOf(name)
    for (const li of stepsEl.querySelectorAll('[data-step]')) {
      const i = STEPS.indexOf(li.dataset.step)
      li.dataset.state = i < at ? 'done' : i === at ? 'active' : 'todo'
      if (i !== at) note(li.dataset.step, '')
    }
  }
  /** A short line under a step ("Checking your browser…", "12 videos found"). */
  function note(name, text) {
    const n = stepsEl.querySelector(`[data-step="${name}"] [data-note]`)
    if (n) n.textContent = text ? ` · ${text}` : ''
  }
  function stepsDone(skipWrite) {
    for (const li of stepsEl.querySelectorAll('[data-step]')) li.dataset.state = skipWrite && li.dataset.step === 'write' ? 'skip' : 'done'
    setTimeout(() => (genEl.hidden = true), reduceMotion() ? 0 : 900)
  }
  function onEvent(ev) {
    if (ev.t === 'step') {
      step(ev.step)
      if (ev.note === 'topic') note('read', tr('gen.topic'))
    } else if (ev.t === 'shape') {
      root.dataset.shape = ev.shape
      $('lab-shape').replaceChildren(shapeIcon(ev.shape), document.createTextNode(tr(`shape.${ev.shape}`)))
    } else if (ev.t === 'plan') {
      render(ev.result, { linesPending: ev.result.shape !== 'board' })
      if (ev.result.shape !== 'board') {
        step('write') // the reasons are next: the server says so too, this only saves a round of waiting for it
        note('find', '')
      }
    } else if (ev.t === 'web') {
      if (res) {
        res.web = ev.web
        renderWeb(ev.web)
      }
    } else if (ev.t === 'lines') {
      if (res) {
        res.lines = ev.lines
        res.lines_by = ev.by
      }
      fillLines(ev.lines)
      byLine(ev.by)
    } else if (ev.t === 'done') {
      if (!res || res.items?.length !== ev.result?.items?.length) render(ev.result)
      else {
        res = ev.result
        fillLines(res.lines)
        byLine(res.lines_by)
        renderWeb(res.web)
      }
      stepsDone(ev.result?.shape === 'board' || ev.cached)
      noteReply(200, ev, 'agent') // 0 left: /ask and the search page show the limit card at once
      const left = usageKind(ev.usage)
      const time = left ? limitWords(ev.usage.resets_at, LANG).time : ''
      if (left === 'last') toast(limitText(LANG, 'last', { time }))
      // "almost used up", never how many are left
      else if (left) toast(limitText(LANG, 'nearly', { time }))
    } else if (ev.t === 'error') {
      genEl.hidden = true
      if (res && queue.length) {
        fillLines(res.lines || {})
        byLine('labels')
      } else showMsg(tr('error'), true)
    }
  }
  /** One line of the stream: a JSON event ("data:" prefix tolerated); ":" lines are padding. */
  function parseEvent(line) {
    const data = line.startsWith('data:') ? line.slice(5).trim() : line.trim()
    if (!data.startsWith('{')) return null
    try {
      return JSON.parse(data)
    } catch {
      return null
    }
  }
  // ?labdebug=1: log when each event arrives next to the server's own clock (ms), to see whether the stream is
  // delivered as it is written (arrival tracks ms) or held back somewhere (everything arrives at once)
  const DEBUG = new URLSearchParams(location.search).has('labdebug')
  const tPage = performance.now()
  async function start() {
    genEl.hidden = false
    step('read')
    let r
    try {
      r = await post()
    } catch (err) {
      genEl.hidden = true
      // the browser check that did not finish (its own errors, turnstile_*) or no answer at all: offline (audit
      // 2026-12-04: offline said "The browser check did not finish")
      const offline = navigator.onLine === false || !/^turnstile_/.test(String(err?.message || ''))
      return showMsg(tr(offline ? 'account.err.network' : 'turnstile_failed'), true)
    }
    if (!r.ok || !r.body) {
      genEl.hidden = true
      const d = await r.json().catch(() => ({}))
      if (r.status === 429 && d.error === 'limit') {
        const lim = noteReply(429, d, 'agent')
        if (lim && DATA.q) {
          msg.hidden = true
          body.replaceChildren() // the placeholder rows: nothing is on its way
          msg.after(limitCard({ ...lim, lang: LANG, q: DATA.q, search: true }))
          return
        }
        const w = resetWords(d.resets_at)
        return showMsg(d.scope === 'ip' ? tr('limit_ip', w) : tr('limit_global', w))
      }
      if (r.status === 403) return showMsg(tr('turnstile'), true)
      return showMsg(tr('error'), true)
    }
    const reader = r.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let done = false
    try {
      while (true) {
        const { value, done: end } = await reader.read()
        if (value) buf += dec.decode(value, { stream: true })
        let cut
        while ((cut = buf.indexOf('\n')) >= 0) {
          const ev = parseEvent(buf.slice(0, cut))
          buf = buf.slice(cut + 1)
          if (!ev) continue
          if (DEBUG) console.log('[lab]', `${Math.round(performance.now() - tPage)} ms after page start`, ev.t, ev.step || ev.shape || '', `server ms ${ev.ms}`)
          if (ev.t === 'done' || ev.t === 'error') done = true
          onEvent(ev)
        }
        if (end) break
      }
    } catch {
      /* connection dropped: handled below */
    }
    if (!done) onEvent({ t: 'error', error: 'stream' })
  }

  if (DATA.result) {
    genEl.hidden = true
    render(DATA.result)
  } else start()

  // Space = play / pause when nothing else has focus (as on the watch page)
  document.addEventListener('keydown', (e) => {
    if (e.key !== ' ' || e.metaKey || e.ctrlKey || e.altKey || !ready) return
    if (e.target.closest?.('input, textarea, select, button, a, [contenteditable]')) return
    e.preventDefault()
    if (player.getPlayerState() === YT.PlayerState.PLAYING) player.pauseVideo()
    else player.playVideo()
  })
}
