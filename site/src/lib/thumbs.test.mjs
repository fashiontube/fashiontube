// public/app.js: a card whose YouTube thumbnail is gone (hqdefault answers 404 with a 120×90 grey placeholder, or no
// picture at all) leaves its grid or row when nothing on screen would move; in view it keeps its place with an empty
// frame; never the video the page is about; the Shorts feed's posters are left alone. In a real browser (Playwright,
// Chromium and WebKit, the page's own modules served from public/, YouTube's image host faked). Skipped when no browser
// is installed (npx playwright install chromium webkit). Run: node --test src/lib/thumbs.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname, extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const PUBLIC = join(here, '..', '..', 'public')

/** A solid PNG of w × h (what YouTube sends: a 480×360 thumbnail, or the 120×90 placeholder with a 404). */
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
const THUMB = png(480, 360, [40, 90, 160])
const PLACEHOLDER = png(120, 90, [204, 204, 204])
// the 16:9 files of a card's srcset (lib/format.ts thumbSet): hq720 1280×720 and mqdefault 320×180
const HQ720 = png(1280, 720, [160, 90, 40])
const MQ = png(320, 180, [90, 160, 40])

const id = (s) => (s + '_'.repeat(11)).slice(0, 11)
const card = (v, eager = false) =>
  `<article class="card" data-nav-item data-video-id="${v}"><a class="card__thumb" href="/v/${v}"><img src="https://i.ytimg.com/vi/${v}/hqdefault.jpg" alt="" ${eager ? '' : 'loading="lazy"'} width="480" height="360"></a><h3>${v}</h3></article>`
// a card as components.tsx draws it now: YouTube's WebP copies in a srcset (lib/format.ts thumbSet, THUMB_SIZES.grid)
const webp = (v, name) => `https://i.ytimg.com/vi_webp/${v}/${name}.webp`
const cardSet = (v) =>
  `<article class="card" data-nav-item data-video-id="${v}"><a class="card__thumb" href="/v/${v}"><img src="${webp(v, 'hq720')}" srcset="${webp(v, 'mqdefault')} 320w, ${webp(v, 'hq720')} 1280w" sizes="(max-width: 767.98px) 100vw, 560px" alt="" loading="eager" width="1280" height="720"></a><h3>${v}</h3></article>`
const short = (v, eager = false) =>
  `<article class="short-card" data-nav-item data-video-id="${v}"><a class="short-card__thumb" href="/shorts/${v}"><img src="https://i.ytimg.com/vi/${v}/hqdefault.jpg" alt="" ${eager ? '' : 'loading="lazy"'} width="480" height="360"></a></article>`

/** The page: a grid in view (one dead card among them), a Shorts row whose dead card sits past its visible end, the page's
 *  own video dead, a dead card far below, and a Shorts feed poster that is dead. */
function pageHtml() {
  const grid = [id('okA'), id('deadInView'), id('okB'), id('pageVideo')].map((v) => card(v, true)).join('')
  // the row's dead card loads at once (WebKit's lazy loader does not look inside a sideways scroller until it scrolls)
  const row = [id('s1'), id('s2'), id('s3'), id('s4'), id('s5'), id('s6'), id('s7'), id('s8'), id('deadRow'), id('s9')].map((v) => short(v, v === id('deadRow'))).join('')
  const below = [id('okC'), id('deadBelow'), id('okD')].map((v) => card(v)).join('')
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=800">
<style>body{margin:0} .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px} .card__thumb,.short-card__thumb{display:block;background:#eee}
.card__thumb img,.short-card__thumb img{width:100%;height:100%;object-fit:cover;display:block} .card__thumb{aspect-ratio:16/9}
.row{display:flex;gap:8px;overflow-x:auto;width:800px} .short-card{flex:0 0 150px} .short-card__thumb{aspect-ratio:9/16}
.spacer{height:3000px} [hidden]{display:none!important}</style></head><body>
<main><section class="grid" id="grid">${grid}</section><div class="row" id="row">${row}</div>
<article class="short" data-short-id="${id('deadFeed')}"><img class="short__poster" src="https://i.ytimg.com/vi/${id('deadFeed')}/hqdefault.jpg" width="480" height="360"></article>
<section class="grid" id="sets">${[id('setOk'), id('setNoHd'), id('setDead')].map(cardSet).join('')}</section>
<div class="spacer"></div><section class="grid" id="below">${below}</section></main>
<script type="module" src="/app.js"></script></body></html>`
}

async function serve() {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    if (path.startsWith('/v/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(pageHtml())
    }
    const file = normalize(join(PUBLIC, path))
    if (!file.startsWith(PUBLIC)) return res.writeHead(403).end()
    try {
      const body = await readFile(file)
      res.writeHead(200, { 'content-type': extname(file) === '.js' ? 'text/javascript' : 'application/octet-stream' })
      res.end(body)
    } catch {
      res.writeHead(404).end()
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, origin: `http://127.0.0.1:${server.address().port}` }
}

let pw = null
try {
  pw = await import('playwright')
} catch {
  pw = null
}

for (const engine of ['chromium', 'webkit']) {
  test(`${engine}: dead thumbnails: cards after the view leave; in view an empty frame; never the page's video; feed posters untouched`, async (t) => {
    let browser
    try {
      browser = await pw?.[engine].launch()
    } catch {
      browser = null
    }
    if (!browser) return t.skip(`${engine} is not installed`)
    const { server, origin } = await serve()
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 700 } })
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      // YouTube's image host: the dead ids answer 404 with the 120×90 placeholder (deadRow: 404 with no picture at all)
      await page.route('https://i.ytimg.com/**', (route) => {
        const v = new URL(route.request().url()).pathname.split('/')[2]
        if (v === id('deadRow')) return route.fulfill({ status: 404, contentType: 'text/html', body: 'not found' })
        if (v.startsWith('dead') || v === id('pageVideo') || v === id('setDead')) return route.fulfill({ status: 404, contentType: 'image/jpeg', body: PLACEHOLDER })
        const name = new URL(route.request().url()).pathname.split('/')[3]
        // an old video: no hq720 (nor its WebP), hqdefault as every video
        if (v === id('setNoHd') && name.startsWith('hq720')) return route.fulfill({ status: 404, contentType: 'image/webp', body: PLACEHOLDER })
        if (name.startsWith('hq720')) return route.fulfill({ status: 200, contentType: 'image/webp', body: HQ720 })
        if (name.startsWith('mqdefault')) return route.fulfill({ status: 200, contentType: 'image/webp', body: MQ })
        return route.fulfill({ status: 200, contentType: 'image/jpeg', body: THUMB })
      })
      await page.goto(`${origin}/v/${id('pageVideo')}`)
      await page.waitForLoadState('load')
      const gridBefore = await page.evaluate(() => [...document.querySelectorAll('#grid .card')].map((c) => Math.round(c.getBoundingClientRect().left)))
      await page.waitForFunction(() => document.querySelector('[data-video-id^="deadRow"]')?.hidden === true, null, { timeout: 5000, polling: 100 })
      const state = () =>
        page.evaluate(() =>
          Object.fromEntries(
            [...document.querySelectorAll('[data-video-id]')].map((c) => [c.dataset.videoId.replace(/_+$/, ''), c.hidden ? 'hidden' : c.querySelector('img').style.visibility === 'hidden' ? 'empty' : 'shown']),
          ),
        )
      let s = await state()
      assert.equal(s.deadInView, 'empty', 'in view: keeps its place, no grey placeholder')
      assert.equal(s.pageVideo, 'shown', 'the video the page is about is never left out')
      assert.equal(s.deadRow, 'hidden', 'past the visible end of its row')
      for (const k of ['okA', 'okB', 's1', 's9']) assert.equal(s[k], 'shown', k)
      // nothing in view moved
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#grid .card')].map((c) => Math.round(c.getBoundingClientRect().left))), gridBefore)
      // the far grid: its dead card is hidden before it comes into view (300 px under the viewport: inside both engines'
      // lazy-loading margins, measured: WebKit's is between 600 and 900 px)
      await page.evaluate(() => window.scrollTo(0, document.getElementById('below').getBoundingClientRect().top + scrollY - innerHeight - 300))
      await page.waitForFunction(() => document.querySelector('[data-video-id^="deadBelow"]')?.hidden === true, null, { timeout: 5000, polling: 100 })
      s = await state()
      assert.deepEqual([s.okC, s.okD, s.deadBelow], ['shown', 'shown', 'hidden'])
      // srcset cards (below the first view when they load): the sharp file stays; a missing hq720 gives way to hqdefault.jpg
      // (a new element without the srcset, the card shown); a video with nothing left leaves
      await page.waitForFunction(() => /hqdefault\.jpg$/.test(document.querySelector('[data-video-id^="setNoHd"] img').currentSrc), null, { timeout: 5000, polling: 100 })
      await page.waitForFunction(() => document.querySelector('[data-video-id^="setDead"]').hidden === true, null, { timeout: 5000, polling: 100 })
      const sets = await page.evaluate(() =>
        Object.fromEntries(['setOk', 'setNoHd', 'setDead'].map((k) => {
          const img = document.querySelector(`[data-video-id^="${k}"] img`)
          return [k, { cur: img.currentSrc.replace(/^.*\//, ''), srcset: img.hasAttribute('srcset'), shown: img.style.visibility !== 'hidden' && !img.closest('.card').hidden }]
        })),
      )
      assert.deepEqual(sets.setOk, { cur: 'hq720.webp', srcset: true, shown: true }, 'a 16:9 picture from the set is kept')
      assert.deepEqual(sets.setNoHd, { cur: 'hqdefault.jpg', srcset: false, shown: true })
      assert.deepEqual(sets.setDead, { cur: 'hqdefault.jpg', srcset: false, shown: false })
      // the Shorts feed's poster and keyboard navigation: the hidden cards are skipped (offsetParent null)
      assert.equal(await page.evaluate(() => document.querySelector('.short__poster').style.visibility), '')
      assert.deepEqual(errors, [])
    } finally {
      server.close()
      await browser.close()
    }
  })
}
