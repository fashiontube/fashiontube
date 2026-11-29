// The watch page's poster (PLAYER_POSTER, 11-27): before a press there is no YouTube player and nothing is fetched from
// YouTube; the press (the play button, the picture, Enter or Space, a transcript line, an AI answer's timestamp)
// makes YouTube's player at once, with the page's own parameters plus autoplay, at the asked time; nothing is counted
// before it; the switches bring back the player at once. The markup is the real WatchPage (bundled with esbuild, as
// src/lib/pages.test.mjs does) and the page's own modules from public/; YouTube's IFrame API, its embed page and its
// image host are faked. In a real browser (Playwright, Chromium and WebKit), skipped when none is installed
// (npx playwright install chromium webkit). Run: node --test src/lib/player.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname, extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const PUBLIC = join(here, '..', '..', 'public')
const out = await build({
  stdin: {
    contents: ["export { WatchPage, posterOn } from '../views/pages.tsx'", "export { videoPosterImages } from './seo.ts'", "export { makeT } from '../i18n/index.ts'"].join('\n'),
    resolveDir: here,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  jsx: 'automatic',
  jsxImportSource: 'hono/jsx',
  logLevel: 'silent',
  loader: { '.json': 'json' },
})
const M = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)

const ORIGIN_PLACEHOLDER = 'http://127.0.0.1:1'
const video = (id, o = {}) => ({
  video_id: id,
  title: 'A runway show',
  published_at: '2026-11-01T00:00:00Z',
  duration_sec: 600,
  view_count: 10,
  tier: 'P',
  content_type: 'runway',
  live_status: 'none',
  scheduled_start: null,
  is_short: 0,
  channel_id: `UC${'a'.repeat(22)}`,
  channel_name: 'A house',
  channel_handle: '@house',
  channel_thumbnail: null,
  description: 'A description',
  thumbnail: `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`,
  has_caption: 1,
  summary_en: null,
  summary_zh: null,
  sub_langs: 'en',
  channel_language: 'en',
  channel_band_rank: 0,
  label_v: 'v2',
  cats: '',
  facts: null,
  channel_only: 0,
  mfk: 0,
  ...o,
})
const watch = async (v, poster, origin = ORIGIN_PLACEHOLDER) =>
  String(await M.WatchPage({ lang: 'en', t: M.makeT('en'), v, entities: [], related: [], origin, poster }).toString())

// ---------------------------------------------------------------- markup and helpers (no browser)

test('poster files: the WebP copy of the link-preview image first, then that image (the biggest YouTube has), then the smaller ones down to hqdefault', () => {
  const urls = (stored) => M.videoPosterImages('Kfqu50DC7hc', stored).map((x) => `${x.url.split('/').pop()} ${x.width}x${x.height}`)
  assert.deepEqual(urls('https://i.ytimg.com/vi/Kfqu50DC7hc/maxresdefault.jpg'), ['maxresdefault.webp 1280x720', 'maxresdefault.jpg 1280x720', 'sddefault.jpg 640x480', 'hqdefault.jpg 480x360'])
  assert.deepEqual(urls('https://i.ytimg.com/vi/Kfqu50DC7hc/sddefault.jpg'), ['sddefault.webp 640x480', 'sddefault.jpg 640x480', 'hqdefault.jpg 480x360'])
  assert.deepEqual(urls(null), ['hqdefault.webp 480x360', 'hqdefault.jpg 480x360'])
  // another video's file, or another host: hqdefault, which every video has
  assert.deepEqual(urls('https://i.ytimg.com/vi/AAAAAAAAAAA/maxresdefault.jpg'), ['hqdefault.webp 480x360', 'hqdefault.jpg 480x360'])
  assert.deepEqual(urls('https://example.com/x.jpg'), ['hqdefault.webp 480x360', 'hqdefault.jpg 480x360'])
})

test('PLAYER_POSTER: on unless "0"', () => {
  assert.equal(M.posterOn({}), true)
  assert.equal(M.posterOn({ PLAYER_POSTER: '1' }), true)
  assert.equal(M.posterOn({ PLAYER_POSTER: '' }), true)
  assert.equal(M.posterOn({ PLAYER_POSTER: '0' }), false)
  assert.equal(M.posterOn({ PLAYER_POSTER: ' 0 ' }), false)
})

test('watch page markup: the poster has no player outside <noscript>; the switch off is the page as before', async () => {
  const id = 'Kfqu50DC7hc'
  const on = await watch(video(id), true)
  const embed = `https://www.youtube.com/embed/${id}?enablejsapi=1&amp;origin=${encodeURIComponent(ORIGIN_PLACEHOLDER)}&amp;rel=0&amp;cc_lang_pref=en&amp;hl=en&amp;playsinline=1`
  // no frame but the <noscript> one, which is the old frame without its id
  assert.equal(on.split('<iframe').length - 1, 1)
  assert.match(on, new RegExp(`<noscript><iframe class="player__frame" src="${embed.replace(/[.?]/g, '\\$&')}" title="YouTube video player" allow="[^"]*autoplay[^"]*" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen=""></iframe></noscript>`))
  // the biggest picture, first, sized; one button named in the reader's language, shown by watch.js
  assert.match(on, /<img class="player__poster" src="https:\/\/i\.ytimg\.com\/vi_webp\/Kfqu50DC7hc\/maxresdefault\.webp" alt="" fetchpriority="high" decoding="async" width="1280" height="720"\/>/)
  assert.match(on, /<button class="player__play" type="button" aria-label="Play" hidden="">/)
  assert.match(on, /"posters":\["https:\/\/i\.ytimg\.com\/vi\/Kfqu50DC7hc\/maxresdefault\.jpg","https:\/\/i\.ytimg\.com\/vi\/Kfqu50DC7hc\/sddefault\.jpg","https:\/\/i\.ytimg\.com\/vi\/Kfqu50DC7hc\/hqdefault\.jpg"\]/)
  // in Japanese and Arabic the button is named in that language (an existing string, in all 11)
  const ja = String(await M.WatchPage({ lang: 'ja', t: M.makeT('ja'), v: video(id), entities: [], related: [], origin: ORIGIN_PLACEHOLDER, poster: true }).toString())
  assert.match(ja, /aria-label="再生"/)
  const ar = String(await M.WatchPage({ lang: 'ar', t: M.makeT('ar'), v: video(id), entities: [], related: [], origin: ORIGIN_PLACEHOLDER, poster: true }).toString())
  assert.match(ar, /aria-label="تشغيل"/)

  const off = await watch(video(id), false)
  assert.match(
    off,
    new RegExp(
      `<div class="player"><img class="player__poster" src="https://i\\.ytimg\\.com/vi/${id}/hqdefault\\.jpg" alt="" fetchpriority="high" decoding="async" width="480" height="360"/><iframe id="yt-player" class="player__frame" src="${embed.replace(/[.?]/g, '\\$&')}" title="YouTube video player" allow="accelerometer; autoplay; clipboard-write; encrypted-media; fullscreen; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen=""></iframe></div>`,
    ),
  )
  assert.doesNotMatch(off, /player__play|<noscript|data-poster|"posters"/)
})

test('watch page markup: the subtitle strip shows only for a video with subtitles (no "No subtitles" line, 11-29)', async () => {
  const strip = (html) => /<section class="sub-strip[^"]*" id="sub-strip"[^>]*>/.exec(html)?.[0] ?? ''
  const transcript = (html) => /<section class="transcript" id="transcript"[^>]*>/.exec(html)?.[0] ?? ''
  for (const lang of ['en', 'zh-Hant', 'ar']) {
    const t = M.makeT(lang)
    const page = async (o) => String(await M.WatchPage({ lang, t, v: video('Kfqu50DC7hc', o), entities: [], related: [], origin: ORIGIN_PLACEHOLDER, poster: true }).toString())
    // with subtitles: the strip as before (visible, the hint, the language picker), the transcript too
    const subs = await page({ sub_langs: 'en' })
    assert.ok(strip(subs) && !/\shidden/.test(strip(subs)), lang)
    assert.ok(subs.includes(t('video.sub_hint')) && subs.includes('id="sub-lang"'), lang)
    assert.ok(!/\shidden/.test(transcript(subs)), lang)
    // without: the strip is in the page (watch.js and ai.js find it) but hidden, like the transcript; nothing says "none"
    for (const none of [{ sub_langs: '' }, { sub_langs: null }, { sub_langs: '', is_short: 1 }]) {
      const html = await page(none)
      assert.match(strip(html), /\shidden=""/, `${lang} ${JSON.stringify(none)}`)
      assert.match(transcript(html), /\shidden=""/, lang)
      assert.doesNotMatch(html, /No subtitles for this video/)
    }
  }
})

// ---------------------------------------------------------------- in a browser

/** A solid PNG of w × h (a thumbnail, or YouTube's 120×90 placeholder for a missing size). */
function png(w, h, rgb) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf) => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, Buffer.from(rgb))])
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
const BIG = png(1280, 720, [40, 90, 160])
const MID = png(640, 480, [60, 120, 60])
const PLACEHOLDER = png(120, 90, [204, 204, 204])

/** YouTube's IFrame API, faked: a player on the page's frame that reports ready, plays when asked (or at once with
 *  autoplay=1 in the frame's address), and keeps what was asked of it in window.__yt. */
const FAKE_API = `
window.__yt = window.__yt || { made: [], calls: [] };
window.YT = {
  PlayerState: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 },
  Player: class {
    constructor(id, opts) {
      this.el = typeof id === 'string' ? document.getElementById(id) : id;
      this.opts = opts; this.state = -1;
      const u = new URL(this.el.src);
      this.pos = Number(u.searchParams.get('start') || 0); this.since = 0;
      __yt.made.push(this.el.src);
      setTimeout(() => { opts.events.onReady && opts.events.onReady({ target: this }); if (u.searchParams.get('autoplay') === '1') this.set(1) }, 30);
    }
    set(s) { if (this.state === 1) this.pos = this.getCurrentTime(); this.state = s; this.since = performance.now(); this.opts.events.onStateChange && this.opts.events.onStateChange({ data: s, target: this }) }
    playVideo() { __yt.calls.push('play'); if (this.state !== 1) this.set(1) }
    pauseVideo() { __yt.calls.push('pause'); this.set(2) }
    seekTo(s) { __yt.calls.push('seek ' + s); this.pos = s; this.since = performance.now() }
    getCurrentTime() { return this.state === 1 ? this.pos + (performance.now() - this.since) / 1000 : this.pos }
    getPlayerState() { return this.state }
    getPlaybackRate() { return 1 }
  },
};
window.onYouTubeIframeAPIReady && window.onYouTubeIframeAPIReady();
`
const SUBS = { lines: [{ s: 1000, d: 3000, t: 'first line' }, { s: 41000, d: 3000, t: 'second line' }, { s: 83500, d: 3000, t: 'third line' }] }

async function serve({ poster = true, iosOff = false, iosOn = false, vid = {} } = {}) {
  const beacons = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const path = url.pathname
    if (path.startsWith('/v/')) {
      const id = path.slice(3)
      const v = video(id, vid[id] || {})
      const body = await watch(v, poster, `http://${req.headers.host}`)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(`<!doctype html><html lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head>
<body data-page="watch"><div class="page"><main id="main" class="main">${body}</main></div>
<script id="i18n-data" type="application/json">{"lang":"en","dict":{}}</script><script type="module" src="/watch.js"></script></body></html>`)
    }
    if (path.startsWith('/api/subs/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(SUBS))
    }
    if (path === '/api/b') {
      let b = ''
      for await (const c of req) b += c
      beacons.push(JSON.parse(b))
      return res.writeHead(204).end()
    }
    const file = normalize(join(PUBLIC, path))
    if (!file.startsWith(PUBLIC)) return res.writeHead(403).end()
    try {
      let body = await readFile(file)
      if (iosOff && path === '/watch.js') body = Buffer.from(String(body).replace(/const POSTER_IOS = (?:true|false)/, 'const POSTER_IOS = false'))
      if (iosOn && path === '/watch.js') body = Buffer.from(String(body).replace(/const POSTER_IOS = (?:true|false)/, 'const POSTER_IOS = true'))
      res.writeHead(200, { 'content-type': extname(file) === '.js' ? 'text/javascript' : extname(file) === '.css' ? 'text/css' : 'application/octet-stream' })
      res.end(body)
    } catch {
      res.writeHead(404).end()
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, origin: `http://127.0.0.1:${server.address().port}`, beacons }
}

let pw = null
try {
  pw = await import('playwright')
} catch {
  pw = null
}

/** A page with YouTube faked; `yt` lists every request that went to YouTube's player hosts. */
async function open(browser, origin, path, ctxOpts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...ctxOpts })
  const page = await ctx.newPage()
  const yt = []
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await ctx.route(/^https:\/\/(www\.youtube\.com|www\.youtube-nocookie\.com|s\.ytimg\.com|www\.google\.com|googleads\.g\.doubleclick\.net|static\.doubleclick\.net)\//, (route) => {
    const u = route.request().url()
    yt.push(u)
    if (u === 'https://www.youtube.com/iframe_api') return route.fulfill({ status: 200, contentType: 'text/javascript', body: FAKE_API })
    if (u.startsWith('https://www.youtube.com/embed/')) return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>player</title><body style="background:#000"></body>' })
    return route.abort()
  })
  await ctx.route('https://i.ytimg.com/**', (route) => {
    const [, , v, name] = new URL(route.request().url()).pathname.split('/')
    if (v.startsWith('nomax') && name.startsWith('maxres')) return route.fulfill({ status: 404, contentType: 'image/jpeg', body: PLACEHOLDER })
    if (v.startsWith('gone') && name.startsWith('maxres')) return route.fulfill({ status: 404, contentType: 'text/html', body: 'not found' })
    if (v.startsWith('gone')) return route.fulfill({ status: 404, contentType: 'image/jpeg', body: PLACEHOLDER })
    return route.fulfill({ status: 200, contentType: 'image/png', body: name.startsWith('maxres') ? BIG : MID })
  })
  await page.goto(origin + path)
  await page.waitForLoadState('load')
  await page.waitForFunction(() => !document.querySelector('.player__play')?.hidden || !document.querySelector('[data-poster]'), null, { timeout: 5000 })
  await page.waitForTimeout(300)
  return { ctx, page, yt, errors }
}
const frames = (page) => page.evaluate(() => [...document.querySelectorAll('iframe')].map((f) => ({ id: f.id, src: f.src, allow: f.getAttribute('allow') })))
const params = (src) => Object.fromEntries(new URL(src).searchParams)
const ytState = (page) => page.evaluate(() => window.__yt ?? { made: [], calls: [] })
const waitMade = (page) => page.waitForFunction(() => window.__yt?.made.length > 0 && window.__yt.calls.includes('play'), null, { timeout: 5000 })

for (const engine of ['chromium', 'webkit']) {
  const launch = async (t) => {
    let browser
    try {
      browser = await pw?.[engine].launch()
    } catch {
      browser = null
    }
    if (!browser) t.skip(`${engine} is not installed`)
    return browser
  }

  test(`${engine}: before a press nothing comes from YouTube; the press makes the player with the page's parameters and plays`, async (t) => {
    const browser = await launch(t)
    if (!browser) return
    const { server, origin, beacons } = await serve()
    try {
      const id = 'Kfqu50DC7hc'
      const { page, yt, errors } = await open(browser, origin, `/v/${id}`)
      // the poster: the biggest picture, our button shown, no frame, nothing asked of YouTube
      assert.deepEqual(yt, [], 'no request to YouTube before the press')
      assert.deepEqual(await frames(page), [])
      assert.equal(await page.evaluate(() => document.querySelector('.player__poster').currentSrc.split('/').pop()), 'maxresdefault.webp')
      const btn = page.locator('.player__play')
      assert.equal(await btn.isVisible(), true)
      assert.equal(await btn.getAttribute('aria-label'), 'Play')
      // the poster box has the player's size (no shift when the frame comes)
      const boxBefore = await page.evaluate(() => JSON.stringify(document.querySelector('.player').getBoundingClientRect()))
      // nothing is counted before the press
      await page.evaluate(() => dispatchEvent(new Event('pagehide')))
      await page.waitForTimeout(200)
      assert.deepEqual(beacons, [], 'no beacon before a press')

      await btn.click()
      await waitMade(page)
      const f = await frames(page)
      assert.equal(f.length, 1)
      assert.equal(f[0].id, 'yt-player')
      assert.match(f[0].allow, /autoplay/)
      const p = params(f[0].src)
      assert.equal(new URL(f[0].src).pathname, `/embed/${id}`)
      assert.deepEqual(
        { enablejsapi: p.enablejsapi, origin: p.origin, rel: p.rel, cc_lang_pref: p.cc_lang_pref, hl: p.hl, playsinline: p.playsinline, autoplay: p.autoplay, start: p.start },
        { enablejsapi: '1', origin, rel: '0', cc_lang_pref: 'en', hl: 'en', playsinline: '1', autoplay: '1', start: undefined },
      )
      assert.ok(yt.includes('https://www.youtube.com/iframe_api'), 'the IFrame API is fetched after the press')
      // ours is gone from the player's box: no button, no picture; the box kept its size
      await page.waitForFunction(() => !document.querySelector('.player__poster'))
      assert.equal(await page.locator('.player__play').count(), 0)
      assert.equal(await page.evaluate(() => JSON.stringify(document.querySelector('.player').getBoundingClientRect())), boxBefore)
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'yt-player', 'keyboard focus goes to the player')
      // plays and seconds are counted as before: one play, the seconds played
      await page.waitForTimeout(1600)
      await page.evaluate(() => dispatchEvent(new Event('pagehide')))
      await new Promise((r) => setTimeout(r, 300))
      const ev = beacons.flatMap((b) => b.e).filter((e) => e.t === 'w')
      assert.equal(ev.length, 1)
      assert.equal(ev[0].v, id)
      assert.equal(ev[0].play, 1)
      assert.ok(ev[0].s >= 1, `seconds counted: ${ev[0].s}`)
      // Space pauses it (the page's shortcut, unchanged)
      await page.evaluate(() => document.activeElement.blur())
      await page.keyboard.press('Space')
      assert.ok((await ytState(page)).calls.includes('pause'))
      assert.deepEqual(errors, [])
    } finally {
      server.close()
      await browser.close()
    }
  })

  test(`${engine}: the whole picture, Enter, Space, ?t=, a transcript line or an AI timestamp is the press`, async (t) => {
    const browser = await launch(t)
    if (!browser) return
    const { server, origin } = await serve()
    try {
      // a click anywhere on the picture
      let o = await open(browser, origin, '/v/aaaaaaaaaaa')
      const box = await o.page.locator('.player').boundingBox()
      await o.page.mouse.click(box.x + 20, box.y + 20)
      await waitMade(o.page)
      await o.ctx.close()
      // keyboard: the button reached with Tab-like focus, then Enter; and Space on the button
      for (const key of ['Enter', 'Space']) {
        o = await open(browser, origin, '/v/bbbbbbbbbbb')
        await o.page.focus('.player__play')
        assert.deepEqual(o.yt, [])
        await o.page.keyboard.press(key)
        await waitMade(o.page)
        await o.ctx.close()
      }
      // Space anywhere on the page (not in a control)
      o = await open(browser, origin, '/v/ccccccccccc')
      await o.page.keyboard.press('Space')
      await waitMade(o.page)
      await o.ctx.close()

      // ?t=: the poster stays and nothing is fetched; the press starts there
      o = await open(browser, origin, '/v/ddddddddddd?t=1m30s')
      await o.page.waitForTimeout(400)
      assert.deepEqual(o.yt, [], '?t= does not start anything')
      assert.deepEqual(await frames(o.page), [])
      await o.page.click('.player__play')
      await waitMade(o.page)
      assert.equal(params((await frames(o.page))[0].src).start, '90')
      assert.equal(params((await frames(o.page))[0].src).autoplay, '1')
      await o.ctx.close()

      // a transcript line pressed first: the player is made at that line and plays from it
      o = await open(browser, origin, '/v/eeeeeeeeeee')
      await o.page.waitForSelector('#transcript-list [data-i="2"]')
      assert.deepEqual(o.yt, [], 'the transcript loads; nothing from YouTube yet')
      await o.page.click('#transcript-list [data-i="2"]')
      await waitMade(o.page)
      assert.equal(params((await frames(o.page))[0].src).start, '83')
      await o.page.waitForFunction(() => window.__yt.calls.includes('seek 83.5'))
      // once ready, a line is a seek on the same player
      await o.page.click('#transcript-list [data-i="1"]')
      assert.ok((await ytState(o.page)).calls.includes('seek 41'))
      assert.equal((await frames(o.page)).length, 1)
      await o.ctx.close()

      // an AI answer's timestamp first (ai.js calls window.ftSeek)
      o = await open(browser, origin, '/v/fffffffffff')
      await o.page.evaluate(() => window.ftSeek(125000))
      await waitMade(o.page)
      assert.equal(params((await frames(o.page))[0].src).start, '125')
      assert.deepEqual(o.errors, [])
      await o.ctx.close()
    } finally {
      server.close()
      await browser.close()
    }
  })

  test(`${engine}: a missing big picture falls back to the next; made for kids counts nothing; the switches bring back the player at once`, async (t) => {
    const browser = await launch(t)
    if (!browser) return
    const kids = 'kidskidskid'
    let s = await serve({ vid: { [kids]: { mfk: 1 } } })
    try {
      // maxresdefault answers 404 with the 120×90 placeholder: sddefault; with no picture at all: the same
      for (const id of ['nomaxaaaaaa', 'goneaaaaaaa']) {
        const o = await open(browser, s.origin, `/v/${id}`)
        await o.page.waitForFunction(() => /sddefault|hqdefault/.test(document.querySelector('.player__poster').currentSrc) || document.querySelector('.player__poster').style.visibility === 'hidden')
        const st = await o.page.evaluate(() => ({ src: document.querySelector('.player__poster').currentSrc.split('/').pop(), hidden: document.querySelector('.player__poster').style.visibility }))
        // nomax: sddefault exists; gone: every size missing, so the black box shows (no grey placeholder)
        if (id.startsWith('nomax')) assert.equal(st.src, 'sddefault.jpg')
        else await o.page.waitForFunction(() => document.querySelector('.player__poster').style.visibility === 'hidden')
        await o.ctx.close()
      }
      // made for kids: played, and still nothing sent
      const o = await open(browser, s.origin, `/v/${kids}`)
      await o.page.click('.player__play')
      await waitMade(o.page)
      await o.page.waitForTimeout(1500)
      await o.page.evaluate(() => dispatchEvent(new Event('pagehide')))
      await o.page.waitForTimeout(300)
      assert.deepEqual(s.beacons, [])
      await o.ctx.close()
    } finally {
      s.server.close()
    }

    // PLAYER_POSTER "0": the frame is in the page and the API is fetched at once, no button (as before 11-27)
    s = await serve({ poster: false })
    try {
      const o = await open(browser, s.origin, '/v/ggggggggggg')
      await o.page.waitForFunction(() => window.__yt?.made.length === 1)
      const f = await frames(o.page)
      assert.equal(f.length, 1)
      assert.equal(params(f[0].src).autoplay, undefined, 'nothing plays by itself')
      assert.ok(o.yt.some((u) => u.startsWith('https://www.youtube.com/embed/ggggggggggg')))
      assert.equal(await o.page.locator('.player__play').count(), 0)
      await o.ctx.close()
    } finally {
      s.server.close()
    }

    // POSTER_IOS false: an iPhone gets the player at once, without autoplay; other browsers keep the poster
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
    s = await serve({ iosOff: true })
    try {
      let o = await open(browser, s.origin, '/v/hhhhhhhhhhh', { userAgent: iphone })
      await o.page.waitForFunction(() => window.__yt?.made.length === 1)
      assert.equal(params((await frames(o.page))[0].src).autoplay, undefined)
      assert.equal(await o.page.locator('.player__play').count(), 0)
      await o.ctx.close()
      o = await open(browser, s.origin, '/v/hhhhhhhhhhh')
      assert.deepEqual(o.yt, [])
      assert.equal(await o.page.locator('.player__play').isVisible(), true)
      await o.ctx.close()
    } finally {
      s.server.close()
    }
    // and with POSTER_IOS true (as shipped from 11-27 to 11-28) an iPhone keeps the poster
    s = await serve({ iosOn: true })
    try {
      const o = await open(browser, s.origin, '/v/hhhhhhhhhhh', { userAgent: iphone })
      assert.deepEqual(o.yt, [])
      assert.equal(await o.page.locator('.player__play').isVisible(), true)
      await o.ctx.close()
    } finally {
      s.server.close()
      await browser.close()
    }
  })
}

test('watch.js as shipped: iPhone and iPad get YouTube\'s player at once (POSTER_IOS false since 11-28)', async () => {
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(new URL('../../public/watch.js', import.meta.url), 'utf8')
  assert.match(src, /^const POSTER_IOS = false\b/m)
})
