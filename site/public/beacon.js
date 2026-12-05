// Anonymous viewing statistics (privacy page "Anonymous viewing statistics"; server: src/lib/behavior.ts).
// No id, no cookie, nothing in local storage: events wait in memory and leave in small batches with
// navigator.sendBeacon (POST /api/b, text/plain = no preflight) when the page is hidden or left, or right after a
// tracked click. Off when the browser sends Global Privacy Control or Do Not Track.
//   clicks: search result (query + position), entity page -> video, watch-page / Shorts tag chip -> entity page,
//   watch-page related list: from video -> opened video (+ position), home Shorts row -> opened Short (+ position)
//   watch:  watch.js and shorts.js register collectors (watch time, plays, ends, 30-second segments) via onFlush()
const ENDPOINT = '/api/b'
// the server reads at most 20 events a body (src/lib/behavior.ts MAX_EVENTS): a larger batch lost its last events, the
// watch collectors' among them (audit 2026-12-04)
const MAX_BATCH = 20

export const enabled = (() => {
  try {
    return !(navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' || window.doNotTrack === '1')
  } catch {
    return false
  }
})()

const queue = []
const collectors = []

/** Queue one event ({t:'c', …} or {t:'w', …}). */
export function track(ev) {
  if (!enabled || !ev) return
  queue.push(ev)
  if (queue.length >= MAX_BATCH) flush()
}

/** fn() returns events (or []) to add right before a batch is sent: watch.js hands over its pending deltas. */
export function onFlush(fn) {
  if (enabled) collectors.push(fn)
}

export function flush() {
  if (!enabled) return
  for (const fn of collectors) {
    try {
      for (const ev of fn() || []) queue.push(ev)
    } catch {
      /* a collector must never break the page */
    }
  }
  while (queue.length) {
    const body = JSON.stringify({ e: queue.splice(0, MAX_BATCH) })
    let sent = false
    try {
      sent = navigator.sendBeacon?.(ENDPOINT, new Blob([body], { type: 'text/plain;charset=UTF-8' })) ?? false
    } catch {
      sent = false
    }
    if (!sent) fetch(ENDPOINT, { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }).catch(() => {})
  }
}

if (enabled) {
  addEventListener('pagehide', flush)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
}

// ---------------------------------------------------------------- clicks
// Markup (server-rendered): a container [data-bh-src=search|entity|related|shorts][data-bh-key][data-bh-offset] around
// result cards, or the link itself [data-bh-src=chip][data-bh-key=<slug>][data-bh-target=<video id>].
// Cards open /v/<id> (watch page) or /shorts/<id> (Shorts player).
const VIDEO_HREF = /^\/(?:v|shorts)\/([A-Za-z0-9_-]{11})(?:$|[?#])/

function onClick(e) {
  if (!enabled || (e.type === 'auxclick' && e.button !== 1)) return
  const a = e.target.closest?.('a[href]')
  if (!a) return
  const box = a.closest('[data-bh-src]')
  if (!box) return
  const src = box.dataset.bhSrc
  const k = box.dataset.bhKey
  if (!k) return
  if (src === 'chip') {
    if (box.dataset.bhTarget) track({ t: 'c', src, k, target: box.dataset.bhTarget, pos: 0 })
  } else if (src === 'search' || src === 'entity' || src === 'related' || src === 'shorts') {
    const m = VIDEO_HREF.exec(a.getAttribute('href') || '')
    if (!m) return
    const cards = [...box.querySelectorAll('[data-video-id]')]
    const card = a.closest('[data-video-id]')
    const pos = (Number(box.dataset.bhOffset) || 0) + (card ? cards.indexOf(card) + 1 : 0)
    track({ t: 'c', src, k, target: m[1], pos })
  } else return
  flush() // the page is about to go away (or a new tab opens): send now
}
document.addEventListener('click', onClick, true)
document.addEventListener('auxclick', onClick, true)
