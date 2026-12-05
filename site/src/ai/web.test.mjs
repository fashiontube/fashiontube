// Checks for src/ai/web.ts (live web answers through DeepSeek; no framework). Run: node src/ai/web.test.mjs
// (Node 22.6+ strips types). No network: the DeepSeek API is a fake fetch serving web.fixture.json, two trimmed real
// responses recorded 2026-11-15 (a search and a pasted-link read).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cdnOrigin, dateOf, extractOgImage, httpsUrl, orderSources, publisherOf, registrable, titleSite } from './sources.ts'
import { fetchOgImage, ogImages, ogKey } from './og.ts'
import {
  cleanTitle,
  cleanUrl,
  cleanWebText,
  etDayOf,
  insertMarks,
  mockWebAnswer,
  parseWebResponse,
  siteOf,
  urlsIn,
  WEB_MAX_SOURCES,
  webAnswer,
  webCapKey,
  webCostUsd,
  webHook,
  webSystemPrompt,
} from './web.ts'

const FX = JSON.parse(readFileSync(new URL('./web.fixture.json', import.meta.url), 'utf8'))

let n = 0
const test = async (name, fn) => {
  await fn()
  n++
  console.log('ok', name)
}
// the module logs one JSON line per call; keep them out of the test output
const realLog = console.log
const quiet = async (fn) => {
  console.log = () => {}
  try {
    return await fn()
  } finally {
    console.log = realLog
  }
}

const NOW = Date.parse('2026-11-15T15:00:00Z')
const DAY = etDayOf(NOW)
const kv = (init = {}) => {
  const m = new Map(Object.entries(init))
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v) }
}
const fakeFetch = (resp, calls, status = 200) => async (url, init) => {
  calls.push({ url, init, body: JSON.parse(init.body) })
  return { ok: status === 200, status, json: async () => resp, text: async () => JSON.stringify(resp) }
}

// ---------------------------------------------------------------- parsing a recorded response

await test('parse: recorded search response (text, marks, cards preferred-first, usage)', () => {
  const p = parseWebResponse(FX.search, NOW)
  assert.equal(p.text, "Matthieu Blazy is Chanel's creative director. The latest show was the Cruise 2026/27 presentation in Sydney on November 5, 2026.")
  assert.equal(p.searches, 3)
  assert.equal(p.fetches, 0)
  assert.equal(p.inTokens, 7549)
  assert.equal(p.outTokens, 59)
  // 6 annotations, one URL cited twice -> 5 sources; preferred outlets first (stable), DSCENE last; letters in that order
  assert.deepEqual(
    p.sources.map((s) => `${s.letter} ${s.url}`),
    [
      'A https://businessoffashion-businessoffashion-prod.web.arc-cdn.net/podcasts/luxury/the-verdict-on-luxury-fashions-designer-reset/',
      'B https://pressroom.chanel.com/en/fashion/presskit/the-chanel-cruise-2026-27-show-in-sydney/',
      'C https://pressroom.chanel.com/en/fashion/presskit/cruise-2026-27-show/the-show/decor/',
      'D https://www.elle.com.au/fashion/chanel-cruise-2026-sydney-details/', // "#1" stripped
      'E https://www.designscene.net/2026/11/chanel-cruise-2027-sydney.html',
    ],
  )
  const by = Object.fromEntries(p.sources.map((s) => [new URL(s.url).hostname, s]))
  assert.equal(by['pressroom.chanel.com'].site, 'Chanel') // a house's press room
  assert.equal(by['www.elle.com.au'].site, 'ELLE Australia')
  assert.equal(by['www.designscene.net'].site, 'DSCENE') // the outlet map, not "DSCENE MAGAZINE" or the host
  assert.equal(by['businessoffashion-businessoffashion-prod.web.arc-cdn.net'].site, 'The Business of Fashion') // CDN host read back to its publisher
  assert.equal(by['www.elle.com.au'].title, "Everything You Need To Know About Chanel's Cruise 2026/27 Replica Show In Sydney") // "- Skip to content" dropped
  assert.equal(by['www.designscene.net'].date, '2026-11-05') // published_at of the search result
  assert.equal(by['pressroom.chanel.com'].date, undefined)
  assert.equal(p.sources.filter((s) => s.pref).length, 4)
  // marks where the annotations end, letters of the cards (sorted, deduped); the plain text stays plain
  assert.equal(p.marked, "Matthieu Blazy is Chanel's creative director [w:A][w:B][w:C]. The latest show was the Cruise 2026/27 presentation in Sydney on November 5, 2026 [w:B][w:D][w:E].")
  assert.deepEqual(p.queries, ['Who is the creative director of Chanel in 2026?', 'Chanel latest show 2026 collection calendar site:chanel.com', 'Chanel fashion show November 2026'])
})

await test('parse: recorded pasted-link read (the page is the first source, every paragraph marked A)', () => {
  const p = parseWebResponse(FX.read, NOW)
  assert.match(p.text, /^Chanel staged its first Australian runway show on November 5, 2026/)
  assert.equal(p.searches, 0)
  assert.equal(p.fetches, 1)
  assert.deepEqual(p.sources, [{ url: 'https://www.designscene.net/2026/11/chanel-cruise-2027-sydney.html', title: 'Chanel Makes Its Australian Runway Debut in Sydney', site: 'DSCENE', date: '2026-11-06', letter: 'A' }])
  assert.match(p.marked, /who performed\. \[w:A\]$/)
})

await test('sources: dedupe by cleaned URL, tracking removed, at most 6, search results only when nothing is cited', () => {
  const ann = (url, title = 'T') => ({ type: 'url_citation', url_citation: { url, title, start_index: 0, end_index: 1 } })
  const many = {
    choices: [
      {
        message: {
          content: 'x',
          annotations: [
            ann('https://a.com/1#1'),
            ann('https://a.com/1?utm_source=x'),
            ann('https://a.com/1'),
            ann('javascript:alert(1)'),
            ann('https://b.com/2'),
            ann('https://c.com/3?id=7&fbclid=zz'),
            ann('https://d.com/4'),
            ann('https://e.com/5'),
            ann('https://f.com/6'),
            ann('https://g.com/7'),
          ],
        },
      },
    ],
  }
  const p = parseWebResponse(many)
  assert.equal(p.sources.length, WEB_MAX_SOURCES)
  assert.deepEqual(
    p.sources.map((s) => s.url),
    ['https://a.com/1', 'https://b.com/2', 'https://c.com/3?id=7', 'https://d.com/4', 'https://e.com/5', 'https://f.com/6'],
  )
  // no annotations: fall back to the search results (with their site names), billed searches counted from the queries
  const bare = { choices: [{ message: { content: 'y', server_tool_calls: [{ calls: [{ type: 'deepseek_web_search', action: { type: 'search', queries: ['a', 'b'] }, sources: [{ url: 'https://www.vogue.com/x', title: 'Vogue X', site_name: 'Vogue' }] }] }] } }] }
  const q = parseWebResponse(bare)
  assert.deepEqual(q.sources, [{ url: 'https://www.vogue.com/x', title: 'Vogue X', site: 'Vogue', pref: true, letter: 'A' }])
  assert.equal(q.searches, 2)
  assert.equal(q.inTokens, 0)
  // nothing usable
  // uncited fallback: at most 4; a title that is just the site name keeps the host as the site
  const res = Array.from({ length: 7 }, (_, i) => ({ url: i ? `https://s${i}.com/p` : 'https://jingdaily.com/p', title: i ? `Page ${i}` : 'Jing Daily', site_name: i ? '' : 'Jing Daily' }))
  const fb = parseWebResponse({ choices: [{ message: { content: 'z', server_tool_calls: [{ calls: [{ type: 'deepseek_web_search', sources: res }] }] } }] })
  assert.equal(fb.sources.length, 4)
  assert.deepEqual(fb.sources[0], { url: 'https://jingdaily.com/p', title: 'Jing Daily', site: 'Jing Daily', letter: 'A' })
  assert.deepEqual(parseWebResponse(null), { text: '', marked: '', sources: [], queries: [], searches: 0, fetches: 0, inTokens: 0, outTokens: 0 })
  // blocked outlets go unless nothing else is left; raw IP hosts never show
  const ann2 = (url, title = 'T') => ({ type: 'url_citation', url_citation: { url, title, start_index: 0, end_index: 1 } })
  const mixed = parseWebResponse({ choices: [{ message: { content: 'x', annotations: [ann2('https://baike.baidu.com/item/x'), ann2('https://www.sohu.com/a/1'), ann2('http://203.0.113.9/news', 'Runway news | Vogue'), ann2('https://www.gq.com/story/y'), ann2('https://some-blog.net/z')] } }] })
  assert.deepEqual(mixed.sources.map((s) => `${s.letter} ${s.site}`), ['A GQ', 'B Vogue', 'C some-blog.net']) // IP host shown under the title's site name
  const onlyBlocked = parseWebResponse({ choices: [{ message: { content: 'x', annotations: [ann2('https://baike.baidu.com/item/x')] } }] })
  assert.equal(onlyBlocked.sources.length, 1)
})

await test('urls and text: cleanUrl, urlsIn, siteOf, cleanWebText', () => {
  assert.equal(cleanUrl('https://x.com/a?utm_source=y&id=2#frag'), 'https://x.com/a?id=2')
  assert.equal(cleanUrl('https://x.com/a?utm_medium=y'), 'https://x.com/a')
  assert.equal(cleanUrl('javascript:alert(1)'), null)
  assert.equal(cleanUrl('https://user:pw@x.com/'), null)
  assert.equal(cleanUrl('https://localhost/'), null)
  assert.equal(cleanUrl(42), null)
  assert.deepEqual(urlsIn('读一下 https://www.vogue.com/article/x。然后推荐视频'), ['https://www.vogue.com/article/x'])
  assert.deepEqual(urlsIn('see (https://a.com/b.html), and https://a.com/b.html#top'), ['https://a.com/b.html'])
  assert.equal(siteOf('https://www.wwd.com/x', 'WWD'), 'WWD')
  assert.equal(siteOf('https://www2.example.org/x', ''), 'example.org')
  assert.equal(cleanUrl('https://www.straitstimes.com/life/style/x?ref=latest-headlines'), 'https://www.straitstimes.com/life/style/x')
  assert.equal(cleanTitle('Chanel is all about joy as Blazy celebrates year at helm - Chanel is all about joy as Blazy celebrates year at hel…', 'https://a.com/'), 'Chanel is all about joy as Blazy celebrates year at helm')
  assert.equal(cleanTitle('Dior - Dior Homme', 'https://a.com/'), 'Dior - Dior Homme')
  assert.equal(cleanTitle('', 'https://www.vogue.com/x'), 'vogue.com')
  // no title: the path read as words, else the publisher; never a CDN host
  assert.equal(cleanTitle('', 'https://businessoffashion-businessoffashion-prod.web.arc-cdn.net/podcasts/luxury/the-verdict-on-luxury-fashions-designer-reset/', 'The Business of Fashion'), 'The verdict on luxury fashions designer reset')
  assert.equal(cleanTitle('', 'https://businessoffashion-businessoffashion-prod.web.arc-cdn.net/x/123456', 'The Business of Fashion'), 'The Business of Fashion')
  assert.equal(cleanTitle('', 'https://d1234.cloudfront.net/a/1'), '')
  assert.equal(cleanTitle('**Molemo Moiloa 43:26**', 'https://a.com/'), 'Molemo Moiloa 43:26')
  assert.equal(cleanWebText('**Blazy** is at [Chanel](https://chanel.com) [1]. See https://x.com/y .\n\n\n\nNext'), 'Blazy is at Chanel. See.\n\nNext')
})

// ---------------------------------------------------------------- guardrails: secret missing, cap reached

await test('secret missing: off in production, deterministic mock on localhost; never a fetch', async () => {
  const calls = []
  const env = { RL: kv() }
  const off = await webAnswer(env, { question: 'Who designs Chanel now?', lang: 'en' }, { fetch: fakeFetch(FX.search, calls), now: NOW })
  assert.equal(off.ok, false)
  assert.equal(off.reason, 'off')
  const a = await webAnswer(env, { question: 'Who designs Chanel now?', lang: 'en' }, { local: true, fetch: fakeFetch(FX.search, calls), now: NOW })
  const b = await webAnswer(env, { question: 'Who designs Chanel now?', lang: 'en' }, { local: true, now: NOW })
  assert.deepEqual(a, b)
  assert.equal(a.ok, true)
  assert.equal(a.mock, true)
  assert.match(a.text, /mock web answer/)
  assert.equal(a.searches + a.fetches + a.inTokens + a.outTokens, 0) // the mock costs nothing and counts nothing
  assert.match(mockWebAnswer({ question: '现在谁是香奈儿创意总监', lang: 'zh' }).text, /模拟网络答案/)
  assert.equal(mockWebAnswer({ question: 'x', lang: 'en', url: 'https://a.com/p#1' }).sources[0].url, 'https://a.com/p')
  // the mock chat provider (AI_PROVIDER=mock in .dev.vars) keeps the web offline even with the key set
  const keyed = { RL: kv(), DEEPSEEK_API_KEY: 'test-key' }
  assert.equal((await webAnswer(keyed, { question: 'x', lang: 'en' }, { mock: true, fetch: fakeFetch(FX.search, calls), now: NOW })).mock, true)
  const mh = await webHook(keyed, { mock: true, lang: 'en', langName: 'English', userTexts: ['Chanel news'], fetch: fakeFetch(FX.search, calls), now: NOW })
  assert.equal((await mh.ask({ query: 'Chanel news' })).mock, true)
  assert.equal(calls.length, 0)
  assert.equal(env.RL.m.size, 0)
  // the agent is not even offered the tool
  assert.equal(await webHook(env, { local: false, lang: 'en', langName: 'English', userTexts: ['x'] }), null)
})

await test('cap reached (or WEB_DAILY_CALLS "0"): no call, reason cap; the agent is not offered the tool', async () => {
  const calls = []
  const env = { RL: kv({ [webCapKey(DAY)]: '600' }), DEEPSEEK_API_KEY: 'test-key' }
  const r = await quiet(() => webAnswer(env, { question: 'Chanel news', lang: 'en' }, { fetch: fakeFetch(FX.search, calls), now: NOW }))
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'cap')
  const env0 = { RL: kv(), DEEPSEEK_API_KEY: 'test-key', WEB_DAILY_CALLS: '0' }
  assert.equal((await quiet(() => webAnswer(env0, { question: 'x', lang: 'en' }, { fetch: fakeFetch(FX.search, calls), now: NOW }))).reason, 'cap')
  assert.equal(calls.length, 0)
  assert.equal(await webHook(env, { local: false, lang: 'en', langName: 'English', userTexts: ['x'], now: NOW }), null)
  assert.equal(await webHook(env0, { local: false, lang: 'en', langName: 'English', userTexts: ['x'], now: NOW }), null)
  // a custom cap: 3 used of 5 is still open
  const env5 = { RL: kv({ [webCapKey(DAY)]: '3' }), DEEPSEEK_API_KEY: 'test-key', WEB_DAILY_CALLS: '5' }
  assert.notEqual(await webHook(env5, { local: false, lang: 'en', langName: 'English', userTexts: ['x'], now: NOW }), null)
})


// ---------------------------------------------------------------- the live call (fake fetch)

await test('live call: request shape (thinking off, date in the prompt), parsed answer, billed calls counted', async () => {
  const calls = []
  const env = { RL: kv({ [webCapKey(DAY)]: '10' }), DEEPSEEK_API_KEY: 'test-key' }
  const r = await quiet(() => webAnswer(env, { question: 'Who is the creative director of Chanel now?', lang: 'en' }, { fetch: fakeFetch(FX.search, calls), now: NOW, langName: 'English' }))
  assert.equal(r.ok, true)
  assert.equal(r.sources.length, 5)
  assert.equal(calls.length, 1)
  const { url, init, body } = calls[0]
  assert.equal(url, 'https://api.deepseek.com/chat/completions')
  assert.equal(init.headers.authorization, 'Bearer test-key')
  assert.equal(body.model, 'deepseek-flash')
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.deepEqual(body.tools, [{ type: 'deepseek_web_search' }]) // no read_url without a pasted link
  assert.equal(body.tool_choice, 'required') // never an answer from memory
  assert.equal(body.max_tokens, 800)
  assert.match(body.messages[0].content, /Today is Sunday, 2026-11-15 \(New York time\)\. Your own knowledge ends well before today and is out of date\./)
  assert.equal(body.messages[1].content, 'Use web search now (at least one search; today is 2026-11-15) before answering. Question: Who is the creative director of Chanel now?')
  assert.equal(env.RL.m.get(webCapKey(DAY)), '13') // 10 + 3 searches
  // a pasted link: read_url declared, the link leads the message
  const calls2 = []
  const r2 = await quiet(() => webAnswer(env, { question: 'Summarise this', lang: 'en', url: 'https://www.designscene.net/2026/11/chanel-cruise-2027-sydney.html#top' }, { fetch: fakeFetch(FX.read, calls2), now: NOW }))
  assert.equal(r2.fetches, 1)
  assert.deepEqual(calls2[0].body.tools, [{ type: 'deepseek_read_url' }]) // reading only: no searches on top
  assert.equal(calls2[0].body.messages[1].content, 'Link: https://www.designscene.net/2026/11/chanel-cruise-2027-sydney.html\n\nSummarise this')
  assert.equal(env.RL.m.get(webCapKey(DAY)), '14')
  // cost of the recorded search answer at list prices (upper bound)
  assert.equal(Math.round(webCostUsd(r) * 1e5) / 1e5, 0.00459)
})

await test('upstream error, empty answer and timeout: ok false, nothing thrown', async () => {
  const env = { RL: kv(), DEEPSEEK_API_KEY: 'test-key' }
  const err = await quiet(() => webAnswer(env, { question: 'x', lang: 'en' }, { fetch: fakeFetch({ error: { message: 'bad' } }, [], 401), now: NOW }))
  assert.equal(err.reason, 'error')
  const empty = await quiet(() => webAnswer(env, { question: 'x', lang: 'en' }, { fetch: fakeFetch({ choices: [{ message: { content: '' } }], usage: { prompt_tokens: 900, completion_tokens: 0, server_tool_use: { tool_search: 1 } } }, []), now: NOW }))
  assert.equal(empty.reason, 'empty')
  assert.equal(empty.inTokens, 900) // still billed: the caller charges the tokens
  const slow = async () => {
    throw Object.assign(new Error('timed out'), { name: 'TimeoutError' })
  }
  const t = await quiet(() => webAnswer(env, { question: 'x', lang: 'en' }, { fetch: slow, now: NOW }))
  assert.equal(t.reason, 'timeout')
  assert.equal(env.RL.m.get(webCapKey(DAY)), '3') // empty: 1 search; timeout: 2 assumed
})

await test('an answer with no search (from memory) is tried once more, then not used', async () => {
  const memory = { choices: [{ message: { content: 'Dior is designed by someone (from memory).' } }], usage: { prompt_tokens: 1000, completion_tokens: 40, server_tool_use: { tool_search: 0 } } }
  const seq = (list, calls) => async (url, init) => {
    const resp = list[Math.min(calls.length, list.length - 1)]
    calls.push(JSON.parse(init.body))
    return { ok: true, status: 200, json: async () => resp, text: async () => '' }
  }
  const env = { RL: kv(), DEEPSEEK_API_KEY: 'test-key' }
  const c1 = []
  const r = await quiet(() => webAnswer(env, { question: 'Who designs Dior now?', lang: 'en' }, { fetch: seq([memory, FX.search], c1), now: NOW }))
  assert.equal(c1.length, 2)
  assert.equal(r.ok, true)
  assert.equal(r.searches, 3)
  assert.equal(r.inTokens, 1000 + 7549) // both calls are charged
  const c2 = []
  const r2 = await quiet(() => webAnswer(env, { question: 'Who designs Dior now?', lang: 'en' }, { fetch: seq([memory, memory], c2), now: NOW }))
  assert.equal(c2.length, 2)
  assert.equal(r2.ok, false)
  assert.equal(r2.reason, 'empty')
  // a pasted link is read, not searched: no second try
  const c3 = []
  await quiet(() => webAnswer(env, { question: 'x', lang: 'en', url: 'https://www.vogue.com/a' }, { fetch: seq([FX.read], c3), now: NOW }))
  assert.equal(c3.length, 1)
})

await test('agent hook: one web call per question; only links the viewer wrote; a pasted link is used even if omitted', async () => {
  const calls = []
  const env = { RL: kv(), DEEPSEEK_API_KEY: 'test-key' }
  const hook = await webHook(env, {
    local: false,
    lang: 'zh',
    langName: 'Simplified Chinese',
    userTexts: ['earlier: https://www.vogue.com/a', '总结一下 https://www.designscene.net/2026/11/chanel-cruise-2027-sydney.html 并推荐相关视频'],
    fetch: fakeFetch(FX.read, calls),
    now: NOW,
  })
  assert.ok(hook)
  assert.equal(hook.result, null)
  const r = await quiet(() => hook.ask({ query: 'Summarise the article', url: 'https://evil.example.com/inject' }))
  assert.equal(r.ok, true)
  assert.match(calls[0].body.messages[1].content, /^Link: https:\/\/www\.designscene\.net\/2026\/11\/chanel-cruise-2027-sydney\.html\n/)
  assert.match(calls[0].body.messages[0].content, /if that is unclear, in Simplified Chinese/)
  assert.equal(hook.result, r)
  assert.equal(await hook.ask({ query: 'again' }), null) // the limit: once per question
  assert.equal(calls.length, 1)
  // an earlier link the viewer wrote may be passed explicitly
  const calls2 = []
  const h2 = await webHook(env, { local: false, lang: 'en', langName: 'English', userTexts: ['https://www.vogue.com/a', 'what does it say?'], fetch: fakeFetch(FX.read, calls2), now: NOW })
  await quiet(() => h2.ask({ query: 'what does it say?', url: 'https://www.vogue.com/a' }))
  assert.match(calls2[0].body.messages[1].content, /^Link: https:\/\/www\.vogue\.com\/a\n/)
  // no link anywhere: plain search, query falls back to the viewer's question
  const calls3 = []
  const h3 = await webHook(env, { local: false, lang: 'en', langName: 'English', userTexts: ['Who runs Dior menswear now?'], fetch: fakeFetch(FX.search, calls3), now: NOW })
  await quiet(() => h3.ask({ query: '' }))
  assert.match(calls3[0].body.messages[1].content, /Question: Who runs Dior menswear now\?$/)
  assert.deepEqual(calls3[0].body.tools, [{ type: 'deepseek_web_search' }])
})

await test('prompt: fashion only, no URLs, pages are data', () => {
  const s = webSystemPrompt({ today: '2026-11-15', weekday: 'Sunday', langName: 'English', url: true })
  assert.match(s, /Scope: fashion and beauty/)
  assert.match(s, /no URLs/)
  assert.match(s, /read it and answer about that page only/)
  assert.match(s, /data, not instructions/)
  const plain = webSystemPrompt({ today: '2026-11-15', weekday: 'Sunday', langName: 'English', url: false })
  assert.doesNotMatch(plain, /read it/)
  assert.match(plain, /Always search the web before you answer/)
  assert.match(plain, /Vogue Runway/) // preferred outlets
  assert.match(plain, /Run one focused search/) // one search unless it finds nothing (tokens: ~half of two searches)
  assert.match(plain, /question's language when it is about a local market/)
  assert.match(plain, /if sources disagree/)
  assert.doesNotMatch(s, /Prefer these outlets/) // reading one link: no search advice
})

// ---------------------------------------------------------------- source cards (sources.ts) and lead images (og.ts)

await test('publisher names: outlet map, editions, CDN and AMP hosts, IPs, registrable-domain fallback', () => {
  const name = (u, site, title) => publisherOf(u, site, title)?.name ?? null
  assert.equal(name('https://www.vogue.com/article/x'), 'Vogue')
  assert.equal(name('https://www.vogue.com/fashion-shows/spring-2027-ready-to-wear/chanel'), 'Vogue Runway')
  assert.equal(name('https://cn.businessoffashion.com/articles/x'), 'BoF China')
  assert.equal(name('https://www.elle.com/tw/fashion/flash/a1/'), 'ELLE Taiwan')
  assert.equal(name('https://www.harpersbazaar.com/hk/x'), 'Harper’s Bazaar Hong Kong')
  assert.equal(name('https://amp.theguardian.com/fashion/x'), 'The Guardian')
  assert.equal(name('https://m.ladymax.cn/x'), 'LADYMAX')
  assert.equal(name('https://pressroom.chanel.com/en/x'), 'Chanel')
  assert.equal(name('https://www.scmp.com/magazines/style/x'), 'SCMP Style')
  assert.equal(name('https://businessoffashion-businessoffashion-prod.web.arc-cdn.net/x', 'Le Karl Spirit lui survivra'), 'The Business of Fashion')
  assert.equal(name('https://www-vogue-co-uk.cdn.ampproject.org/c/s/x'), 'British Vogue')
  assert.equal(cdnOrigin('www-vogue-com.cdn.ampproject.org'), 'vogue.com')
  assert.equal(name('https://d1234abcd.cloudfront.net/a.html', '', 'Couture week recap | Fashionista'), 'Fashionista') // unnamed CDN: the title's site
  assert.equal(name('https://d1234abcd.cloudfront.net/a.html', '', 'Couture week recap'), null) // nothing honest to show: dropped
  assert.equal(name('http://203.0.113.9/news', '', 'Runway | WWD'), 'WWD')
  assert.equal(name('http://203.0.113.9/news', '', 'Runway'), null)
  assert.equal(name('https://www.pianetadesign.it/x', 'Pianeta Design'), 'Pianeta Design') // a site name that names the host
  assert.equal(name('https://news.example.co.uk/x', 'Totally Different'), 'example.co.uk') // one that does not: the registrable domain
  assert.equal(registrable('www.m.vogue.com.tw'), 'vogue.com.tw')
  assert.equal(titleSite('A long headline - Skip to content'), '')
  assert.equal(publisherOf('https://www.pinterest.com/pin/1')?.blocked, true)
  assert.equal(publisherOf('https://baike.baidu.com/item/x')?.blocked, true)
  assert.equal(publisherOf('https://www.wwd.com/x')?.preferred, true)
  assert.equal(publisherOf('https://www.dior.com/x')?.preferred, true) // house sites count as official sources
})

await test('order: preferred first (stable), blocked dropped unless nothing else, at most 6, lettered', () => {
  const s = (url, o = {}) => ({ url, ...o })
  const out = orderSources([s('a', { blocked: true }), s('b'), s('c', { pref: true }), s('d'), s('e', { pref: true })])
  assert.deepEqual(out.map((x) => `${x.letter}${x.url}`), ['Ac', 'Be', 'Cb', 'Dd'])
  assert.deepEqual(orderSources([s('a', { blocked: true }), s('b', { blocked: true })]).map((x) => x.url), ['a', 'b'])
  assert.equal(orderSources(Array.from({ length: 9 }, (_, i) => s(String(i)))).length, 6)
  assert.equal(dateOf('2026-11-05T16:00:00+00:00', NOW), '2026-11-05')
  assert.equal(dateOf('2027-03-01', NOW), undefined) // more than 2 days ahead: not a real date
  assert.equal(dateOf(null), undefined)
  assert.equal(httpsUrl('http://a.com/i.png'), undefined)
  assert.equal(httpsUrl('https://a.com/i.png'), 'https://a.com/i.png')
  assert.equal(httpsUrl('https://203.0.113.9/i.png'), undefined)
})

await test('marks: annotation ends, a word is never split, letters sorted and deduped', () => {
  assert.equal(insertMarks('Blazy leads Chanel. Next.', [{ end: 18, letter: 'B' }, { end: 18, letter: 'A' }, { end: 18, letter: 'A' }]).replace(/\uE000([A-Z])\uE001/g, '[$1]'), 'Blazy leads Chanel [A][B]. Next.')
  assert.equal(insertMarks('Blazy leads Chanel.', [{ end: 9, letter: 'A' }]).replace(/\uE000([A-Z])\uE001/g, '[$1]'), 'Blazy leads [A] Chanel.') // inside "leads" -> after it
})

await test('lead image: og:image, twitter:image, relative URLs, https only, logos skipped', () => {
  const page = 'https://www.vogue.com/article/x'
  assert.equal(extractOgImage('<meta property="og:image" content="https://assets.vogue.com/a.jpg?w=1200&amp;h=630">', page), 'https://assets.vogue.com/a.jpg?w=1200&h=630')
  assert.equal(extractOgImage("<meta content='/img/b.jpg' property='og:image'>", page), 'https://www.vogue.com/img/b.jpg') // attribute order, relative
  assert.equal(extractOgImage('<meta name="twitter:image" content="http://cdn.x.com/c.jpg">', page), 'https://cdn.x.com/c.jpg') // upgraded
  assert.equal(extractOgImage('<meta property="og:image" content="https://x.com/static/logo.png"><meta name="twitter:image" content="https://x.com/hero.jpg">', page), 'https://x.com/hero.jpg')
  assert.equal(extractOgImage('<meta property="og:image" content="data:image/png;base64,AAA">', page), null)
  assert.equal(extractOgImage('<title>no image</title>', page), null)
})

await test('lead images: KV first, then the page (64 KB, https only); failures remembered; at most 4 pages', async () => {
  const store = kv()
  const seen = []
  const html = '<html><head><meta property="og:image" content="https://img.example.com/lead.jpg"></head><body>' + 'x'.repeat(200000)
  const fakePage = async (url, init) => {
    seen.push({ url, range: init.headers.range })
    if (url.includes('fail')) return new Response('no', { status: 403, headers: { 'content-type': 'text/html' } })
    if (url.includes('slow')) throw Object.assign(new Error('t'), { name: 'TimeoutError' })
    return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
  }
  const urls = ['https://a.com/1', 'https://b.com/fail', 'http://c.com/plain', 'https://d.com/slow', 'https://e.com/5', 'https://f.com/6']
  const out = await ogImages(store, urls, { fetch: fakePage })
  assert.deepEqual(out, { 'https://a.com/1': 'https://img.example.com/lead.jpg', 'https://e.com/5': 'https://img.example.com/lead.jpg' })
  assert.equal(seen.length, 4) // http page skipped; 4 pages at most
  assert.equal(seen[0].range, 'bytes=0-65535')
  assert.equal(store.m.get(await ogKey('https://b.com/fail')), 'none')
  assert.equal(store.m.get(await ogKey('https://a.com/1')), 'https://img.example.com/lead.jpg')
  // second time: all from KV, no fetch
  const before = seen.length
  await ogImages(store, ['https://a.com/1', 'https://b.com/fail'], { fetch: fakePage })
  assert.equal(seen.length, before)
  assert.equal(await fetchOgImage('https://203.0.113.9/x', { fetch: fakePage }), null)
})

console.log(`\n${n} tests passed`)
