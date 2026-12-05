// Shorts player (/shorts, /shorts/:id): a vertical scroll-snap feed, one Short per screen. Only the Short on screen has
// a live YouTube player (IFrame API); the others show their poster, which the browser loads lazily near the viewport.
// Swipe / wheel / ↑ ↓ (j k) / the side buttons move one Short; Space plays or pauses; m toggles sound.
// Nothing is drawn over the live player (YouTube API terms): text and buttons sit beside it (wide) or under it (phone).
// More Shorts come from /api/shorts (ready-made items) as the viewer nears the end.
import { state } from './state.js'
import { t, uiLang } from './i18n.js'
import { enabled as statsEnabled, flush as flushStats, onFlush } from './beacon.js'

const feed = document.getElementById('shorts-feed')
if (feed) init(feed)

function init(feed) {
  const PAGE = 8 // = SHORTS_PAGE in src/index.tsx
  const SOUND_KEY = 'ft:shorts:sound'
  const SEG = 30
  const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches
  const items = () => [...feed.querySelectorAll('.short')]
  const seen = new Set(items().map((el) => el.dataset.shortId))
  const end = document.getElementById('shorts-end')

  let soundOn = false
  try {
    soundOn = sessionStorage.getItem(SOUND_KEY) === '1'
  } catch {
    /* storage blocked: start muted */
  }
  let active = null // the .short that has the player
  let player = null
  let ready = false
  let apiReady = !!window.YT?.Player
  let loading = false
  let finished = false
  let emptyPages = 0 // pages in a row that brought no Short this feed had not shown
  let timer = null
  let lastTick = 0
  let localSec = 0 // watch time for the local history (state.js)
  let recorded = false

  // ---------------------------------------------------------------- anonymous viewing statistics (beacon.js)
  // Same events as the watch page (watch.js): only for Shorts YouTube marks "not made for kids" (data-track="1",
  // Developer Policies III.E.4) and only when the browser does not send GPC / Do Not Track. One session per time a
  // Short is on screen; a loop back to the start counts its segments as replayed.
  let ses = null
  const closed = []
  const newSession = (el) => ({
    id: el.dataset.shortId,
    on: statsEnabled && el.dataset.track === '1',
    sec: 0,
    played: false,
    sentPlay: false,
    ended: false,
    sentEnd: false,
    watched: new Set(),
    rewatched: new Set(),
    skipped: new Set(),
    out: { w: new Set(), r: new Set(), s: new Set() },
    pos: null,
    at: 0,
    cur: -1,
  })
  function sample(s, now) {
    if (!s?.on || !ready) return
    const pos = player.getCurrentTime()
    if (typeof pos !== 'number' || !Number.isFinite(pos)) return
    let back = false
    if (s.pos != null) {
      const rate = Number(player.getPlaybackRate?.()) || 1
      const expected = ((now - s.at) / 1000) * rate
      const delta = pos - s.pos
      if (delta > expected + 2) {
        for (let i = Math.floor(s.pos / SEG) + 1; i < Math.floor(pos / SEG); i++) {
          if (!s.watched.has(i) && !s.skipped.has(i)) {
            s.skipped.add(i)
            s.out.s.add(i)
          }
        }
      } else if (delta < -1.5) back = true
    }
    const b = Math.floor(pos / SEG)
    if (b !== s.cur || back) {
      if (!s.watched.has(b)) {
        s.watched.add(b)
        s.out.w.add(b)
      } else if (!s.rewatched.has(b)) {
        s.rewatched.add(b)
        s.out.r.add(b)
      }
    }
    s.cur = b
    s.pos = pos
    s.at = now
  }
  function eventOf(s) {
    if (!s?.on) return null
    const sec = Math.floor(s.sec)
    const ev = {
      t: 'w',
      v: s.id,
      play: s.played && !s.sentPlay ? 1 : 0,
      s: sec,
      end: s.ended && !s.sentEnd ? 1 : 0,
      sw: [...s.out.w],
      sr: [...s.out.r],
      ss: [...s.out.s],
    }
    if (!ev.play && !ev.s && !ev.end && !ev.sw.length && !ev.sr.length && !ev.ss.length) return null
    s.sec -= sec
    s.sentPlay ||= !!ev.play
    s.sentEnd ||= !!ev.end
    s.out = { w: new Set(), r: new Set(), s: new Set() }
    return ev
  }
  onFlush(() => {
    const out = []
    for (const s of [...closed.splice(0), ses]) {
      const ev = eventOf(s)
      if (ev) out.push(ev)
    }
    return out
  })

  // ---------------------------------------------------------------- playback clock
  function flushLocal() {
    if (active && localSec >= 1) state.addWatchTime(active.dataset.shortId, localSec)
    localSec = 0
  }
  function tick() {
    if (!ready) return
    const now = performance.now()
    const dt = (now - lastTick) / 1000
    lastTick = now
    localSec += dt
    if (ses?.on) {
      ses.sec += dt
      if (ses.sec >= 1) ses.played = true
      sample(ses, now)
    }
    if (localSec >= 10) flushLocal()
    // the viewer may unmute with YouTube's own control: keep our button in step
    const muted = player.isMuted?.()
    if (typeof muted === 'boolean' && muted === soundOn) {
      soundOn = !muted
      paintSound()
    }
  }
  function startClock() {
    if (timer) return
    lastTick = performance.now()
    if (ses) ses.at = lastTick
    timer = setInterval(tick, 250)
  }
  function stopClock() {
    clearInterval(timer)
    timer = null
    flushLocal()
  }

  // ---------------------------------------------------------------- the one live player
  const channelMode = feed.dataset.mode === 'channel'
  const urlFor = (id) => `/shorts/${id}${channelMode ? `?c=${encodeURIComponent(feed.dataset.channel)}` : ''}`

  // The frame paints black for seconds before muted autoplay starts (YouTube's own loading): until the player reports
  // playing, the frame is transparent and the Short's poster under it shows (`.short.is-live` in app.css; nothing of
  // ours is drawn over the player, it is only not shown yet). Shown at once when YouTube has something to say instead:
  // paused or cued (autoplay refused: its play button), an error, or nothing playing 4 s after ready or 12 s after made.
  let liveTimer = null
  function showPlayer(el) {
    clearTimeout(liveTimer)
    liveTimer = null
    el.classList.add('is-live')
  }

  function mount(el) {
    const host = el.querySelector('.short__player')
    if (!host) return
    const div = document.createElement('div')
    host.replaceChildren(div)
    ready = false
    clearTimeout(liveTimer)
    liveTimer = setTimeout(() => el === active && showPlayer(el), 12000)
    const lang = uiLang()
    player = new YT.Player(div, {
      videoId: el.dataset.shortId,
      width: '100%',
      height: '100%',
      playerVars: { autoplay: 1, mute: soundOn ? 0 : 1, playsinline: 1, rel: 0, iv_load_policy: 3, enablejsapi: 1, origin: location.origin, hl: lang === 'zh-Hant' ? 'zh-TW' : lang, cc_lang_pref: lang },
      events: {
        onReady: () => {
          if (el !== active) return
          ready = true
          if (soundOn) player.unMute()
          else player.mute()
          player.playVideo()
          if (!el.classList.contains('is-live')) {
            clearTimeout(liveTimer)
            liveTimer = setTimeout(() => el === active && showPlayer(el), 4000)
          }
        },
        onError: () => el === active && showPlayer(el),
        onStateChange: (e) => {
          if (el !== active) return
          const S = YT.PlayerState
          el.classList.toggle('is-playing', e.data === S.PLAYING)
          if (e.data === S.PLAYING || e.data === S.PAUSED || e.data === S.CUED || e.data === S.ENDED) showPlayer(el)
          if (e.data === S.PLAYING) {
            if (!recorded) {
              recorded = true
              state.recordView(el.dataset.shortId, { channel: el.dataset.channelId, entities: (el.dataset.entities || '').split(',').filter(Boolean) })
            }
            startClock()
          } else stopClock()
          if (e.data === S.ENDED) {
            // loop like YouTube's Shorts player; the jump back counts as a replay in the statistics
            if (ses) ses.ended = true
            player.seekTo(0, true)
            player.playVideo()
          }
        },
      },
    })
    el.classList.add('has-player')
  }

  function deactivate() {
    if (!active) return
    stopClock()
    if (ses) closed.push(ses)
    ses = null
    // every third Short watched, its sessions leave in one beacon (the server takes at most 4 videos a beacon: behavior.ts)
    if (closed.length >= 3) flushStats()
    try {
      player?.destroy()
    } catch {
      /* already gone */
    }
    player = null
    ready = false
    clearTimeout(liveTimer)
    liveTimer = null
    active.querySelector('.short__player')?.replaceChildren()
    active.classList.remove('is-active', 'has-player', 'is-playing', 'is-live')
    active = null
  }

  function activate(el) {
    if (el === active) return
    deactivate()
    active = el
    ses = newSession(el)
    recorded = false
    localSec = 0
    el.classList.add('is-active')
    const id = el.dataset.shortId
    document.body.dataset.videoId = id // app.js: "l" = watch later for the Short on screen
    try {
      history.replaceState(history.state, '', urlFor(id))
    } catch {
      /* sandboxed */
    }
    const title = el.querySelector('.short__title')?.textContent?.trim()
    if (title) document.title = `${title} · FashionTube`
    if (apiReady) mount(el)
    loadMore()
  }

  const io = new IntersectionObserver(
    (entries) => {
      for (const en of entries) if (en.isIntersecting && en.intersectionRatio >= 0.6) activate(en.target)
    },
    { root: feed, threshold: [0.6] },
  )
  items().forEach((el) => io.observe(el))

  if (!apiReady) {
    const prev = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => {
      prev?.()
      apiReady = true
      if (active && !player) mount(active)
    }
    const s = document.createElement('script')
    s.src = 'https://www.youtube.com/iframe_api'
    s.async = true
    document.head.append(s)
  }

  // ---------------------------------------------------------------- more Shorts
  async function loadMore(force = false) {
    if (loading || finished) return
    const list = items()
    if (!force && list.length - list.indexOf(active) > 4) return // fetch while 4 or fewer are left ahead
    loading = true
    const u = new URL('/api/shorts', location.origin)
    if (channelMode) {
      u.searchParams.set('c', feed.dataset.channel)
      if (feed.dataset.before) u.searchParams.set('before', feed.dataset.before)
    } else u.searchParams.set('page', feed.dataset.next || '2')
    u.searchParams.set('format', 'html')
    let added = 0
    let retryS = 0
    try {
      const r = await fetch(u)
      if (!r.ok) {
        // busy (503), over the per-visitor limit (429), a server error: asked again later, never at once (audit
        // 2026-12-04: the immediate retry below sent thousands of requests a second while the site was busy)
        retryS = Math.min(60, Math.max(5, Number(r.headers.get('Retry-After')) || 10))
        throw new Error(String(r.status))
      }
      const n = Number(r.headers.get('X-Shorts-Count') || 0)
      if (channelMode) feed.dataset.before = r.headers.get('X-Shorts-Before') || ''
      else feed.dataset.next = String(Number(feed.dataset.next || 2) + 1)
      const tpl = document.createElement('template')
      tpl.innerHTML = await r.text()
      for (const el of [...tpl.content.querySelectorAll('.short')]) {
        if (seen.has(el.dataset.shortId)) continue
        seen.add(el.dataset.shortId)
        feed.insertBefore(el, end)
        io.observe(el)
        added++
      }
      if (n < PAGE || (channelMode && !feed.dataset.before)) {
        finished = true
        if (end) end.hidden = false
      }
      paintSound()
      document.dispatchEvent(new CustomEvent('ft:content')) // app.js repaints the watch-later buttons
    } catch {
      retryS ||= 10 // offline: the same, and again when the next Short comes on screen
    } finally {
      loading = false
    }
    if (retryS) return void setTimeout(() => loadMore(true), retryS * 1000)
    emptyPages = added ? 0 : emptyPages + 1
    // past the ranked feed's last page the server answers the last page again (edge-key.ts shortsPage), so the feed
    // never says it ended: three pages in a row with nothing new are its end
    if (!added && !finished && emptyPages >= 3) {
      finished = true
      if (end) end.hidden = false
      return
    }
    if (!added && !finished) setTimeout(() => loadMore(true), 0) // a page of Shorts already shown: take the next one
  }

  // ---------------------------------------------------------------- controls
  function step(dir) {
    const list = items()
    const i = active ? list.indexOf(active) : 0
    const next = list[Math.max(0, Math.min(list.length - 1, i + dir))]
    if (next && next !== active) next.scrollIntoView({ behavior: reduce() ? 'auto' : 'smooth', block: 'start' })
    else if (dir > 0 && end && !end.hidden) end.scrollIntoView({ behavior: reduce() ? 'auto' : 'smooth', block: 'end' })
  }
  function togglePlay() {
    if (!ready) return
    if (player.getPlayerState() === YT.PlayerState.PLAYING) player.pauseVideo()
    else player.playVideo()
  }
  function paintSound() {
    const label = soundOn ? t('shorts.sound_off') : t('shorts.sound_on')
    for (const b of feed.querySelectorAll('[data-shorts-sound]')) {
      b.hidden = false
      b.setAttribute('aria-pressed', soundOn ? 'true' : 'false')
      b.setAttribute('aria-label', label)
      b.title = label
    }
  }
  function setSound(on) {
    soundOn = on
    try {
      sessionStorage.setItem(SOUND_KEY, on ? '1' : '0')
    } catch {
      /* not remembered */
    }
    if (ready) {
      if (on) {
        player.unMute()
        player.setVolume?.(100)
      } else player.mute()
    }
    paintSound()
  }
  paintSound()

  document.addEventListener('click', (e) => {
    const stepBtn = e.target.closest?.('[data-shorts-step]')
    if (stepBtn) return step(Number(stepBtn.dataset.shortsStep))
    const sound = e.target.closest?.('[data-shorts-sound]')
    if (sound) return setSound(!soundOn)
    const play = e.target.closest?.('.short__play')
    if (play) {
      // without JavaScript this link opens the watch page; here it starts the player in place
      e.preventDefault()
      const el = play.closest('.short')
      if (el !== active) el.scrollIntoView({ behavior: reduce() ? 'auto' : 'smooth', block: 'start' })
      else if (!player && apiReady) mount(el)
      else togglePlay()
      return
    }
    const back = e.target.closest?.('[data-shorts-back]')
    if (back) {
      try {
        if (document.referrer && new URL(document.referrer).origin === location.origin && history.length > 1) {
          e.preventDefault()
          history.back()
        }
      } catch {
        /* follow the link home */
      }
    }
  })

  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    if (e.target.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]') || document.querySelector('dialog[open]')) return
    switch (e.key) {
      case 'ArrowDown':
      case 'PageDown':
      case 'j':
        step(1)
        break
      case 'ArrowUp':
      case 'PageUp':
      case 'k':
        step(-1)
        break
      case ' ':
        if (e.target.closest?.('button, a')) return
        togglePlay()
        break
      case 'm':
        setSound(!soundOn)
        break
      default:
        return
    }
    e.preventDefault()
  })

  addEventListener('pagehide', () => {
    flushLocal()
  })
}
