// Page markup rules that are easy to break and hard to see: which pictures load at once, the canonical address, the
// structured data (escaped for the HTML it sits in), and the addresses that answer with a redirect.
// The views import the Worker code base (extensionless imports, JSX), so they are bundled with esbuild (a wrangler
// dependency) into memory first, as src/access/access.test.mjs does. Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const out = await build({
  stdin: {
    contents: [
      "export { thumbLoad, EAGER_CARDS, VideoGrid } from '../views/components.tsx'",
      "export { SearchPage } from '../views/search.tsx'",
      "export { parseSearchMode } from '../search/logic.ts'",
      "export { THUMB_SIZES } from './format.ts'",
      "export { canonicalUrl, channelCanonical, channelLd, channelShareImage, entityLd, jsonLdText, shortLd, videoCanonical, videoLd, breadcrumbLd, homeLd, isoDuration, videoShareImage } from './seo.ts'",
      "export { keptSearch } from './edge-key.ts'",
      "export { trailingSlash } from './paths.ts'",
      "export { Layout } from '../views/layout.tsx'",
      "export { askStrings } from '../ai/page.tsx'",
      "export { LANGS } from '../i18n/langs.ts'",
      "export { Hono } from 'hono'",
      "export { AboutPage, PrivacyPage, TermsPage } from '../views/pages.tsx'",
      "export { makeT, WITH_STRINGS } from '../i18n/index.ts'",
      "export { CONTACT_EMAIL, OPERATOR_NAME } from './contact.ts'",
    ].join('\n'),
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

const t = (k, vars) => (vars ? `${k}:${JSON.stringify(vars)}` : k)
const card = (i) => ({
  video_id: `vid${String(i).padStart(8, '0')}`,
  title: `Video ${i}`,
  published_at: '2026-11-01T00:00:00Z',
  duration_sec: 600,
  tier: 'K',
  content_type: 'runway',
  channel_id: `UC${'a'.repeat(22)}`,
  channel_name: 'A channel',
  channel_handle: '@a',
  channel_thumbnail: null,
  live_status: null,
  is_short: 0,
})
const imgs = async (el) => [...String(await el.toString()).matchAll(/<img src="https:\/\/i\.ytimg\.com[^>]*>/g)].map((m) => m[0])

test('eager / lazy: the first row of the page\'s first grid loads at once, its first picture first; the rest waits', async () => {
  assert.equal(M.EAGER_CARDS, 3)
  assert.deepEqual([0, 1, 2, 3, 9].map((i) => M.thumbLoad(true, i)), ['first', 'eager', 'eager', undefined, undefined])
  // a first row in view beside the page's main picture (related videos): at once, none of them first
  assert.deepEqual([0, 1, 2, 3].map((i) => M.thumbLoad('row', i)), ['eager', 'eager', 'eager', undefined])
  // any other grid: every picture lazy
  assert.deepEqual([0, 1].map((i) => M.thumbLoad(undefined, i)), [undefined, undefined])
  assert.deepEqual([0, 1].map((i) => M.thumbLoad(false, i)), [undefined, undefined])

  const videos = Array.from({ length: 6 }, (_, i) => card(i))
  const lead = await imgs(M.VideoGrid({ videos, lang: 'en', t, lead: true }))
  assert.equal(lead.length, 6)
  assert.match(lead[0], /loading="eager"/)
  assert.match(lead[0], /fetchpriority="high"/)
  for (const x of lead.slice(1, 3)) {
    assert.match(x, /loading="eager"/)
    assert.doesNotMatch(x, /fetchpriority/)
  }
  for (const x of lead.slice(3)) assert.match(x, /loading="lazy"/)
  // exactly one picture on the page asks to come first
  assert.equal(lead.filter((x) => x.includes('fetchpriority="high"')).length, 1)

  const row = await imgs(M.VideoGrid({ videos, lang: 'en', t, compact: true, lead: 'row' }))
  assert.equal(row.filter((x) => x.includes('loading="eager"')).length, 3)
  assert.equal(row.filter((x) => x.includes('fetchpriority')).length, 0)

  const plain = await imgs(M.VideoGrid({ videos, lang: 'en', t }))
  assert.ok(plain.every((x) => x.includes('loading="lazy"') && !x.includes('fetchpriority')))
})

test('search page: "Nothing in the library" waits for the late results when they are on their way; shown at once otherwise, never beside results', async () => {
  const q = 'show me the best runway shows from paris fashion week this year please'
  const page = (o) =>
    String(
      M.SearchPage({
        lang: 'en', t, q, page: 1, limit: 24, base: '/search', mode: M.parseSearchMode({}), videos: [], shorts: [], channels: [], entity: null, about: null, topics: [],
        question: true, asks: [], thin: false, late: false, covers: {}, tierCounts: {}, ...o,
      }),
    )
  const emptyDiv = (html) => /<div class="sr-empty"[^>]*>/.exec(html)?.[0] ?? null
  // the vector branch was late (the page could not wait longer): the line is hidden, search.js shows it if no late card comes
  const late = page({ late: true })
  assert.equal(emptyDiv(late), '<div class="sr-empty" hidden="" data-late-empty="">')
  assert.match(late, /id="search-late"/)
  // nothing found and nothing on its way: the line at once, as before
  assert.equal(emptyDiv(page({})), '<div class="sr-empty">')
  // results on the page (the vector hits the page waited for): no line, no late block
  const found = page({ videos: [card(1), card(2), card(3), card(4)] })
  assert.equal(emptyDiv(found), null)
  assert.doesNotMatch(found, /search\.empty/)
  assert.doesNotMatch(found, /id="search-late"/)
})

test('card pictures: YouTube\'s WebP copies in a srcset of the two 16:9 sizes, with the sizes of the grid they sit in', async () => {
  const videos = [card(1)]
  const one = async (o) => (await imgs(M.VideoGrid({ videos, lang: 'en', t, ...o })))[0]
  const v = videos[0].video_id
  for (const [o, sizes] of [
    [{}, M.THUMB_SIZES.grid],
    [{ shelf: true }, M.THUMB_SIZES.grid],
    [{ list: true }, M.THUMB_SIZES.list],
    [{ compact: true }, M.THUMB_SIZES.compact],
  ]) {
    const x = await one(o)
    assert.match(x, new RegExp(`src="https://i\\.ytimg\\.com/vi_webp/${v}/hq720\\.webp"`))
    assert.ok(x.includes(`srcset="https://i.ytimg.com/vi_webp/${v}/mqdefault.webp 320w, https://i.ytimg.com/vi_webp/${v}/hq720.webp 1280w"`), x)
    assert.ok(x.includes(`sizes="${sizes}"`), JSON.stringify(o))
  }
  // the related column is 168 px from 768 px: a 1x screen there takes mqdefault; phones are drawn full width
  assert.equal(M.THUMB_SIZES.compact, '(max-width: 767.98px) 100vw, 168px')
})

test('canonical: a Short opened at /v/<id> names its Shorts page; other videos their watch page', () => {
  const O = 'https://fashiontube.org'
  assert.equal(M.videoCanonical(O, 'c9u-b7KUTGk', 1), `${O}/shorts/c9u-b7KUTGk`)
  assert.equal(M.videoCanonical(O, 'Kfqu50DC7hc', 0), `${O}/v/Kfqu50DC7hc`)
  assert.equal(M.videoCanonical(O, 'Kfqu50DC7hc', null), `${O}/v/Kfqu50DC7hc`)
})

test('the Ask page title names FashionTube in every language, so the tab shows it once (docTitle, no " · FashionTube")', () => {
  for (const { code } of M.LANGS) assert.match(M.askStrings(code).title, /FashionTube/, code)
})

test('a Short’s page carries a VideoObject and breadcrumbs, about the Short its address names', () => {
  const O = 'https://fashiontube.org'
  const [v, b] = M.shortLd(O, {
    video_id: 'c9u-b7KUTGk', title: 'The Bunny Knot Shoulder Bag in Action', published_at: '2026-11-20T15:00:00Z', duration_sec: 31,
    thumbnail: 'https://i.ytimg.com/vi/c9u-b7KUTGk/maxresdefault.jpg', channel_name: 'Tory Burch', channel_handle: '@ToryBurch', channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa',
  })
  assert.equal(v['@type'], 'VideoObject')
  assert.equal(v.url, `${O}/shorts/c9u-b7KUTGk`)
  assert.equal(v.embedUrl, 'https://www.youtube.com/embed/c9u-b7KUTGk')
  assert.equal(v.duration, 'PT31S')
  assert.equal(v.uploadDate, '2026-11-20T15:00:00Z')
  assert.equal(v.description, v.name, 'no description on a card: the title stands in')
  assert.deepEqual(v.thumbnailUrl, ['https://i.ytimg.com/vi/c9u-b7KUTGk/maxresdefault.jpg', 'https://i.ytimg.com/vi/c9u-b7KUTGk/hqdefault.jpg'])
  assert.equal(v.author.url, `${O}/c/@ToryBurch`)
  assert.deepEqual(b.itemListElement.map((x) => x.item), [`${O}/`, `${O}/c/@ToryBurch`, `${O}/shorts/c9u-b7KUTGk`])
  const [v2] = M.shortLd(O, { video_id: 'c9u-b7KUTGk', title: null, published_at: null, duration_sec: null, channel_name: null, channel_handle: null, channel_id: 'UCaaaaaaaaaaaaaaaaaaaaaa' })
  assert.equal(v2.name, 'c9u-b7KUTGk')
  assert.ok(!('author' in v2) && !('uploadDate' in v2))
})

test('channel and name pages: past the last page the canonical names the last one (the route passes the kept parameters)', () => {
  const O = 'https://fashiontube.org'
  const at = (path, qs) => path + M.keptSearch(path, new URLSearchParams(qs))
  assert.equal(M.channelCanonical(O, at('/c/@celine', 'page=400'), '@celine'), `${O}/c/@celine?page=100`)
  assert.equal(M.channelCanonical(O, at('/c/@celine', 'page=4000&utm_source=x'), '@celine'), `${O}/c/@celine?page=100`)
  assert.equal(M.channelCanonical(O, at('/c/@celine', 'page=3&tab=shorts'), '@celine'), `${O}/c/@celine?tab=shorts&page=3`)
  assert.equal(M.canonicalUrl(O, at('/e/dior', 'page=400')), `${O}/e/dior?page=50`)
})

test('channel and name pages: structured data and link-preview pictures from the data the page has', () => {
  const O = 'https://fashiontube.org'
  const pic = 'https://yt3.ggpht.com/Zlkd252-VWeaGl3VdfwCIcGlm3PTK-HhoJIaK=s800-c-k-c0x00ffffff-no-rj'
  assert.deepEqual(M.channelShareImage(pic.replace('=s800', '=s88'), 'Dior'), { url: pic, width: 800, height: 800, alt: 'Dior' })
  assert.equal(M.channelShareImage('https://example.com/a.png'), undefined)
  assert.equal(M.channelShareImage(null), undefined)
  const [page, crumbs] = M.channelLd(O, `${O}/c/@Dior`, { name: 'Christian Dior', description: 'Christian Dior · 2,100 videos', image: pic, youtube: 'https://www.youtube.com/@Dior' })
  assert.equal(page['@type'], 'CollectionPage')
  assert.equal(page.url, `${O}/c/@Dior`)
  assert.equal(page.relatedLink, 'https://www.youtube.com/@Dior')
  assert.equal(page.image, pic)
  assert.deepEqual(crumbs.itemListElement.map((x) => x.item), [`${O}/`, `${O}/c/@Dior`])
  const about = (type) => M.entityLd(O, `${O}/e/x`, { name: 'X', type })[0].about['@type']
  assert.deepEqual(['house', 'designer', 'person', 'season', 'event'].map(about), ['Brand', 'Person', 'Person', 'Thing', 'Thing'])
  // every "<" escaped in the head, as for the other pages
  assert.doesNotMatch(M.jsonLdText(M.entityLd(O, `${O}/e/x`, { name: '</script><b>', type: 'style' })), /<\/script/)
})

test('canonical: a channel opened by its id names its @handle address, with the page parameters it reads', () => {
  const O = 'https://fashiontube.org'
  const id = 'UC3T5fmgL4Kvk3kG1kF6JFeA'
  assert.equal(M.channelCanonical(O, `/c/${id}`, '@FFChannel_Official'), `${O}/c/@FFChannel_Official`)
  assert.equal(M.channelCanonical(O, `/c/${id}?page=2&utm_source=x&tab=shorts`, '@FFChannel_Official'), `${O}/c/@FFChannel_Official?tab=shorts&page=2`)
  assert.equal(M.channelCanonical(O, '/c/@CHANEL?lang=ja', '@CHANEL'), `${O}/c/@CHANEL`)
  // a handle in another script: encoded as the page's links encode it (components.tsx channelHref)
  assert.equal(M.channelCanonical(O, '/c/UCaaaaaaaaaaaaaaaaaaaaaa', '@박술녀한복-u8r'), `${O}/c/@%EB%B0%95%EC%88%A0%EB%85%80%ED%95%9C%EB%B3%B5-u8r`)
  // no handle: the id is the address
  assert.equal(M.channelCanonical(O, `/c/${id}?page=3`, null), `${O}/c/${id}?page=3`)
})

test('canonical: origin + path + only the parameters that change the content, in a fixed order', () => {
  const O = 'https://fashiontube.org'
  const c = (here) => M.canonicalUrl(O, here)
  assert.equal(c('/'), `${O}/`)
  assert.equal(c('/?lang=fr&utm_source=x'), `${O}/`)
  assert.equal(c('/v/Kfqu50DC7hc?t=30&lang=ja'), `${O}/v/Kfqu50DC7hc`)
  assert.equal(c('/shorts/wkkld2c0ASw?c=UCaaaaaaaaaaaaaaaaaaaaaa'), `${O}/shorts/wkkld2c0ASw`)
  // search: the query and the filters that change the list; defaults and unknown values dropped; tier upper-cased
  assert.equal(c('/search?lang=fr&q=dior&sort=relevance&date=any&len=any&page=1'), `${O}/search?q=dior`)
  assert.equal(c('/search?page=3&len=over20&date=month&sort=new&tier=k&q=chanel+couture&ref=x'), `${O}/search?q=chanel+couture&tier=K&sort=new&date=month&len=over20&page=3`)
  assert.equal(c('/search?q=a&sort=views&date=decade&len=long&page=0'), `${O}/search?q=a`)
  assert.equal(c('/search'), `${O}/search`)
  // tier, shelf, channel, name pages: their own switches only
  assert.equal(c('/t/P?view=videos&page=2&utm_source=x'), `${O}/t/P?page=2`)
  assert.equal(c('/t/P?view=channels'), `${O}/t/P?view=channels`)
  assert.equal(c('/s/runway?page=4&q=x'), `${O}/s/runway?page=4`)
  assert.equal(c('/c/@Dior?tab=videos&page=1'), `${O}/c/@Dior`)
  assert.equal(c('/c/@Dior?tab=shorts&page=2'), `${O}/c/@Dior?tab=shorts&page=2`)
  assert.equal(c('/e/chanel?sort=top&fmt=runway&type=house&x=1'), `${O}/e/chanel?type=house&fmt=runway`)
  assert.equal(c('/e/chanel?sort=new'), `${O}/e/chanel?sort=new`)
  // pages without parameters of their own keep none
  assert.equal(c('/about?q=x&page=2'), `${O}/about`)
  assert.equal(c('/ask?q=who'), `${O}/ask`)
})

test('JSON-LD: escaped for the HTML it sits in, valid JSON, the values the page shows', async () => {
  const evil = 'Dior </script><script>alert(1)</script> <!-- \u2028 & "quotes"'
  const video = M.videoLd({
    url: 'https://fashiontube.org/v/Kfqu50DC7hc',
    id: 'Kfqu50DC7hc',
    title: evil,
    description: evil,
    published: '2026-10-07T15:00:00Z',
    durationSec: 4168,
    thumbnails: ['https://i.ytimg.com/vi/Kfqu50DC7hc/maxresdefault.jpg', 'https://i.ytimg.com/vi/Kfqu50DC7hc/hqdefault.jpg'],
    channel: { name: evil, url: 'https://fashiontube.org/c/@x' },
  })
  const crumbs = M.breadcrumbLd([{ name: 'FashionTube', url: 'https://fashiontube.org/' }, { name: evil, url: 'https://fashiontube.org/v/Kfqu50DC7hc' }])
  const text = M.jsonLdText([video, crumbs])
  assert.doesNotMatch(text, /<\/script/i)
  assert.doesNotMatch(text, /<!--/)
  assert.doesNotMatch(text, /</)
  assert.doesNotMatch(text, /\u2028/)
  const back = JSON.parse(text)
  assert.equal(back['@context'], 'https://schema.org')
  const [v, b] = back['@graph']
  assert.equal(v['@type'], 'VideoObject')
  assert.equal(v.name, evil)
  assert.equal(v.duration, 'PT1H9M28S')
  assert.equal(v.uploadDate, '2026-10-07T15:00:00Z')
  assert.equal(v.embedUrl, 'https://www.youtube.com/embed/Kfqu50DC7hc')
  assert.equal(v.author.name, evil)
  assert.equal(v.thumbnailUrl.length, 2)
  assert.deepEqual(b.itemListElement.map((x) => x.position), [1, 2])

  // in the page: one data block in the head, the title stays text, the canonical address without ?lang=
  const html = String(
    await M.Layout({ lang: 'en', dir: 'ltr', t, page: 'watch', title: evil, origin: 'https://fashiontube.org', here: '/v/Kfqu50DC7hc?lang=en', jsonLd: [video], children: 'x' }).toString(),
  )
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  assert.equal(blocks.length, 1)
  assert.equal(JSON.parse(blocks[0][1])['@graph'][0].name, evil)
  assert.ok(html.indexOf(blocks[0][0]) < html.indexOf('</head>'))
  assert.match(html, /<link rel="canonical" href="https:\/\/fashiontube\.org\/v\/Kfqu50DC7hc"\/>/)
  assert.ok(!html.includes('<script>alert(1)'))
  // an error page has none
  const err = String(await M.Layout({ lang: 'en', dir: 'ltr', t, page: 'notfound', origin: 'https://fashiontube.org', here: '/nope', canonical: false, children: 'x' }).toString())
  assert.doesNotMatch(err, /rel="canonical"/)

  // the home page's site search
  const home = JSON.parse(M.jsonLdText(M.homeLd('https://fashiontube.org', 'd', 'hello@fashiontube.org')))['@graph']
  assert.deepEqual(home.map((n) => n['@type']), ['WebSite', 'Organization'])
  assert.equal(home[0].potentialAction.target.urlTemplate, 'https://fashiontube.org/search?q={search_term_string}')

  assert.equal(M.isoDuration(59), 'PT59S')
  assert.equal(M.isoDuration(3600), 'PT1H')
  assert.equal(M.isoDuration(0), undefined)
  assert.equal(M.isoDuration(null), undefined)
})

test("share image: the stored thumbnail only when it is one of YouTube's own files for this video; else hqdefault", () => {
  const id = 'Kfqu50DC7hc'
  assert.deepEqual(M.videoShareImage(id, `https://i.ytimg.com/vi/${id}/maxresdefault.jpg?v=6ac696d7`, 'T'), { url: `https://i.ytimg.com/vi/${id}/maxresdefault.jpg?v=6ac696d7`, width: 1280, height: 720, alt: 'T' })
  assert.deepEqual(M.videoShareImage(id, `https://i.ytimg.com/vi/${id}/sddefault.jpg`), { url: `https://i.ytimg.com/vi/${id}/sddefault.jpg`, width: 640, height: 480, alt: undefined })
  for (const stored of [null, '', 'https://i.ytimg.com/vi/OTHERVIDEO1/maxresdefault.jpg', `https://example.com/vi/${id}/maxresdefault.jpg`, `https://i.ytimg.com/vi/${id}/hq720.jpg`]) {
    assert.deepEqual(M.videoShareImage(id, stored), { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, width: 480, height: 360, alt: undefined }, String(stored))
  }
})

test('redirects: a trailing slash answers 301 without it (query kept, same host), GET and HEAD only', async () => {
  const app = new M.Hono()
  app.use('*', M.trailingSlash)
  app.all('*', (c) => c.text('page'))
  const go = (path, method = 'GET') => app.request(`https://fashiontube.org${path}`, { method })
  for (const [from, to] of [
    ['/about/', 'https://fashiontube.org/about'],
    ['/t/P/?page=2', 'https://fashiontube.org/t/P?page=2'],
    ['/search/?q=dior', 'https://fashiontube.org/search?q=dior'],
    ['/v/Kfqu50DC7hc//', 'https://fashiontube.org/v/Kfqu50DC7hc'],
    // never to another site
    ['//evil.example/', 'https://fashiontube.org/evil.example'],
  ]) {
    const r = await go(from)
    assert.equal(r.status, 301, from)
    assert.equal(r.headers.get('location'), to, from)
  }
  assert.equal((await go('/about/', 'HEAD')).status, 301)
  for (const path of ['/', '/about', '/search?q=a/']) assert.equal((await go(path)).status, 200, path)
  assert.equal((await go('/mcp/', 'POST')).status, 200)
})

test('/favicon.ico is an icon file in public/ (served before the Worker)', async () => {
  const { readFileSync } = await import('node:fs')
  const ico = readFileSync(new URL('../../public/favicon.ico', import.meta.url))
  assert.equal(ico.readUInt16LE(0), 0)
  assert.equal(ico.readUInt16LE(2), 1) // an icon
  assert.ok(ico.readUInt16LE(4) >= 1)
  const headers = readFileSync(new URL('../../public/_headers', import.meta.url), 'utf8')
  assert.match(headers, /\/favicon\.ico\n\s+Content-Type: image\/x-icon/)
})

test('Privacy and Terms say who runs FashionTube (OPERATOR_NAME, the name LICENSE carries) and how to write to us, in every language', async () => {
  const { readFileSync } = await import('node:fs')
  const licence = readFileSync(new URL('../../../LICENSE', import.meta.url), 'utf8')
  assert.ok(licence.includes(`Copyright (c) 2026 ${M.OPERATOR_NAME}`))
  for (const lang of M.WITH_STRINGS) {
    const tl = M.makeT(lang)
    const who = tl('legal.operator', { operator: M.OPERATOR_NAME })
    assert.ok(who.includes(M.OPERATOR_NAME) && !/[{}]/.test(who), lang)
    for (const Page of [M.PrivacyPage, M.TermsPage]) {
      const html = String(await Page({ t: tl, lang }).toString())
      // the contact section: who runs the site, then the address
      const head = `<section><h2>${tl('legal.contact.h')}</h2>`
      assert.equal(html.split(head).length, 2, `${lang}: one contact section`)
      const section = html.slice(html.indexOf(head) + head.length, html.indexOf('</section>', html.indexOf(head)))
      assert.ok(section.startsWith(`<p>${who}</p><p>`), `${lang}: ${section}`)
      assert.ok(section.includes(`<a href="mailto:${M.CONTACT_EMAIL}">`), lang)
    }
  }
  const en = String(await M.TermsPage({ t: M.makeT('en'), lang: 'en' }).toString())
  assert.ok(en.includes('<p>FashionTube is operated by THiNK UNIVERSE.</p><p>Write to us at <a href="mailto:hello@fashiontube.org">hello@fashiontube.org</a>.</p>'))
})

test('Privacy: YouTube data is refreshed or deleted within 30 days and a removed video leaves the site; what we made of it is kept, not shown', async () => {
  const html = String(await M.PrivacyPage({ t: M.makeT('en'), lang: 'en' }).toString())
  assert.ok(html.includes('We store this information to run the site, and refresh it or delete it within 30 days. When a video is deleted or made private on YouTube, it leaves the site. The labels and search vectors we made for it ourselves are kept privately and never shown.'))
  for (const lang of M.WITH_STRINGS) assert.match(M.makeT(lang)('privacy.yt.p1'), /30/, lang)
})

test('agent access off (AGENT_ACCESS): About and Terms leave it out in every language, Terms say it is paused and keep the bulk-copy rule; on: as before', async () => {
  const { readFileSync } = await import('node:fs')
  // the words each language uses for the access (its .noagents strings must not use them, but for Terms' paused line)
  const named = /\/agents|agent|MCP|エージェント|에이전트|agente|Agent|وكلاء|وكيل/
  const meta = { videos_total: '1245981', channels: '3874' }
  for (const lang of M.WITH_STRINGS) {
    const tl = M.makeT(lang)
    const dict = JSON.parse(readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url), 'utf8'))
    for (const k of ['about.intro', 'about.use.p', 'about.free.p', 'terms.intro', 'desc.terms', 'terms.api.p']) assert.equal(typeof dict[`${k}.noagents`], 'string', `${lang} ${k}.noagents`)
    const aboutOn = String(await M.AboutPage({ t: tl, lang, meta }).toString())
    const aboutOff = String(await M.AboutPage({ t: tl, lang, meta, agents: false }).toString())
    assert.equal(String(await M.AboutPage({ t: tl, lang, meta, agents: true }).toString()), aboutOn, `${lang}: on = the page as before`)
    assert.ok(aboutOn.includes('href="/agents"'), `${lang}: on, About links the steps`)
    assert.doesNotMatch(aboutOff, named, `${lang}: About off names no access`)
    const termsOn = String(await M.TermsPage({ t: tl, lang }).toString())
    const termsOff = String(await M.TermsPage({ t: tl, lang, agents: false }).toString())
    assert.equal(String(await M.TermsPage({ t: tl, lang, agents: true }).toString()), termsOn, `${lang}: on = the page as before`)
    assert.ok(termsOn.includes('href="/agents"'))
    assert.ok(!termsOff.includes('href="/agents"'), `${lang}: Terms off link no steps`)
    assert.ok(termsOff.includes(tl('terms.intro.noagents')) && !termsOff.includes(tl('terms.intro')), lang)
    // the section stays under its heading: the access is paused, and copying the library in bulk is still not allowed
    assert.ok(termsOff.includes(`<h2>${tl('terms.api.h')}</h2><p>${tl('terms.api.p.noagents')}</p>`), lang)
    assert.doesNotMatch(tl('terms.intro.noagents') + tl('desc.terms.noagents'), named, lang)
  }
  assert.match(M.makeT('en')('terms.api.p.noagents'), /^Access for AI agents, through the MCP server and the JSON API, is paused for now\. Do not use the website to copy the library in bulk/)
})
