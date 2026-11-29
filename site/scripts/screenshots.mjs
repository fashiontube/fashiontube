// Headless verification for UI v2.
//   BASE=http://127.0.0.1:8791 node scripts/screenshots.mjs
// Matrix: home, tier, channel, watch, search, foryou × 1440 / 390 × Chromium / WebKit × light / dark
//   -> screenshots/v2/<engine>-<theme>-<page>-<width>.png (viewport) and …-scrolled.png (content under the glass).
// Checks: console/page errors, horizontal overflow, glass blocks on screen (≤ 3, never nested),
//   touch targets ≥ 44 px (390), small-text contrast ≥ 4.5:1, tab bar + content clear a simulated safe area.
// Then the client smoke test from v1 (j/k, l, /, ?, later, history, foryou, transcript) in Chromium.
// Env: ENGINES=chromium,webkit THEMES=light,dark WIDTHS=1440,390 PAGES=home,watch OUT_SUBDIR=v2 SMOKE=0
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, webkit } from 'playwright'

const BASE = process.env.BASE ?? 'http://127.0.0.1:8791'
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'screenshots', process.env.OUT_SUBDIR ?? 'v2')
mkdirSync(OUT, { recursive: true })
const list = (v, d) => (v ?? d).split(',').map((s) => s.trim()).filter(Boolean)
const ENGINES = list(process.env.ENGINES, 'chromium,webkit')
const THEMES = list(process.env.THEMES, 'light,dark')
const WIDTHS = list(process.env.WIDTHS, '1440,390').map(Number)

// ---------------------------------------------------------------- pick ids from whatever data is loaded
const latest = (await (await fetch(BASE + '/api/foryou')).json()).videos ?? []
if (!latest.length) throw new Error('no videos in local D1; run scripts/seed-local.sh first')
let withSubs = null
let noTr = null
for (const v of latest.slice(0, 60)) {
  const full = (await (await fetch(`${BASE}/api/video/${v.video_id}`)).json()).video
  if (!full?.sub_langs?.length) continue
  const tr = await fetch(`${BASE}/api/tr/${v.video_id}/zh`)
  if (tr.status === 200 && !withSubs) withSubs = v
  if (tr.status === 204 && !noTr) noTr = v
}
const first = withSubs ?? latest[0]
const word = (first.title ?? '').split(/\s+/).find((w) => /^[\p{L}]{4,}$/u.test(w) && w !== 'fixture') ?? 'fashion'
const ALL_PAGES = [
  ['home', '/'],
  ['tier', '/t/P'],
  ['channel', `/c/${first.channel_handle ?? first.channel_id}`],
  ['watch', `/v/${first.video_id}`],
  ['search', `/search?q=${encodeURIComponent(word)}`],
  ['foryou', '/foryou'],
]
const PAGES = process.env.PAGES ? ALL_PAGES.filter(([n]) => list(process.env.PAGES).includes(n)) : ALL_PAGES
console.log('pages:', PAGES.map((p) => p[1]).join('  '), withSubs ? '' : '(no subtitled video: transcript checks skipped)')

const problems = []
const notes = []
const isOurs = (url) => !url || url.startsWith(BASE)

function watchPage(page, label) {
  page.on('pageerror', (e) => problems.push(`[${label}] pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    if (m.text().startsWith('Failed to load resource')) return // network: tracked below (fixture ids 404 on i.ytimg)
    if (!isOurs(m.location()?.url)) return // e.g. YouTube's player inside the iframe
    problems.push(`[${label}] console.error: ${m.text()} @ ${m.location()?.url ?? ''}`)
  })
  page.on('response', (r) => {
    if (isOurs(r.url()) && r.status() >= 400) problems.push(`[${label}] HTTP ${r.status()} ${r.url()}`)
  })
}

// ---------------------------------------------------------------- in-page audits
const audit = (phone) => {
  const out = { glass: 0, nested: 0, small: [], contrast: [] }
  const vis = (el) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth
  }
  // glass = a visible element with a backdrop-filter
  const glass = [...document.querySelectorAll('body *')].filter((el) => {
    const cs = getComputedStyle(el)
    const bf = cs.backdropFilter || cs.webkitBackdropFilter
    return bf && bf !== 'none' && vis(el)
  })
  out.glass = glass.length
  out.glassList = glass.map((el) => el.id || el.className.toString().split(' ')[0])
  out.nested = glass.filter((el) => glass.some((g) => g !== el && g.contains(el))).length
  if (phone) {
    // touch targets: visible interactive elements under 44 px. A card on touch is one stretched link,
    // so its inner title/channel links are covered by it; chips draw a 44 px ::after hit area.
    const seen = new Map()
    for (const el of document.querySelectorAll('a[href], button, select, input:not([type=hidden]), summary, label.btn')) {
      if (!vis(el) || el.closest('.visually-hidden, .skip-link, [aria-hidden="true"]')) continue
      const card = el.closest('.card')
      if (card && el.matches('.card__link, .card__channel') && getComputedStyle(card.querySelector('.card__link'), '::after').content !== 'none') continue
      const r = el.getBoundingClientRect()
      let w = r.width
      let h = r.height
      const after = getComputedStyle(el, '::after')
      if (after.content !== 'none' && after.position === 'absolute') {
        if ((parseFloat(after.left) || 0) === 0 && (parseFloat(after.top) || 0) === 0 && el.offsetParent) {
          // stretched link (inset 0 on the positioned ancestor): the ancestor is the target
          const pr = el.offsetParent.getBoundingClientRect()
          w = Math.max(w, pr.width)
          h = Math.max(h, pr.height)
        } else {
          w += -2 * (parseFloat(after.left) || 0)
          h += -2 * (parseFloat(after.top) || 0)
        }
      }
      if (w >= 43.5 && h >= 43.5) continue
      const key = el.tagName.toLowerCase() + (el.className ? '.' + el.className.toString().trim().split(/\s+/)[0] : '') + (el.id ? '#' + el.id : '')
      const cur = seen.get(key) ?? { n: 0, w: Math.round(w), h: Math.round(h) }
      cur.n++
      seen.set(key, cur)
    }
    out.small = [...seen.entries()].map(([k, v]) => `${k} ${v.w}x${v.h} ×${v.n}`)
  }
  // contrast of small text (≤ 14 px), background composited up the tree over the page colour
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/)
    if (!m) return null
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
    return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 }
  }
  const lum = ({ r, g, b }) => {
    const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
  }
  const over = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 })
  const pageBg = parse(getComputedStyle(document.body).backgroundColor)
  const bgOf = (el) => {
    const layers = []
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const c = parse(getComputedStyle(n).backgroundColor)
      if (c && c.a > 0) layers.push(c)
      if (c && c.a >= 1) break
    }
    return layers.reverse().reduce((acc, c) => over(c, acc), pageBg)
  }
  const worst = new Map()
  const sel = '.card__meta, .card__sub, .card__channel, .page-head__meta, .page-head__kicker, .section__lede, .tile__count, .channel-row__meta, .channel-line__sub, .site-footer p, .tabbar__label, .about-box__meta, .chip, .sub-strip__orig, .sub-strip__tr, .channel-head__stats, .summary__title, .search-form__input, .rail__label, .local-toolbar__status, .empty'
  for (const el of document.querySelectorAll(sel)) {
    if (!vis(el)) continue
    const cs = getComputedStyle(el)
    if (parseFloat(cs.fontSize) > 14.5 && !el.matches('.page-head__meta, .empty, .sub-strip__orig')) continue
    const fg = parse(cs.color)
    if (!fg) continue
    const bg = bgOf(el)
    const L1 = lum(over(fg, bg))
    const L2 = lum(bg)
    const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05)
    const key = el.className.toString().split(' ')[0] || el.tagName
    if (!worst.has(key) || worst.get(key) > ratio) worst.set(key, ratio)
  }
  out.contrast = [...worst.entries()].filter(([, r]) => r < 4.5).map(([k, r]) => `${k} ${r.toFixed(2)}:1`)
  out.minContrast = Math.min(...worst.values())
  return out
}

// ---------------------------------------------------------------- matrix
for (const engineName of ENGINES) {
  const engine = engineName === 'webkit' ? webkit : chromium
  const browser = await engine.launch()
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const phone = width < 768
      const ctx = await browser.newContext({
        viewport: { width, height: phone ? 844 : 900 },
        deviceScaleFactor: phone ? 2 : 1,
        isMobile: phone,
        hasTouch: phone,
        locale: 'en-US',
        colorScheme: theme,
      })
      for (const [name, path] of PAGES) {
        const label = `${engineName}/${theme}/${name}/${width}`
        const page = await ctx.newPage()
        watchPage(page, label)
        await page.goto(BASE + path, { waitUntil: 'load', timeout: 45_000 }).catch((e) => problems.push(`[${label}] goto: ${e.message}`))
        if (name === 'foryou') await page.waitForSelector('#local-list [data-video-id]', { timeout: 8000 }).catch(() => problems.push(`[${label}] foryou list empty`))
        await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
        await page.waitForTimeout(500)
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
        if (overflow > 0) problems.push(`[${label}] horizontal overflow ${overflow}px`)
        const top = await page.evaluate(audit, phone)
        const base = `${engineName}-${theme}-${name}-${width}`
        await page.screenshot({ path: resolve(OUT, `${base}.png`) })
        // scroll so content passes under the glass layers
        await page.evaluate(() => scrollBy(0, Math.round(innerHeight * 0.55)))
        await page.waitForTimeout(450)
        const scrolled = await page.evaluate(audit, phone)
        await page.screenshot({ path: resolve(OUT, `${base}-scrolled.png`) })
        for (const a of [top, scrolled]) {
          if (a.glass > 3) problems.push(`[${label}] ${a.glass} glass blocks on screen (${a.glassList.join(', ')})`)
          if (a.nested) problems.push(`[${label}] nested glass ×${a.nested}`)
        }
        if (top.small.length || scrolled.small.length) notes.push(`[${label}] < 44 px: ${[...new Set([...top.small, ...scrolled.small])].join('; ')}`)
        const low = [...new Set([...top.contrast, ...scrolled.contrast])]
        if (low.length) problems.push(`[${label}] low contrast: ${low.join('; ')}`)
        notes.push(`[${label}] glass ${top.glass}/${scrolled.glass} (${scrolled.glassList.join(',')}) · min small-text contrast ${Math.min(top.minContrast, scrolled.minContrast).toFixed(2)}:1`)
        await page.close()
      }
      await ctx.close()
    }
  }

  // simulated notch / home indicator (env() cannot be emulated): tab bar and content must clear it
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US' })
  for (const [name, path] of [['home', '/'], ['watch', `/v/${first.video_id}`]]) {
    const page = await ctx.newPage()
    watchPage(page, `${engineName}/safe-area/${name}`)
    await page.goto(BASE + path, { waitUntil: 'load' })
    await page.addStyleTag({ content: ':root{--safe-top:47px;--safe-bottom:34px}' })
    await page.waitForTimeout(400)
    const m = await page.evaluate(() => {
      const bar = document.querySelector('.tabbar').getBoundingClientRect()
      const pad = parseFloat(getComputedStyle(document.querySelector('.page')).paddingBottom)
      const stage = document.querySelector('.watch__stage, .appbar')
      const top = stage ? getComputedStyle(stage, stage.matches('.appbar') ? null : '::before') : null
      return { gapBelowBar: innerHeight - bar.bottom, barH: bar.height, pagePad: pad, topInset: top ? parseFloat(top.paddingTop || top.height) : null }
    })
    if (m.gapBelowBar < 34) problems.push(`[${engineName}/safe-area/${name}] tab bar ${m.gapBelowBar}px above the bottom (< 34 safe area)`)
    if (m.pagePad < m.barH + 34) problems.push(`[${engineName}/safe-area/${name}] content padding ${m.pagePad} < bar + safe area`)
    notes.push(`[${engineName}/safe-area/${name}] bar bottom gap ${m.gapBelowBar}px, bar ${m.barH}px, page padding ${m.pagePad}px, top inset ${m.topInset}px`)
    await page.screenshot({ path: resolve(OUT, `${engineName}-light-${name}-390-safearea.png`) })
    await page.close()
  }
  // a sheet open (More on phone, Filters on search) + help on desktop
  const sheetPage = await ctx.newPage()
  watchPage(sheetPage, `${engineName}/sheet`)
  await sheetPage.goto(BASE + '/', { waitUntil: 'load' })
  await sheetPage.click('.tabbar [data-sheet-open="more-sheet"]')
  await sheetPage.waitForTimeout(500)
  const sheetAudit = await sheetPage.evaluate(audit, true)
  if (sheetAudit.glass > 3 || sheetAudit.nested) problems.push(`[${engineName}/sheet] glass ${sheetAudit.glass}, nested ${sheetAudit.nested}`)
  await sheetPage.screenshot({ path: resolve(OUT, `${engineName}-light-more-sheet-390.png`) })
  await sheetPage.goto(`${BASE}/search?q=${encodeURIComponent(word)}`, { waitUntil: 'load' })
  await sheetPage.click('[data-sheet-open="filter-sheet"]')
  await sheetPage.waitForTimeout(500)
  await sheetPage.screenshot({ path: resolve(OUT, `${engineName}-light-filter-sheet-390.png`) })
  await sheetPage.close()
  await ctx.close()
  const dctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' })
  const dp = await dctx.newPage()
  watchPage(dp, `${engineName}/help`)
  await dp.goto(BASE + '/', { waitUntil: 'load' })
  await dp.keyboard.press('?')
  await dp.waitForTimeout(500)
  await dp.screenshot({ path: resolve(OUT, `${engineName}-light-help-1440.png`) })
  await dctx.close()
  await browser.close()
}

// ---------------------------------------------------------------- client smoke test (Chromium)
const results = {}
if (process.env.SMOKE !== '0') {
  const browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' })
  const page = await ctx.newPage()
  watchPage(page, 'smoke')
  await page.goto(BASE + '/t/P', { waitUntil: 'networkidle' })
  await page.keyboard.press('j')
  await page.keyboard.press('j')
  results.selection = await page.evaluate(() => [...document.querySelectorAll('main [data-nav-item]')].findIndex((el) => el.classList.contains('is-selected')))
  const selectedId = await page.evaluate(() => document.querySelector('.is-selected')?.dataset.videoId)
  await page.keyboard.press('l')
  results.laterPressed = await page.evaluate(() => document.querySelector('.is-selected [data-later]')?.getAttribute('aria-pressed'))
  await page.keyboard.press('/')
  results.slashFocus = await page.evaluate(() => document.activeElement?.id)
  await page.keyboard.press('Escape')
  await page.keyboard.press('?')
  results.helpOpen = await page.evaluate(() => document.getElementById('help-dialog')?.open)
  await page.keyboard.press('Escape')
  await page.goto(BASE + '/later', { waitUntil: 'networkidle' })
  await page.waitForSelector('#local-list [data-video-id]', { timeout: 5000 }).catch(() => {})
  results.laterList = await page.evaluate(() => [...document.querySelectorAll('#local-list [data-video-id]')].map((e) => e.dataset.videoId))
  results.laterMatches = results.laterList.includes(selectedId)
  await page.goto(`${BASE}/v/${first.video_id}`, { waitUntil: 'load' })
  await page.waitForTimeout(1500)
  results.ytApiLoaded = await page.evaluate(() => typeof window.YT?.Player === 'function')
  results.hooks = await page.evaluate(() => ({
    aiPanel: !!document.querySelector('section#ai-panel.ai-panel'),
    aiPanelAfterSummary: document.querySelector('.about-box')?.nextElementSibling?.id === 'ai-panel',
    subLang: [...document.querySelectorAll('#sub-lang option')].map((o) => o.value).join(','),
    subLangSelected: document.querySelector('#sub-lang')?.value,
    stripVideoId: document.getElementById('sub-strip')?.dataset.videoId,
  }))
  // ai.js hooks: ft:translation swaps the second row; window.ftSeek exists. No local video has subtitles yet,
  // so inject one subtitle language into this page's data and mock its subtitle file.
  {
    const id = first.video_id
    const hp = await ctx.newPage()
    watchPage(hp, 'hooks')
    await hp.route(`${BASE}/v/${id}`, async (route) => {
      const res = await route.fetch()
      let html = await res.text()
      html = html.replace('"sub_langs":[]', '"sub_langs":["en"]').replace('"orig":null', '"orig":"en"').replace(/(<section class="transcript" id="transcript") hidden=""/, '$1')
      await route.fulfill({ response: res, body: html })
    })
    await hp.route(`${BASE}/api/subs/${id}/en`, (route) =>
      route.fulfill({ contentType: 'application/json', body: JSON.stringify({ video_id: id, lang: 'en', lines: [0, 1, 2, 3].map((i) => ({ s: i * 2000, d: 1800, t: `line ${i}` })) }) }),
    )
    await hp.route(`${BASE}/api/tr/${id}/zh`, (route) => route.fulfill({ status: 204, body: '' }))
    await hp.goto(`${BASE}/v/${id}`, { waitUntil: 'load' })
    await hp.waitForSelector('.transcript__line', { timeout: 10_000 }).catch(() => {})
    await hp.locator('.transcript__line').nth(1).click()
    const before = await hp.textContent('#sub-tr')
    await hp.evaluate((vid) => document.dispatchEvent(new CustomEvent('ft:translation', { detail: { video_id: vid, lang: 'ja', lines: [0, 1, 2, 3].map((i) => ({ s: i * 2000, d: 1800, t: `行 ${i}` })), source: 'test', partial: false } })), id)
    const after = await hp.evaluate(() => ({ strip: document.getElementById('sub-tr').textContent, stripLang: document.getElementById('sub-tr').lang, rows: document.querySelectorAll('.transcript__tr').length, current: document.querySelector('.transcript__line.is-current')?.dataset.i }))
    await hp.evaluate((vid) => document.dispatchEvent(new CustomEvent('ft:translation', { detail: { video_id: vid, lang: '', lines: null, source: 'off' } })), id)
    const off = await hp.evaluate(() => ({ strip: document.getElementById('sub-tr').textContent, rows: document.querySelectorAll('.transcript__tr').length }))
    results.translationHook = { before, after, off, ftSeek: await hp.evaluate(() => typeof window.ftSeek) }
    await hp.close()
  }
  if (withSubs) {
    await page.waitForSelector('.transcript__line', { timeout: 10_000 }).catch(() => {})
    results.transcriptLines = await page.locator('.transcript__line').count()
    await page.locator('.transcript__line').nth(3).click()
    results.stripOrig = await page.textContent('#sub-orig')
    results.stripTr = await page.textContent('#sub-tr')
    results.currentLine = await page.evaluate(() => document.querySelector('.transcript__line.is-current')?.dataset.i)
  }
  if (noTr) {
    await page.goto(`${BASE}/v/${noTr.video_id}`, { waitUntil: 'load' })
    await page.waitForSelector('.transcript__line', { timeout: 10_000 }).catch(() => {})
    await page.locator('.transcript__line').nth(0).click()
    results.placeholderTr = await page.textContent('#sub-tr')
  }
  await page.goto(BASE + '/history', { waitUntil: 'networkidle' })
  await page.waitForSelector('#local-list [data-video-id]', { timeout: 5000 }).catch(() => {})
  results.history = await page.evaluate(() => [...document.querySelectorAll('#local-list [data-video-id]')].map((e) => e.dataset.videoId))
  await page.goto(BASE + '/foryou', { waitUntil: 'networkidle' })
  await page.waitForSelector('#local-list [data-video-id]', { timeout: 5000 }).catch(() => {})
  results.foryouCount = await page.locator('#local-list [data-video-id]').count()
  results.foryouExcludesWatched = await page.evaluate((id) => !document.querySelector(`#local-list [data-video-id="${id}"]`), first.video_id)
  // rail collapse (cookie) round trip on wide desktop
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(BASE + '/', { waitUntil: 'load' })
  await page.click('[data-rail-toggle]')
  await page.reload({ waitUntil: 'load' })
  results.railCollapsedAfterReload = await page.evaluate(() => document.documentElement.classList.contains('rail-collapsed'))
  await page.click('[data-rail-toggle]')
  await ctx.close()
  await browser.close()
}

console.log(JSON.stringify(results, null, 2))
console.log(notes.join('\n'))
console.log(problems.length ? `PROBLEMS (${problems.length}):\n` + problems.join('\n') : 'no console/page errors, no overflow, glass ≤ 3 and not nested, contrast ok')
