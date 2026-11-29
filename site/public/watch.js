// Watch page: YouTube IFrame Player API + subtitle strip (below the player, never over it) + transcript.
import { state } from './state.js'
import { t } from './i18n.js'
import { enabled as statsEnabled, onFlush } from './beacon.js'

const data = JSON.parse(document.getElementById('watch-data')?.textContent || '{}')
const $ = (id) => document.getElementById(id)
const strip = $('sub-strip')
const origEl = $('sub-orig')
const trEl = $('sub-tr')
const list = $('transcript-list')
const follow = $('follow-toggle')

document.body.dataset.videoId = data.id
// History: at once, unless the stream has not started (nothing to watch yet): then when it first plays
const recordView = () => state.recordView(data.id, { channel: data.channel_id, entities: data.entities })
let viewRecorded = !data.upcoming
if (viewRecorded) recordView()

let player = null
let ready = false
let timer = null
let lines = [] // [{s, d, t}] original
let trLines = null // translation lines (timed), or null
let trMode = 'pending' // 'orig' (UI language = subtitle language) | 'tr' | 'off' (original only) | 'pending'
let trLang = data.lang
let trFromEvent = false // ai.js sent a translation: it wins over the one loadSubs() found
let current = -1
let lastTick = 0
let pendingSec = 0

// ---------------------------------------------------------------- subtitles
const base = (l) => (l || '').split('-')[0]

async function getJSON(url) {
  const r = await fetch(url)
  if (!r.ok || r.status === 204) return null
  return r.json()
}

async function loadSubs() {
  if (!data.orig) return
  const doc = await getJSON(`/api/subs/${data.id}/${encodeURIComponent(data.orig)}`).catch(() => null)
  lines = Array.isArray(doc?.lines) ? doc.lines.filter((l) => l && typeof l.s === 'number') : []
  if (!lines.length) {
    // listed subtitles that could not be loaded: no strip and no transcript, as for a video without subtitles
    strip.dataset.state = 'none'
    strip.hidden = true
    $('transcript').hidden = true
    return
  }
  if (trFromEvent) {
    // keep what ai.js chose
  } else if (base(data.lang) === base(data.orig)) {
    trMode = 'orig'
  } else {
    let tr = await getJSON(`/api/tr/${data.id}/${data.lang}`).catch(() => null)
    if (!tr) {
      const same = (data.sub_langs || []).find((l) => base(l) === base(data.lang))
      if (same) tr = await getJSON(`/api/subs/${data.id}/${encodeURIComponent(same)}`).catch(() => null)
    }
    if (Array.isArray(tr?.lines) && tr.lines.length) {
      trLines = tr.lines
      trMode = 'tr'
    }
  }
  strip.dataset.state = 'ready'
  renderTranscript()
}

/** Index of the last line that started at or before ms (-1 before the first line). */
function findIdx(arr, ms) {
  let lo = 0
  let hi = arr.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid].s <= ms) {
      ans = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return ans
}

const trFor = (line) => {
  if (trMode === 'orig' || trMode === 'off') return '' // original only: no second row
  if (trMode === 'tr') {
    const j = findIdx(trLines, line.s + 1)
    return j >= 0 ? trLines[j].t : ''
  }
  return null
}

const fmt = (ms) => {
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${h ? h + ':' + String(m).padStart(2, '0') : m}:${String(s % 60).padStart(2, '0')}`
}

function renderTranscript() {
  const frag = document.createDocumentFragment()
  lines.forEach((line, i) => {
    const li = document.createElement('li')
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'transcript__line'
    btn.dataset.i = String(i)
    const ts = document.createElement('span')
    ts.className = 'transcript__time'
    ts.textContent = fmt(line.s)
    const text = document.createElement('span')
    text.className = 'transcript__text'
    const o = document.createElement('span')
    o.className = 'transcript__orig'
    o.lang = data.orig
    o.textContent = line.t
    text.append(o)
    const tr = trMode === 'tr' ? trFor(line) : null
    if (tr) {
      const s = document.createElement('span')
      s.className = 'transcript__tr'
      s.lang = trLang
      s.textContent = tr
      text.append(s)
    }
    btn.append(ts, text)
    li.append(btn)
    frag.append(li)
  })
  list.replaceChildren(frag)
}

function setCurrent(i) {
  if (i === current) return
  const prev = list.querySelector('.is-current')
  prev?.classList.remove('is-current')
  current = i
  if (i < 0) return
  const line = lines[i]
  strip.dataset.state = 'live'
  origEl.textContent = line.t
  const tr = trFor(line)
  trEl.lang = trLang
  trEl.textContent = tr ?? t('video.tr_pending')
  trEl.classList.toggle('is-placeholder', tr == null)
  const btn = list.querySelector(`[data-i="${i}"]`)
  if (!btn) return
  btn.classList.add('is-current')
  if (follow?.checked) {
    const top = btn.offsetTop - list.offsetTop - list.clientHeight / 3
    list.scrollTo({ top, behavior: 'smooth' })
  }
}

// ai.js: a translation arrived (or the viewer picked "original only"): swap the second row everywhere.
// detail = {video_id, lang, lines: [{s, d, t}] | null, source, partial}
document.addEventListener('ft:translation', (e) => {
  const d = e.detail || {}
  if (d.video_id && d.video_id !== data.id) return
  trFromEvent = true
  if (Array.isArray(d.lines) && d.lines.length) {
    trLines = d.lines.filter((l) => l && typeof l.s === 'number').sort((a, b) => a.s - b.s)
    trMode = 'tr'
    trLang = d.lang || data.lang
  } else {
    trLines = null
    trMode = 'off'
  }
  if (!lines.length) return // subtitles not loaded yet: loadSubs() renders with this mode
  renderTranscript()
  const i = current
  current = -2
  if (i >= 0) setCurrent(i)
  else if (!(trMode === 'tr')) trEl.textContent = ''
})

list?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-i]')
  if (!btn) return
  const i = Number(btn.dataset.i)
  setCurrent(i)
  playAt(lines[i].s)
})
// manual scrolling of the transcript turns "follow" off; ticking it again jumps back
for (const ev of ['wheel', 'touchmove']) list?.addEventListener(ev, () => follow && (follow.checked = false), { passive: true })
follow?.addEventListener('change', () => {
  if (follow.checked && current >= 0) {
    const i = current
    current = -2
    setCurrent(i)
  }
})

// ---------------------------------------------------------------- anonymous viewing statistics (beacon.js)
// Only when the server says YouTube marks this video "not made for kids" (data.track; Developer Policies III.E.4)
// and the browser does not send GPC / Do Not Track. Measured by this page: seconds while the player reports
// PLAYING (our clock), whether it reported ENDED, and 30-second segments of playback position that were played,
// played again after a backward seek, or jumped over by a forward seek. Each segment counts once per page view.
const SEG = 30
const bh = {
  on: statsEnabled && data.track === true && !data.live,
  sec: 0, // seconds not sent yet
  played: false,
  sentPlay: false,
  ended: false,
  sentEnd: false,
  watched: new Set(),
  rewatched: new Set(),
  skipped: new Set(),
  out: { w: new Set(), r: new Set(), s: new Set() }, // not sent yet
  pos: null, // last position (s)
  at: 0, // performance.now() of that position
  cur: -1, // segment of the last sample
}
function bhSample(now) {
  if (!bh.on || !ready) return
  const pos = player.getCurrentTime()
  if (typeof pos !== 'number' || !Number.isFinite(pos)) return
  let back = false
  if (bh.pos != null) {
    const rate = Number(player.getPlaybackRate?.()) || 1
    const expected = ((now - bh.at) / 1000) * rate
    const delta = pos - bh.pos
    if (delta > expected + 2) {
      // forward seek: whole segments between the old and the new position were skipped
      for (let i = Math.floor(bh.pos / SEG) + 1; i < Math.floor(pos / SEG); i++) {
        if (!bh.watched.has(i) && !bh.skipped.has(i)) {
          bh.skipped.add(i)
          bh.out.s.add(i)
        }
      }
    } else if (delta < -1.5) back = true
  }
  // Entering a segment (or jumping back inside one): new -> watched; seen before -> rewatched.
  // Plain playback only ever enters new segments, so "seen before" means the viewer went back to it.
  const b = Math.floor(pos / SEG)
  if (b !== bh.cur || back) {
    if (!bh.watched.has(b)) {
      bh.watched.add(b)
      bh.out.w.add(b)
    } else if (!bh.rewatched.has(b)) {
      bh.rewatched.add(b)
      bh.out.r.add(b)
    }
  }
  bh.cur = b
  bh.pos = pos
  bh.at = now
}
onFlush(() => {
  if (!bh.on) return []
  const s = Math.floor(bh.sec)
  const ev = {
    t: 'w',
    v: data.id,
    play: bh.played && !bh.sentPlay ? 1 : 0,
    s,
    end: bh.ended && !bh.sentEnd ? 1 : 0,
    sw: [...bh.out.w],
    sr: [...bh.out.r],
    ss: [...bh.out.s],
  }
  if (!ev.play && !ev.s && !ev.end && !ev.sw.length && !ev.sr.length && !ev.ss.length) return []
  bh.sec -= s
  bh.sentPlay ||= !!ev.play
  bh.sentEnd ||= !!ev.end
  bh.out = { w: new Set(), r: new Set(), s: new Set() }
  return [ev]
})

// ---------------------------------------------------------------- player
function flushWatch() {
  if (pendingSec >= 1) state.addWatchTime(data.id, pendingSec)
  pendingSec = 0
}
function tick() {
  if (!ready) return
  const now = performance.now()
  const dt = (now - lastTick) / 1000
  pendingSec += dt
  lastTick = now
  if (bh.on) {
    bh.sec += dt
    if (bh.sec >= 1) bh.played = true
    bhSample(now)
  }
  if (pendingSec >= 10) flushWatch()
  if (lines.length) setCurrent(findIdx(lines, player.getCurrentTime() * 1000))
}
function start() {
  if (timer) return
  lastTick = performance.now()
  bh.at = lastTick // a seek while paused still shows up as a jump on the first tick
  timer = setInterval(tick, 250)
}
function stop() {
  clearInterval(timer)
  timer = null
  flushWatch()
}
addEventListener('pagehide', flushWatch)

// The player. Two ways (views/pages.tsx WatchPage; PLAYER_POSTER in wrangler.jsonc):
//   poster (the default since 11-27): the video's own picture and our play button. YouTube's player is made only when
//     the visitor presses it, or uses anything that needs it (a transcript line, a timestamp in an AI answer, Space),
//     inside that same handler: the frame is made at once with autoplay=1 (a frame made in the visitor's own gesture
//     may start playing by itself, also on an iPhone), the IFrame API is fetched after it, and playVideo() follows
//     once the player is ready. Nothing is fetched from YouTube before the press; connections are warmed when a
//     pointer or finger reaches the picture, or its button gets focus. ?t= (or #t=) makes the press start there.
//   at once (PLAYER_POSTER "0": the frame is in the page; or an iPhone or iPad with POSTER_IOS false: the frame is made
//     here right away, without autoplay), as before 11-27.
// POSTER_IOS false = iPhone and iPad get YouTube's player at once again, everyone else keeps the poster: for when a
// real iPhone needs a second press to play. One line; live within 5 minutes of the deploy (scripts are checked again
// after 5 minutes, public/_headers), no ASSET_VERSION bump needed.
const POSTER_IOS = false // 11-28: on a real iPhone the press only loaded the player and a second tap was needed (iOS lets a cross-site player start with sound only from a tap inside it)
const IOS = /iP(?:hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
const box = document.querySelector('.player[data-poster]')
let made = !box // the frame exists (it is in the page when there is no poster)
let want = null // what the visitor asked for while the player was being made: {ms, play}

function initPlayer() {
  player = new YT.Player('yt-player', {
    events: {
      onReady: () => {
        ready = true
        settle()
      },
      onStateChange: (e) => {
        if (e.data === YT.PlayerState.ENDED) bh.ended = true
        if (e.data === YT.PlayerState.PLAYING && !viewRecorded) {
          viewRecorded = true
          recordView()
        }
        if (e.data === YT.PlayerState.PLAYING) start()
        else stop()
      },
    },
  })
}
function loadApi() {
  if (window.YT?.Player) return initPlayer()
  const prev = window.onYouTubeIframeAPIReady
  window.onYouTubeIframeAPIReady = () => {
    prev?.()
    initPlayer()
  }
  const s = document.createElement('script')
  s.src = 'https://www.youtube.com/iframe_api'
  s.async = true
  document.head.append(s)
}
/** The player is ready: the poster's picture goes (YouTube's player has painted over it), and what was asked is done. */
function settle() {
  box?.querySelector('.player__poster')?.remove()
  const w = want
  want = null
  if (!w) return
  if (w.ms != null && Math.abs(player.getCurrentTime() - w.ms / 1000) >= 0.25) player.seekTo(w.ms / 1000, true) // start= is whole seconds
  if (w.play) player.playVideo()
}

/** YouTube's player in the poster's box: the frame of the box's <noscript> (the same frame the page made before the
 *  poster), made synchronously, so the press that calls this is the gesture the frame starts in. ask = {play, ms, focus} */
function makePlayer(ask) {
  if (made) return
  made = true
  const tpl = document.createElement('template')
  tpl.innerHTML = box.querySelector('noscript')?.textContent ?? ''
  const frame = tpl.content.querySelector('iframe')
  if (!frame) return
  frame.id = 'yt-player'
  const u = new URL(frame.src)
  if (ask.play) u.searchParams.set('autoplay', '1')
  const sec = Math.floor((ask.ms ?? 0) / 1000)
  if (sec > 0) u.searchParams.set('start', String(sec))
  frame.src = u.href
  box.querySelector('.player__play')?.remove()
  box.removeAttribute('data-poster')
  box.append(frame) // it loads now; nothing of ours is drawn over it from here on
  if (ask.focus) frame.focus({ preventScroll: true }) // the pressed button is gone: keyboard focus goes to the player
  want = ask.play || ask.ms != null ? { ms: ask.ms, play: ask.play } : null
  loadApi()
}

/** Play from a moment (ms): transcript lines, ai.js citations (window.ftSeek). Before the poster's press this is the
 *  press; while that player is being made it is done once it is ready. */
function playAt(ms) {
  if (ready) {
    player.seekTo(ms / 1000, true)
    player.playVideo()
  } else if (!made) makePlayer({ play: true, ms })
  else if (box) want = { ms, play: true }
}
/** For ai.js citations: jump to a moment and play. */
window.ftSeek = playAt

/** ?t= or #t= in ms (90, 90s, 1m30s, 1h2m3s, 1:30, 1:02:03), 0 without one. */
function startParam() {
  const raw = (new URLSearchParams(location.search).get('t') ?? new URLSearchParams(location.hash.slice(1)).get('t') ?? '').trim().toLowerCase()
  let m
  if ((m = /^(\d+(?:\.\d+)?)s?$/.exec(raw))) return Math.round(Number(m[1]) * 1000)
  if (raw && (m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(raw))) return ((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 1000
  if ((m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/.exec(raw))) return ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000
  return 0
}

let warmed = false
/** The hosts the player loads from, connected ahead (a pointer or finger on the picture, focus on its button). */
function warm() {
  if (warmed) return
  warmed = true
  for (const href of ['https://www.youtube.com', 'https://www.google.com']) {
    const l = document.createElement('link')
    l.rel = 'preconnect'
    l.href = href
    document.head.append(l)
  }
}

if (!box) loadApi()
else {
  // the poster's picture: a file YouTube does not have (its 404 is a 120×90 grey placeholder, or no picture) gives way
  // to the next smaller one (watch-data posters); with none left the black box shows instead of the grey
  const img = box.querySelector('.player__poster')
  const next = [...(data.posters || [])]
  const check = () => {
    if (!img?.complete || !(img.naturalWidth === 0 || (img.naturalWidth === 120 && img.naturalHeight === 90))) return
    const u = next.shift()
    if (u) img.src = u
    else img.style.visibility = 'hidden'
  }
  img?.addEventListener('load', check)
  img?.addEventListener('error', check)
  check()
  if (IOS && !POSTER_IOS) makePlayer({ play: false })
  else {
    const at = startParam()
    box.querySelector('.player__play').hidden = false
    box.addEventListener('click', () => makePlayer({ play: true, ms: at || undefined, focus: true }))
    for (const ev of ['pointerenter', 'touchstart', 'focusin']) box.addEventListener(ev, warm, { once: true, passive: true })
  }
}

// Space = play / pause (unless a control or text field has focus); before the poster's press it is the press
document.addEventListener('keydown', (e) => {
  if (e.key !== ' ' || e.metaKey || e.ctrlKey || e.altKey) return
  if (e.target.closest?.('input, textarea, select, button, a, [contenteditable]')) return
  if (!made) {
    e.preventDefault()
    return makePlayer({ play: true, ms: startParam() || undefined })
  }
  if (!ready) return
  e.preventDefault()
  if (player.getPlayerState() === YT.PlayerState.PLAYING) player.pauseVideo()
  else player.playVideo()
})

loadSubs()
