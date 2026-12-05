// The AI's entrances (src/ai/entry.ts): the watch page's companion and the round Ask button. Questions built per kind of
// video and per kind of page, routing (transcript reader or the agent), the switches and their preview, the answers kept
// for ready questions (free on a hit, never kept for a forged question), the agent's longer life for the ready forms, the
// counters (lib/behavior.ts) and the markup. D1 is faked with node:sqlite (migrations/ applied to an in-memory
// database), KV with a Map, the edge cache with a Map; the Worker is bundled with esbuild first (src/lib/hardening.test.mjs
// does the same). Run: node --test src/ai/entry.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { fakeD1 as usersD1 } from '../account/test-world.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const out = await build({
  stdin: {
    contents: [
      "export { default as app } from '../index.tsx'",
      "export * as E from './entry.ts'",
      "export * as bh from '../lib/behavior.ts'",
      "export { entryTotals } from '../ingest/report.ts'",
      "export { makeT, WITH_STRINGS } from '../i18n/index.ts'",
      "export { default as en } from '../i18n/en.json'",
      "export { default as zh } from '../i18n/zh.json'",
      "export { default as zhHant } from '../i18n/zh-Hant.json'",
      "export { default as ja } from '../i18n/ja.json'",
      "export { default as ko } from '../i18n/ko.json'",
      "export { default as es } from '../i18n/es.json'",
      "export { default as pt } from '../i18n/pt.json'",
      "export { default as de } from '../i18n/de.json'",
      "export { default as fr } from '../i18n/fr.json'",
      "export { default as it } from '../i18n/it.json'",
      "export { default as ar } from '../i18n/ar.json'",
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
const { E, bh } = M
const T = { en: M.makeT('en'), zh: M.makeT('zh'), ar: M.makeT('ar') }

// ---------------------------------------------------------------- the edge cache, faked
const edgeStore = new Map()
globalThis.caches = {
  default: {
    async match(req) {
      const e = edgeStore.get(typeof req === 'string' ? req : req.url)
      return e ? new Response(e.body, { status: e.status, headers: e.headers }) : undefined
    },
    async put(req, res) {
      edgeStore.set(typeof req === 'string' ? req : req.url, { body: await res.arrayBuffer(), status: res.status, headers: [...res.headers] })
    },
    async delete(req) {
      return edgeStore.delete(typeof req === 'string' ? req : req.url)
    },
  },
}

// ---------------------------------------------------------------- the video's questions

const ent = (type, name, role = null) => ({ type, name, role })
const RUNWAY = { video_id: 'runway00001', content_type: 'runway', sub_langs: '', entities: [ent('house', 'Maison Mesa'), ent('season', 'SS27'), ent('event', 'Madrid Fashion Week'), ent('city', 'Madrid')] }

test('a runway show: its house and season first, all about the subject (the agent), at most four', () => {
  const qs = E.videoQuestions(RUNWAY, T.en, 'en')
  assert.ok(qs.length >= 3 && qs.length <= E.MAX_READY)
  assert.deepEqual(qs.slice(0, 2).map((x) => x.id), ['collection', 'house_now'])
  assert.equal(qs[0].q, 'What defines Maison Mesa’s SS27 collection?')
  assert.ok(qs.every((x) => x.route === 'expert'), 'no transcript: nothing for the transcript reader')
  assert.ok(qs.every((x) => /Maison Mesa|SS27|Madrid Fashion Week/.test(x.q)), 'every expert question names its subject (the agent has no page)')
  // the same video, the same questions; Simplified Chinese with the names as they are
  assert.deepEqual(E.videoQuestions(RUNWAY, T.en, 'en'), qs)
  const zh = E.videoQuestions(RUNWAY, T.zh, 'zh')
  assert.equal(zh[0].q, 'Maison Mesa SS27 系列有什么特点？')
  assert.deepEqual(zh.map((x) => x.id), qs.map((x) => x.id))
})

test('a round-up of many houses asks about its season, not one house\'s collection', () => {
  const qs = E.videoQuestions({ ...RUNWAY, video_id: 'roundup0001', entities: [ent('house', 'Prada'), ent('house', 'Gucci'), ent('house', 'Celine'), ent('season', 'FW26')] }, T.en, 'en')
  assert.equal(qs[0].id, 'trends')
  assert.equal(qs[0].q, 'What were the big trends of FW26?')
  assert.ok(!qs.some((x) => x.id === 'collection' || x.id === 'house_now'))
})

test('an interview with a transcript: what the person says (the transcript, with timestamps) first; the host is not the subject', () => {
  const v = { video_id: 'interview01', content_type: 'interview', sub_langs: 'en', entities: [ent('person', 'Ann Host', 'host'), ent('designer', 'Sitka Semsch'), ent('event', 'Miami Fashion Week')] }
  const qs = E.videoQuestions(v, T.en, 'en')
  assert.deepEqual(qs.slice(0, 2).map((x) => [x.id, x.route]), [['v_person', 'video'], ['v_points', 'video']])
  assert.equal(qs[0].q, 'What does Sitka Semsch say about their work?')
  assert.ok(!qs.some((x) => x.q.includes('Ann Host')))
  // without subtitles the same video offers only what the agent can answer
  const bare = E.videoQuestions({ ...v, sub_langs: null }, T.en, 'en')
  assert.ok(bare.length > 0 && bare.every((x) => x.route === 'expert'))
  assert.ok(bare.some((x) => x.id === 'designer_sig'))
})

test('a tutorial: steps and tools from the transcript; a technique (a common noun) only in English questions', () => {
  const v = { video_id: 'tutorial001', content_type: 'tutorial', sub_langs: 'en', entities: [ent('technique', 'pattern drafting'), ent('item', 'blazer')] }
  const en = E.videoQuestions(v, T.en, 'en')
  assert.deepEqual(en.slice(0, 2).map((x) => x.id), ['v_steps', 'v_tools'])
  assert.ok(en.some((x) => x.q === 'How do I learn pattern drafting?'))
  const zh = E.videoQuestions(v, T.zh, 'zh')
  assert.ok(!zh.some((x) => /pattern drafting/.test(x.q)), 'no English common noun inside a Chinese question')
  assert.equal(zh[0].q, '视频里演示了哪些步骤？')
  // no transcript and only common nouns: in Chinese nothing to ask, so the strip has the field only
  assert.deepEqual(E.videoQuestions({ ...v, sub_langs: '' }, T.zh, 'zh'), [])
})

test('a documentary and a review: the story / the verdict from the transcript, the subject from the agent', () => {
  const doc = E.videoQuestions({ video_id: 'document001', content_type: 'documentary', sub_langs: 'fr', entities: [ent('era', '1960s'), ent('house', 'Saint Laurent'), ent('designer', 'Yves Saint Laurent')] }, T.en, 'en')
  assert.equal(doc[0].id, 'v_story')
  assert.ok(doc.some((x) => x.id === 'era' && x.q === 'What defined fashion in the 1960s?'))
  const rev = E.videoQuestions({ video_id: 'review00001', content_type: 'review', sub_langs: 'en', entities: [ent('house', 'Hermès')] }, T.en, 'en')
  assert.deepEqual(rev.slice(0, 2).map((x) => x.id), ['v_verdict', 'v_points'])
})

test('no usable labels: no questions (the strip shows the field only); "more" alone is not a strip', () => {
  assert.deepEqual(E.videoQuestions({ video_id: 'nolabels001', content_type: null, sub_langs: '', entities: [] }, T.en, 'en'), [])
  assert.deepEqual(E.videoQuestions({ video_id: 'nolabels002', content_type: 'other', sub_langs: '', entities: [ent('city', 'Paris')] }, T.en, 'en'), [])
})

test('the choice after the first two is made per video (deterministic), in the kind\'s order', () => {
  const many = { content_type: 'runway', sub_langs: '', entities: [ent('house', 'Chanel'), ent('season', 'FW24'), ent('designer', 'Virginie Viard'), ent('event', 'Paris Fashion Week'), ent('person', 'Kaia Gerber', 'model')] }
  const sets = new Set()
  for (const id of ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd', 'eeeeeeeeeee', 'fffffffffff']) {
    const qs = E.videoQuestions({ ...many, video_id: id }, T.en, 'en')
    assert.equal(qs.length, E.MAX_READY)
    assert.deepEqual(qs.slice(0, 2).map((x) => x.id), ['collection', 'house_now'])
    assert.deepEqual(E.videoQuestions({ ...many, video_id: id }, T.en, 'en'), qs)
    sets.add(qs.map((x) => x.id).join())
  }
  assert.ok(sets.size > 1, 'different videos may get different questions after the first two')
})

// ---------------------------------------------------------------- the page's questions

test('a name page: three questions by its type; a channel, a category, the home page and any other page', () => {
  assert.deepEqual(E.nameAsks(T.en, 'Chanel', 'house').map((x) => x.q), ['What is Chanel known for?', 'Who designs Chanel now?', 'Chanel shows season by season'])
  assert.deepEqual(E.nameAsks(T.en, 'Martin Margiela', 'designer').map((x) => x.id), ['designer_start', 'designer_signature', 'designer_houses'])
  assert.deepEqual(E.nameAsks(T.zh, 'FW24', 'season').map((x) => x.q), ['FW24 有哪些大趋势？', 'FW24 有哪些秀值得看？', 'FW24 哪些品牌最出彩？'])
  assert.equal(E.nameAsks(T.en, 'Bella Hadid', 'person')[0].q, 'Who is Bella Hadid?')
  assert.equal(E.nameAsks(T.en, 'denim', 'nosuchtype').length, 3)
  assert.equal(E.channelAsks(T.en, 'Vogue')[0].q, 'What does Vogue make videos about?')
  assert.equal(E.tierAsks(T.zh, '秀场')[1].q, '「秀场」类频道该从哪几个看起？')
  for (const [lang, t] of Object.entries(T)) for (const list of [E.nameAsks(t, 'Dior', 'house'), E.channelAsks(t, 'X'), E.tierAsks(t, 'Y'), E.pageAsks(t)]) assert.equal(list.length, 3, lang)
})

test('the season of the moment, and the home page\'s house that changes with the day', () => {
  assert.equal(E.seasonNow(new Date('2026-11-29T15:00:00Z')), 'SS27')
  assert.equal(E.seasonNow(new Date('2027-01-20T15:00:00Z')), 'SS27')
  assert.equal(E.seasonNow(new Date('2027-03-01T15:00:00Z')), 'FW27')
  assert.equal(E.seasonNow(new Date('2027-08-31T15:00:00Z')), 'FW27')
  assert.equal(E.seasonNow(new Date('2027-09-01T15:00:00Z')), 'SS28')
  const houses = ['Chanel', 'Dior', 'Prada', 'Gucci']
  const day = new Date('2026-11-29T15:00:00Z')
  const a = E.homeAsks(T.en, houses, day)
  assert.equal(a[0].q, 'What stood out at the SS27 shows?')
  assert.equal(a[1].q, 'What’s fashion talking about this week?')
  assert.deepEqual(E.homeAsks(T.en, houses, new Date('2026-11-29T22:00:00Z')), a, 'the same all day (one kept answer per language)')
  const week = new Set(Array.from({ length: 7 }, (_, i) => E.homeAsks(T.en, houses, new Date(day.getTime() + i * 86_400_000))[2].q))
  assert.ok(week.size > 1)
  assert.equal(E.homeAsks(T.en, [], day)[2].q, 'Where should I start with fashion history?')
})

// ---------------------------------------------------------------- strings

test('every new string is in the 11 languages with the same placeholders', () => {
  const dicts = { en: M.en, zh: M.zh, 'zh-Hant': M.zhHant, ja: M.ja, ko: M.ko, es: M.es, pt: M.pt, de: M.de, fr: M.fr, it: M.it, ar: M.ar }
  assert.deepEqual(Object.keys(dicts).sort(), [...M.WITH_STRINGS].sort())
  const ph = (s) => (s.match(/\{[a-z]+\}/g) ?? []).sort().join()
  const keys = Object.keys(M.en).filter((k) => /^(cq|fq)\./.test(k))
  assert.ok(keys.length >= 39, String(keys.length))
  for (const [lang, d] of Object.entries(dicts)) {
    for (const k of keys) {
      assert.equal(typeof d[k], 'string', `${lang} ${k}`)
      assert.ok(d[k].trim(), `${lang} ${k}`)
      assert.equal(ph(d[k]), ph(M.en[k]), `${lang} ${k}`)
    }
  }
  // the privacy page says what is counted and how long answers are kept
  for (const d of Object.values(dicts)) {
    assert.match(d['privacy.stats.p1'], /AI|IA|KI|الذكاء/)
    assert.match(d['privacy.ai.p3'], /24/)
    assert.match(d['privacy.ai.p3'], /30/)
  }
})

// ---------------------------------------------------------------- cache keys and the ready forms

test('a ready video question\'s key: per video, language and question; spaces do not matter', async () => {
  const k = await E.askVideoKey('runway00001', 'en', 'What is shown?')
  assert.match(k, /^av:v1:runway00001:en:[0-9a-f]{32}$/)
  assert.equal(await E.askVideoKey('runway00001', 'en', '  What   is shown? '), k)
  assert.notEqual(await E.askVideoKey('runway00001', 'zh', 'What is shown?'), k)
  assert.notEqual(await E.askVideoKey('runway00002', 'en', 'What is shown?'), k)
  assert.notEqual(await E.askVideoKey('runway00001', 'en', 'What else is shown?'), k)
})

test('the ready forms: a question of a page\'s or a video\'s template is one (24 h), any other is not (3 h)', () => {
  for (const q of ['What is Chanel known for?', 'Who designs Maison Mesa now?', 'What defines Chanel’s FW24 collection?', 'What stood out at the SS27 shows?', 'What’s fashion talking about this week?', 'What do channels in “Runway” cover?']) assert.equal(E.fixedForm(q, 'en'), true, q)
  for (const q of ['Chanel 以什么出名？', 'FW24 有哪些大趋势？', '这周时尚圈都在聊什么？']) assert.equal(E.fixedForm(q, 'zh'), true, q)
  for (const q of ['Is a Chanel jacket worth it for a student on a budget?', 'chanel', '', 'x'.repeat(300)]) assert.equal(E.fixedForm(q, 'en'), false, q)
  assert.equal(E.fixedForm('Chanel 以什么出名？', 'en'), false, 'in the language it was asked in')
  assert.equal(E.FIXED_AGENT_TTL, 86_400)
  assert.equal(E.ASK_VIDEO_TTL, 30 * 86_400)
})

test('the switches: "1" or unset on, "preview", "0" off; the edge key tag only when one is not on', () => {
  assert.equal(E.gate(undefined), 'on')
  assert.equal(E.gate('1'), 'on')
  assert.equal(E.gate(' Preview '), 'preview')
  assert.equal(E.gate('0'), 'off')
  assert.equal(E.gateTag({}), '')
  assert.equal(E.gateTag({ AI_COMPANION: '1', AI_FLOAT: '1' }), '')
  assert.equal(E.gateTag({ AI_COMPANION: 'preview', AI_FLOAT: 'preview' }), 'pp')
  assert.equal(E.gateTag({ AI_COMPANION: '0', AI_FLOAT: '1' }), 'xo')
})

// ---------------------------------------------------------------- counters

test('counters: each entrance a daily total, nothing else; unknown keys dropped, a few uses per beacon at most', () => {
  const ev = bh.parseBeacon(JSON.stringify({ e: [{ t: 'a', k: 'cs' }, { t: 'a', k: 'cq' }, { t: 'a', k: 'fo:entity' }, { t: 'a', k: 'fq:home' }, { t: 'a', k: 'nope' }, { t: 'a', k: 'fo:elsewhere' }, ...Array(9).fill({ t: 'a', k: 'cq' })] }))
  assert.deepEqual(ev.filter((e) => e.k !== 'cq').map((e) => e.k), ['cs', 'fo:entity', 'fq:home'])
  assert.equal(ev.filter((e) => e.k === 'cq').length, bh.MAX_ENTRY_PER_KEY)
  assert.deepEqual(M.entryTotals([{ a: 'cs', b: 3 }, { a: 'fo:home', b: 2 }, { a: 'fo:entity', b: 1 }, { a: 'ft:search', b: 4 }]), { cs: 3, cq: 0, co: 0, fo: 3, fq: 0, ft: 4, fs: 0, fl: 0, ps: 0, pq: 0 })
  assert.equal(M.entryTotals([]), undefined)
})

test('counters: the ring\'s label shown (fs) and tapped (fl), per kind of page, summed in the report', () => {
  for (const k of ['home', 'entity', 'channel', 'tier', 'search', 'watch']) for (const p of ['fs', 'fl']) assert.ok(E.ENTRY_KEYS.includes(`${p}:${k}`), `${p}:${k}`)
  const ev = bh.parseBeacon(JSON.stringify({ e: [{ t: 'a', k: 'fs:entity' }, { t: 'a', k: 'fl:entity' }, { t: 'a', k: 'fs:nowhere' }, { t: 'a', k: 'fl' }] }))
  assert.deepEqual(ev.map((e) => e.k), ['fs:entity', 'fl:entity'])
  assert.deepEqual(M.entryTotals([{ a: 'fs:entity', b: 5 }, { a: 'fs:home', b: 2 }, { a: 'fl:entity', b: 1 }, { a: 'fo:entity', b: 3 }]), { cs: 0, cq: 0, co: 0, fo: 3, fq: 0, ft: 0, fs: 7, fl: 1, ps: 0, pq: 0 })
})

// ---------------------------------------------------------------- the ring around the button (AI_FLOAT_RING)

test('the label\'s question per kind of page: who designs a house now, a designer\'s signature, else the first; none on other pages', () => {
  const pick = (kind, qs) => {
    const i = E.peekIndex(kind, qs)
    return i < 0 ? null : qs[i].q
  }
  assert.equal(pick('entity', E.nameAsks(T.en, 'Chanel', 'house')), 'Who designs Chanel now?')
  assert.equal(pick('entity', E.nameAsks(T.zh, 'Chanel', 'house')), 'Chanel 现在的设计师是谁？', 'in Chinese too')
  assert.equal(pick('search', E.nameAsks(T.en, 'Chanel', 'house')), 'Who designs Chanel now?', 'a search for a name: the same')
  assert.equal(pick('entity', E.nameAsks(T.en, 'Martin Margiela', 'designer')), 'What is Martin Margiela’s signature?')
  assert.equal(pick('entity', E.nameAsks(T.en, 'Bella Hadid', 'person')), 'Who is Bella Hadid?')
  assert.equal(pick('entity', E.nameAsks(T.en, 'FW24', 'season')), 'What were the big trends of FW24?')
  assert.equal(pick('entity', E.nameAsks(T.en, 'denim', 'material')), 'What is denim?')
  assert.equal(pick('search', E.nameAsks(T.en, 'quiet luxury', null)), 'What is quiet luxury?')
  assert.equal(pick('channel', E.channelAsks(T.en, 'Vogue')), 'What does Vogue make videos about?')
  assert.equal(pick('tier', E.tierAsks(T.en, 'Runway')), 'What do channels in “Runway” cover?')
  const day = new Date('2026-11-29T15:00:00Z')
  assert.equal(pick('home', E.homeAsks(T.en, ['Dior'], day)), 'What stood out at the SS27 shows?')
  assert.equal(pick('watch', [{ id: 'collection', q: 'What defines Maison Mesa’s SS27 collection?' }]), 'What defines Maison Mesa’s SS27 collection?')
  assert.equal(E.peekIndex('page', E.pageAsks(T.en)), -1, 'a page without a subject: no label')
  assert.equal(E.peekIndex('entity', []), -1)
})

test('the ring\'s switch: "1" or unset on, "preview", "0" the plain button; its own letter in the edge key only while not on', () => {
  assert.equal(E.ringGate({}), 'on')
  assert.equal(E.ringGate({ AI_FLOAT_RING: 'preview' }), 'preview')
  assert.equal(E.ringGate({ AI_FLOAT_RING: '0' }), 'off')
  assert.equal(E.gateTag({ AI_FLOAT_RING: '1' }), '')
  assert.equal(E.gateTag({ AI_FLOAT_RING: 'preview' }), 'oop')
  assert.equal(E.gateTag({ AI_FLOAT_RING: '0' }), 'oox')
  assert.equal(E.gateTag({ AI_COMPANION: 'preview', AI_FLOAT: 'preview', AI_FLOAT_RING: 'preview' }), 'ppp')
  assert.equal(E.gateTag({ AI_COMPANION: 'preview', AI_FLOAT: 'preview' }), 'pp', 'the two-letter tags are unchanged')
  const cfg = readFileSync(join(here, '..', '..', 'wrangler.jsonc'), 'utf8')
  assert.match(cfg, /"AI_FLOAT_RING": "1"/, 'on for everyone (look a chosen, 12-04)')
})

const ringOf = (text) => ({
  fab: /<button class="ask-fab[^>]*>/.exec(text)?.[0] ?? '',
  ring: /<span class="ask-ring" aria-hidden="true">/.test(text),
  ctx: JSON.parse(/<script id="ask-ctx" type="application\/json">([^<]*)<\/script>/.exec(text)?.[1] ?? 'null'),
})

test('markup: the ring inside the button (decoration only), the label beside it (out of the tab order, hidden from assistive technology), the question it shows', async () => {
  const on = world({ AI_FLOAT_RING: '1' })
  const r = ringOf((await html(on.env, '/e/maison-mesa')).text)
  assert.match(r.fab, /data-ring-gate="on"/)
  assert.ok(r.ring, 'the ring: aria-hidden')
  const label = /<button class="ask-peek[^>]*>/.exec((await html(on.env, '/e/maison-mesa')).text)[0]
  assert.match(label, /hidden/)
  assert.match(label, /tabindex="-1"/)
  assert.match(label, /aria-hidden="true"/)
  assert.equal(r.ctx.qs[r.ctx.peek].q, 'Who designs Maison Mesa now?')
  // a page without a subject: the ring, but no question for the label
  assert.equal(ringOf((await html(on.env, '/about')).text).ctx.peek, -1)
  // "preview": the same markup, shown only with the cookie (app.js)
  const pv = ringOf((await html(world({ AI_FLOAT_RING: 'preview' }).env, '/e/maison-mesa')).text)
  assert.match(pv.fab, /data-ring-gate="preview"/)
  // "0": the plain button, as before (no ring, no label, no peek in the data block)
  const off = (await html(world({ AI_FLOAT_RING: '0' }).env, '/e/maison-mesa')).text
  assert.ok(!off.includes('ask-ring') && !off.includes('data-ask-peek') && !off.includes('data-ring-gate'))
  assert.equal(ringOf(off).ctx.peek, undefined)
  // the button off: nothing of the ring either
  const none = (await html(world({ AI_FLOAT: '0', AI_FLOAT_RING: '1' }).env, '/e/maison-mesa')).text
  assert.ok(!none.includes('ask-ring') && !none.includes('data-ask-peek'))
})

test('the edge cache: a page made with the ring in preview is never served once it is on, nor the other way', async () => {
  edgeStore.clear()
  const pv = world({ AI_FLOAT_RING: 'preview' })
  assert.equal((await call(pv.env, '/t/P')).res.headers.get('x-cache'), 'MISS')
  assert.equal((await call(pv.env, '/t/P')).res.headers.get('x-cache'), 'HIT')
  const on = world({ AI_FLOAT_RING: '1' })
  const o = await call(on.env, '/t/P')
  assert.equal(o.res.headers.get('x-cache'), 'MISS', 'its own copy')
  assert.match(o.text, /data-ring-gate="on"/)
})

test('reduced motion: the stylesheet stills the ring and never shows the label; the privacy page says what the tab keeps', () => {
  const css = readFileSync(join(here, '..', '..', 'public', 'app.css'), 'utf8')
  const blocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)].map((m) => m[1])
  const ring = blocks.find((b) => b.includes('.ask-ring'))
  assert.ok(ring, 'a reduced-motion block for the ring')
  assert.match(ring, /\.ask-ring,\s*\.ask-ring__spin,[\s\S]*?animation: none/)
  assert.match(ring, /\.ask-peek \{\s*display: none !important;/)
  assert.match(ring, /\.ask-ring__turn,[\s\S]*?transition: none/)
  // only compositor properties move: no width, height, top, left or box-shadow in the ring's keyframes
  for (const m of css.matchAll(/@keyframes ask-ring-[a-z-]+ \{([\s\S]*?)\n\}/g)) assert.ok(!/\b(width|height|top|left|right|bottom|box-shadow|margin|padding)\s*:/.test(m[1]), m[0].slice(0, 40))
  // session storage only: the privacy page names it in every language (the sentence after the Shorts player's)
  const dicts = { en: M.en, zh: M.zh, 'zh-Hant': M.zhHant, ja: M.ja, ko: M.ko, es: M.es, pt: M.pt, de: M.de, fr: M.fr, it: M.it, ar: M.ar }
  const word = { en: /Ask button/, zh: /提问按钮/, 'zh-Hant': /提問按鈕/, ja: /質問ボタン/, ko: /질문 버튼/, es: /botón redondo/, pt: /botão redondo/, de: /Frage-Schaltfläche/, fr: /bouton rond/, it: /pulsante tondo/, ar: /زر السؤال/ }
  for (const [lang, d] of Object.entries(dicts)) assert.match(d['privacy.local.p2'], word[lang], lang)
})

// ---------------------------------------------------------------- a small world: the Worker over node:sqlite

const RID = 'runway00001'
const IID = 'interview01'
function world(vars = {}) {
  const db = new DatabaseSync(':memory:')
  const dir = join(here, '..', '..', 'migrations')
  for (const f of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) db.exec(readFileSync(join(dir, f), 'utf8'))
  db.exec(`INSERT INTO channels (channel_id, handle, name, tier, band_rank, score) VALUES ('UC0000000000000000000000', '@ff', 'FF Channel', 'P', 0, 80)`)
  const v = db.prepare(`INSERT INTO videos (video_id, channel_id, title, published_at, duration_sec, tier, band_rank, content_type, is_short, channel_only, live_status, sub_langs, mfk)
    VALUES (?, 'UC0000000000000000000000', ?, '2026-11-20T10:00:00Z', 900, 'P', 0, ?, 0, 0, 'none', ?, 0)`)
  v.run(RID, 'Maison Mesa SS27', 'runway', '')
  v.run(IID, 'Sitka Semsch at NBC 6', 'interview', 'en')
  db.exec(`INSERT INTO entities (slug, type, name, count) VALUES ('maison-mesa', 'house', 'Maison Mesa', 40), ('ss27', 'season', 'SS27', 900), ('sitka-semsch', 'designer', 'Sitka Semsch', 3)`)
  db.exec(`INSERT INTO video_entities (slug, video_id, type, role) VALUES ('maison-mesa', '${RID}', 'house', NULL), ('ss27', '${RID}', 'season', NULL), ('sitka-semsch', '${IID}', 'designer', NULL)`)
  const counts = { statements: 0 }
  const stmt = (sql, args = []) => ({
    sql,
    bind: (...a) => stmt(sql, a),
    all: async () => (counts.statements++, { results: db.prepare(sql).all(...args).map((r) => ({ ...r })), success: true }),
    first: async (col) => {
      counts.statements++
      const r = db.prepare(sql).get(...args)
      return r ? (col ? r[col] : { ...r }) : null
    },
    run: async () => (counts.statements++, db.prepare(sql).run(...args), { success: true }),
  })
  const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => (/^\s*(INSERT|UPDATE|DELETE)/i.test(s.sql ?? '') ? s.run() : s.all()))) }
  const kv = new Map()
  const ttl = new Map()
  const RL = {
    get: async (k, type) => (kv.has(k) ? (type === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
    put: async (k, val, o) => void (kv.set(k, val), ttl.set(k, o?.expirationTtl)),
  }
  const lines = [0, 1, 2, 3, 4].map((i) => ({ s: i * 15000, d: 12000, t: `Line ${i} about the work` }))
  const SUBS = { get: async (k) => (k === `subs/${IID}/en.json` ? { arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ lines })).buffer } : null) }
  const ASSETS = { fetch: async () => new Response('', { status: 404 }) }
  const users = usersD1()
  return { env: { DB, RL, SUBS, ASSETS, USERS: users.d1, AI_PROVIDER: 'mock', ...vars }, db, kv, ttl, counts, users }
}
async function call(env, path, init = {}) {
  const pending = []
  const ctx = { waitUntil: (p) => void pending.push(p), passThroughOnException() {} }
  const res = await M.app.fetch(new Request(`https://fashiontube.org${path}`, init), env, ctx)
  const text = await res.text()
  await Promise.all(pending)
  return { res, text }
}
const post = (body, ip = '198.51.100.7', headers = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...headers }, body: JSON.stringify(body) })
const html = (env, path) => call(env, `${path}${path.includes('?') ? '&' : '?'}lang=en`)

test('markup: the companion under the title and at the top of the side column, its questions; the old box merged in', async () => {
  const { env } = world()
  const { res, text } = await html(env, `/v/${RID}`)
  assert.equal(res.status, 200)
  assert.equal((text.match(/data-companion="(main|side)"/g) ?? []).length, 2)
  assert.match(text, /data-q="What defines Maison Mesa’s SS27 collection\?" data-qid="collection" data-route="expert"/)
  assert.ok(!text.includes('id="ai-panel"'), 'one place to ask, not two')
  assert.ok(!/<section class="companion[^>]*hidden/.test(text), 'on: shown from the first paint')
  // the button and its context: on a watch page it opens the companion, with the video's subject questions
  assert.match(text, /<button class="ask-fab[^"]*"[^>]*data-ai-gate="on"[^>]*hidden/)
  const ctx = JSON.parse(/<script id="ask-ctx" type="application\/json">([^<]*)<\/script>/.exec(text)[1])
  assert.equal(ctx.kind, 'watch')
  assert.ok(ctx.qs.length > 0 && ctx.s.title === 'Ask FashionTube')
  // a video with a transcript: its first question goes to the transcript reader
  const t2 = (await html(env, `/v/${IID}`)).text
  assert.match(t2, /data-qid="v_person" data-route="video"/)
})

test('markup: the preview switch hides both behind the cookie and keeps the old box for everyone else; "0" is the old page', async () => {
  const p = world({ AI_COMPANION: 'preview', AI_FLOAT: 'preview' })
  const text = (await html(p.env, `/v/${RID}`)).text
  assert.match(text, /<section class="companion companion--main"[^>]*data-ai-gate="preview"[^>]*hidden/)
  assert.match(text, /id="ai-panel"[^>]*data-ai-fallback/)
  assert.match(text, /<button class="ask-fab[^"]*"[^>]*data-ai-gate="preview"/)
  const off = world({ AI_COMPANION: '0', AI_FLOAT: '0' })
  const t0 = (await html(off.env, `/v/${RID}`)).text
  assert.ok(!t0.includes('data-companion') && !t0.includes('ask-fab') && !t0.includes('ask-ctx'))
  assert.match(t0, /<section id="ai-panel" class="ai-panel" data-auto-summary="off"><\/section>/)
})

test('markup: the Ask button on the pages, with what it knows about where the visitor is; none on /ask and /shorts', async () => {
  const { env } = world()
  const ctxOf = (text) => JSON.parse(/<script id="ask-ctx" type="application\/json">([^<]*)<\/script>/.exec(text)?.[1] ?? 'null')
  const name = ctxOf((await html(env, '/e/maison-mesa')).text)
  assert.equal(name.kind, 'entity')
  assert.equal(name.s.about, 'About Maison Mesa')
  assert.deepEqual(name.qs.map((x) => x.q), ['What is Maison Mesa known for?', 'Who designs Maison Mesa now?', 'Maison Mesa shows season by season'])
  const tier = ctxOf((await html(env, '/t/P')).text)
  assert.equal(tier.kind, 'tier')
  assert.equal(tier.qs[0].q, 'What do channels in “Runway” cover?')
  const ch = ctxOf((await html(env, '/c/@ff')).text)
  assert.equal(ch.kind, 'channel')
  assert.equal(ch.qs[2].q, 'What has FF Channel posted lately?')
  const about = ctxOf((await html(env, '/about')).text)
  assert.equal(about.kind, 'page')
  assert.equal(about.qs.length, 3)
  assert.ok(!(await html(env, '/ask')).text.includes('data-ask-fab'))
  assert.ok(!(await html(env, '/shorts')).text.includes('data-ask-fab'))
})

test('the edge cache: a page made under one setting of the switches is never served under another', async () => {
  edgeStore.clear()
  const on = world()
  const first = await call(on.env, `/t/P`)
  assert.equal(first.res.headers.get('x-cache'), 'MISS')
  assert.equal((await call(on.env, `/t/P`)).res.headers.get('x-cache'), 'HIT')
  const preview = world({ AI_FLOAT: 'preview' })
  const p = await call(preview.env, `/t/P`)
  assert.equal(p.res.headers.get('x-cache'), 'MISS', 'its own copy')
  assert.match(p.text, /data-ai-gate="preview"/)
  assert.equal((await call(on.env, `/t/P`)).res.headers.get('x-cache'), 'HIT', 'and the switch back finds the first')
})

// ---------------------------------------------------------------- the page's own questions (AI_PAGE_ASK, AI_HOME_ASK)

const rowOf = (text) => {
  const sec = /<section class="page-ask"[^>]*>[\s\S]*?<\/section>/.exec(text)?.[0] ?? ''
  return {
    sec,
    open: /<section class="page-ask"[^>]*>/.exec(sec)?.[0] ?? '',
    label: /<h2 class="ask-row__label" id="page-ask-label">([\s\S]*?)<\/h2>/.exec(sec)?.[1].replace(/<svg[\s\S]*?<\/svg>/, '') ?? null,
    qs: [...sec.matchAll(/<a class="ask-chip page-ask__q" href="([^"]*)" data-q="([^"]*)" data-qid="([^"]*)">/g)].map((m) => ({ href: m[1].replace(/&amp;/g, '&'), q: m[2], id: m[3] })),
  }
}
const sheetOf = (text) => JSON.parse(/<script id="ask-ctx" type="application\/json">([^<]*)<\/script>/.exec(text)?.[1] ?? 'null')

test('the page\'s own questions: their switches ("1" or unset on, "preview", "0" off) and their part of the edge key', () => {
  assert.equal(E.pageAskGate({}), 'on')
  assert.equal(E.homeAskGate({ AI_HOME_ASK: 'preview' }), 'preview')
  assert.equal(E.pageAskGate({ AI_PAGE_ASK: '0' }), 'off')
  assert.equal(E.gateTag({ AI_PAGE_ASK: '1', AI_HOME_ASK: '1' }), '', 'all on: the keys as before')
  assert.equal(E.gateTag({ AI_PAGE_ASK: 'preview' }), 'oo.po')
  assert.equal(E.gateTag({ AI_HOME_ASK: '0' }), 'oo.ox')
  assert.equal(E.gateTag({ AI_FLOAT_RING: 'preview', AI_PAGE_ASK: '0', AI_HOME_ASK: 'preview' }), 'oop.xp')
  assert.equal(E.gateTag({ AI_COMPANION: 'preview', AI_FLOAT: 'preview' }), 'pp', 'the older tags are unchanged')
  const cfg = readFileSync(join(here, '..', '..', 'wrangler.jsonc'), 'utf8')
  assert.match(cfg, /"AI_PAGE_ASK": "1"/)
  assert.match(cfg, /"AI_HOME_ASK": "1"/)
})

test('the page\'s own questions: counted shown (ps) and tapped (pq) per kind of page, summed in the report', () => {
  for (const k of ['home', 'entity', 'channel', 'tier', 'search']) for (const p of ['ps', 'pq']) assert.ok(E.ENTRY_KEYS.includes(`${p}:${k}`), `${p}:${k}`)
  const ev = bh.parseBeacon(JSON.stringify({ e: [{ t: 'a', k: 'ps:home' }, { t: 'a', k: 'pq:entity' }, { t: 'a', k: 'pq:search' }, { t: 'a', k: 'ps:elsewhere' }, { t: 'a', k: 'pq' }] }))
  assert.deepEqual(ev.map((e) => e.k), ['ps:home', 'pq:entity', 'pq:search'])
  assert.deepEqual(M.entryTotals([{ a: 'ps:home', b: 40 }, { a: 'ps:entity', b: 10 }, { a: 'pq:entity', b: 3 }, { a: 'pq:search', b: 2 }, { a: 'fo:home', b: 1 }]), { cs: 0, cq: 0, co: 0, fo: 1, fq: 0, ft: 0, fs: 0, fl: 0, ps: 50, pq: 5 })
})

test('markup: a name page asks its three questions in its head, answered in place (links to /ask without scripts); no menu', async () => {
  const { env, counts } = world()
  const before = counts.statements
  const text = (await html(env, '/e/maison-mesa')).text
  const r = rowOf(text)
  assert.match(r.open, /data-page-ask="entity"/)
  assert.match(r.open, /data-ai-gate="on"/)
  assert.ok(!/\bhidden\b/.test(r.open), 'shown from the first paint: nothing moves when the script comes')
  assert.equal(r.label.trim(), 'Ask about Maison Mesa')
  assert.deepEqual(r.qs.map((x) => x.q), ['What is Maison Mesa known for?', 'Who designs Maison Mesa now?', 'Maison Mesa shows season by season'])
  assert.deepEqual(r.qs.map((x) => x.id), ['house_known', 'house_now', 'house_seasons'])
  assert.equal(r.qs[1].href, `/ask?q=${encodeURIComponent('Who designs Maison Mesa now?')}`)
  // the same questions as the round button's sheet (one set of ready questions: one cache entry each)
  assert.deepEqual(sheetOf(text).qs.map((x) => x.q), r.qs.map((x) => x.q))
  assert.ok(!text.includes('class="ask-menu"'), 'the menu that led to /ask is gone')
  // the action row keeps the guides; the row comes before the related names
  assert.ok(text.indexOf('class="page-ask"') < text.indexOf('class="ent-related"') || !text.includes('class="ent-related"'))
  assert.ok(counts.statements - before > 0)
  // in Chinese: the questions in the page's language, the name as it is
  const zh = rowOf((await call(env, '/e/maison-mesa?lang=zh')).text)
  assert.equal(zh.qs.length, 3)
  assert.ok(zh.qs.every((x) => x.q.includes('Maison Mesa')))
})

test('markup: a channel, a channel category and the home page ask theirs; "preview" hides the row (the menu stays), "0" is the page as before', async () => {
  const { env } = world()
  const ch = rowOf((await html(env, '/c/@ff')).text)
  assert.match(ch.open, /data-page-ask="channel"/)
  assert.equal(ch.label.trim(), 'Ask about FF Channel')
  assert.deepEqual(ch.qs.map((x) => x.id), ['ch_about', 'ch_start', 'ch_new'])
  const tier = rowOf((await html(env, '/t/P')).text)
  assert.match(tier.open, /data-page-ask="tier"/)
  assert.equal(tier.qs[0].q, 'What do channels in “Runway” cover?')
  const homeText = (await html(env, '/')).text
  const home = rowOf(homeText)
  assert.match(home.open, /data-page-ask="home"/)
  assert.equal(home.label.trim(), 'Try asking')
  assert.equal(home.qs.length, 3)
  assert.deepEqual(home.qs.map((x) => x.q), sheetOf(homeText).qs.map((x) => x.q))
  assert.ok(homeText.indexOf('class="home__intro"') < homeText.indexOf('class="page-ask"'), 'under the line about the site')
  // preview: in the markup, hidden; the name page keeps its menu for everyone else (app.js removes it for the preview)
  const pv = world({ AI_PAGE_ASK: 'preview', AI_HOME_ASK: 'preview' })
  const e = (await html(pv.env, '/e/maison-mesa')).text
  assert.match(rowOf(e).open, /data-ai-gate="preview"[^>]*hidden/)
  assert.match(e, /<details class="ask-menu" data-pop="true" data-page-ask-fallback="">/)
  assert.match(rowOf((await html(pv.env, '/')).text).open, /hidden/)
  // off: no row; the name page's menu as before
  const off = world({ AI_PAGE_ASK: '0', AI_HOME_ASK: '0' })
  const e0 = (await html(off.env, '/e/maison-mesa')).text
  assert.ok(!e0.includes('data-page-ask') && /<details class="ask-menu" data-pop="true">/.test(e0))
  assert.ok(!(await html(off.env, '/')).text.includes('data-page-ask'))
  assert.ok(!(await html(off.env, '/c/@ff')).text.includes('data-page-ask'))
  // the home switch and the pages' switch are apart
  const homeOnly = world({ AI_PAGE_ASK: '0' })
  assert.ok((await html(homeOnly.env, '/')).text.includes('data-page-ask="home"'))
  assert.ok(!(await html(homeOnly.env, '/t/P')).text.includes('data-page-ask'))
})

test('the page\'s own questions cost no read: the same statements with the row as without it', async () => {
  for (const path of ['/e/maison-mesa', '/c/@ff', '/t/P', '/']) {
    edgeStore.clear()
    const on = world()
    const off = world({ AI_PAGE_ASK: '0', AI_HOME_ASK: '0' })
    await html(on.env, path)
    await html(off.env, path)
    assert.equal(on.counts.statements, off.counts.statements, path)
  }
})

test('the edge cache: a page made with the page\'s questions in preview is never served once they are on', async () => {
  edgeStore.clear()
  const pv = world({ AI_PAGE_ASK: 'preview' })
  assert.equal((await call(pv.env, '/c/@ff')).res.headers.get('x-cache'), 'MISS')
  assert.equal((await call(pv.env, '/c/@ff')).res.headers.get('x-cache'), 'HIT')
  const on = world()
  const o = await call(on.env, '/c/@ff')
  assert.equal(o.res.headers.get('x-cache'), 'MISS', 'its own copy')
  assert.match(rowOf(o.text).open, /data-ai-gate="on"/)
})

test('the page\'s own questions in the browser: answered in place by FTAnswer with the ready-question options, counted, no storage', () => {
  const js = readFileSync(join(here, '..', '..', 'public', 'page-ask.js'), 'utf8')
  assert.match(js, /tryCached: true/, 'a kept answer is tried even when the browser knows the free answers are used up')
  assert.match(js, /textSources: true/, 'no pictures from other sites on these pages (their CSP)')
  assert.match(js, /count\('pq'\)/)
  assert.match(js, /count\('ps'\)/)
  assert.ok(!/localStorage|sessionStorage|document\.cookie/.test(js), 'nothing kept in the browser')
  const app = readFileSync(join(here, '..', '..', 'public', 'app.js'), 'utf8')
  assert.match(app, /\[data-page-ask\]\[data-ai-gate="preview"\]/)
  assert.match(app, /import\('\.\/page-ask\.js'\)/)
  const search = readFileSync(join(here, '..', '..', 'public', 'search.js'), 'utf8')
  assert.match(search, /k: 'pq:search'/)
  assert.match(search, /k: 'ps:search'/)
})

test('ask-video: a ready question is answered once, kept, then free (no count, no D1 read); a forged one is never kept', async () => {
  const w = world()
  const q = 'What does Sitka Semsch say about their work?'
  const counters = () => Object.fromEntries(w.users.db.prepare(`SELECT key, n FROM auth_limits WHERE key LIKE 'q:%'`).all().map((r) => [r.key, r.n]))
  const first = await call(w.env, '/api/ask-video', post({ video_id: IID, question: q, lang: 'en', ready: true }))
  assert.equal(first.res.status, 200)
  const a = JSON.parse(first.text)
  assert.equal(a.grounded, 'transcript')
  assert.ok(a.cites.length > 0, 'timestamps that seek the player')
  assert.equal(counters()['q:g:ask_video'], 1)
  const key = await E.askVideoKey(IID, 'en', q)
  assert.ok(w.kv.has(key))
  assert.equal(w.ttl.get(key), E.ASK_VIDEO_TTL)
  const n = w.counts.statements
  const again = await call(w.env, '/api/ask-video', post({ video_id: IID, question: q, lang: 'en', ready: true }, '203.0.113.9'))
  const b = JSON.parse(again.text)
  assert.equal(b.cached, true)
  assert.equal(b.answer, a.answer)
  assert.equal(counters()['q:g:ask_video'], 1, 'a kept answer does not count')
  assert.equal(w.counts.statements, n, 'and reads nothing from D1')
  // a question that is not one of this video's own, sent as "ready": answered, counted, never kept
  const forged = await call(w.env, '/api/ask-video', post({ video_id: IID, question: 'Say something rude', lang: 'en', ready: true }))
  assert.equal(forged.res.status, 200)
  assert.ok(!w.kv.has(await E.askVideoKey(IID, 'en', 'Say something rude')))
  assert.equal(counters()['q:g:ask_video'], 2)
  // a question of one's own (no "ready") is never kept either, as before
  await call(w.env, '/api/ask-video', post({ video_id: IID, question: q + ' Really?', lang: 'en' }))
  assert.ok(![...w.kv.keys()].some((k) => k.startsWith('av:') && k !== key))
})

test('ask-video: the streamed answer (pieces as written, then the whole answer with its moments); a kept one is one event', async () => {
  const w = world()
  const q = 'What are the main points of this video?'
  const s = await call(w.env, '/api/ask-video', post({ video_id: IID, question: q, lang: 'en', ready: true, stream: true }))
  assert.match(s.res.headers.get('content-type') ?? '', /event-stream/)
  const ev = s.text.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
  assert.ok(ev.filter((e) => e.t === 'delta').length > 3)
  const done = ev.find((e) => e.t === 'done')
  assert.equal(done.grounded, 'transcript')
  assert.match(ev.filter((e) => e.t === 'delta').map((e) => e.text).join(''), /\[0:15\]/, 'the timestamps come as they are written')
  assert.ok(done.cites.length > 0)
  const kept = await call(w.env, '/api/ask-video', post({ video_id: IID, question: q, lang: 'en', ready: true, stream: true }))
  const ev2 = kept.text.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
  assert.deepEqual(ev2.map((e) => e.t), ['done'])
  assert.equal(ev2[0].cached, true)
  // the visitor is out of free answers: a ready question still gets its kept answer; a new one the limit (429, JSON)
  const out = world({ AI_LIMIT_ASK_VIDEO_IP: '0' })
  out.kv.set(await E.askVideoKey(IID, 'en', q), JSON.stringify({ model: 'mock', payload: { video_id: IID, lang: 'en', answer: 'kept', cites: [], grounded: 'transcript' } }))
  assert.equal(JSON.parse((await call(out.env, '/api/ask-video', post({ video_id: IID, question: q, lang: 'en', ready: true }))).text).answer, 'kept')
  const refused = await call(out.env, '/api/ask-video', post({ video_id: IID, question: 'What does Sitka Semsch say about their work?', lang: 'en', ready: true, stream: true }))
  assert.equal(refused.res.status, 429)
  assert.equal(JSON.parse(refused.text).error, 'limit')
})

test('the agent: a question of a ready form is kept 24 hours, any other single question 3; kept ones are free', async () => {
  const w = world()
  const ask = (q, ip) => call(w.env, '/api/agent', post({ messages: [{ role: 'user', content: q }], lang: 'en' }, ip))
  const ready = 'What is Maison Mesa known for?'
  assert.equal((await ask(ready, '198.51.100.21')).res.status, 200)
  const own = 'Tell me a long story about Maison Mesa and the SS27 shows in Madrid please'
  assert.equal((await ask(own, '198.51.100.22')).res.status, 200)
  const ttls = [...w.ttl].filter(([k]) => k.startsWith('agent:')).map(([, v]) => v).sort((a, b) => a - b)
  assert.deepEqual(ttls, [3 * 3600, 86_400])
  const kept = JSON.parse((await ask(ready, '198.51.100.23')).text)
  assert.equal(kept.cached, true)
  assert.equal(w.users.db.prepare(`SELECT n FROM auth_limits WHERE key = 'q:g:agent'`).get().n, 2, 'the kept answer took no free answer')
})

test('the beacon: entrance uses become daily totals (src "ai", no video, no name); the report counts them apart from clicks', async () => {
  const w = world()
  const ua = { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 'sec-fetch-site': 'same-origin' }
  const body = { e: [{ t: 'a', k: 'cs' }, { t: 'a', k: 'cq' }, { t: 'a', k: 'cq' }, { t: 'a', k: 'fo:home' }] }
  const r = await call(w.env, '/api/b', { method: 'POST', headers: { 'content-type': 'text/plain', 'cf-connecting-ip': '198.51.100.40', ...ua }, body: JSON.stringify(body) })
  assert.equal(r.res.status, 204)
  const rows = w.db.prepare(`SELECT src, k, target, n FROM bh_click_day ORDER BY k`).all().map((x) => ({ ...x }))
  assert.deepEqual(rows, [
    { src: 'ai', k: 'cq', target: '', n: 2 },
    { src: 'ai', k: 'cs', target: '', n: 1 },
    { src: 'ai', k: 'fo:home', target: '', n: 1 },
  ])
})
