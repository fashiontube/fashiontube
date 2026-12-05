// Unit checks for the agent's pure modules (no framework). Run: node src/ai/agent.test.mjs  (Node 22.6+ strips types)
//   protocol.ts    tool-call / final parser
//   embed-text.ts  embedding text builder, metadata, "since"
//   rank.ts        RRF, mean vector, diversity, interleave, learning-path stages
//   agent-mock.ts  the dev mock speaks the protocol (and its output parses)
//   bridge.ts      web -> library terms (shows, people, names), slugs, title matches
//   stream.ts      event lines, the incremental answer reader, model stream chunks
//   route.ts       which lookups run before the first model call (v5: routing by need, off topic)
//   answer.ts      question language, relevance gate + library strength, blocks, Play all, kind, the conversation
import assert from 'node:assert/strict'
import { jsonSpans, parseAgentReply, repairJson, stripThink, toolCallJson } from './protocol.ts'
import { buildEmbedText, cleanDescription, embedMeta, numToIso, pubNum, sinceNum, TIER_NAMES, wellFormed } from './embed-text.ts'
import { byScore, diversify, interleave, meanVector, pathStage, rrf } from './rank.ts'
import { mockAgentReply, NO_MORE_TOOLS } from './agent-mock.ts'
import { bridgeTerms, houseIn, isShowTerm, personCandidates, showTerms, termMatch, termSlugs } from './bridge.ts'
import { decodeEvent, encodeEvent, FinalStream, SSE_HEADERS, SSE_PAD, sseData, textChunks } from './stream.ts'
import { channelName, isOffTopic, pathTopic, planRoute } from './route.ts'
import { blockHint, cleanBlock, cleanBlocks, shortsGate, tieNote, gateAnchors, isRelevant, kindOf, labShape, missingPins, normalizeMessages, playOf, questionLang, strengthOf, subjectWords } from './answer.ts'
import { parseWebCites } from './text.ts'

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}
const KNOWN = new Set(['search_videos', 'get_channel', 'list_tier', 'explain_term', 'recommend', 'learning_path', 'whats_hot', 'web_search'])
const P = (s) => parseAgentReply(s, KNOWN)

// ---------------------------------------------------------------- protocol

test('protocol: plain tool call and final', () => {
  assert.deepEqual(P('{"tool": "search_videos", "args": {"query": "couture basics", "k": 5}}'), {
    kind: 'tool',
    tool: 'search_videos',
    args: { query: 'couture basics', k: 5 },
  })
  assert.deepEqual(P('{"final": "Start with [v:abcdefghijk]."}'), { kind: 'final', text: 'Start with [v:abcdefghijk].' })
})

test('protocol: <think> blocks (closed, unclosed, lone closing tag)', () => {
  assert.equal(stripThink('<think>hmm {"tool":"x"}</think>\n{"final":"hi"}'), '{"final":"hi"}')
  assert.equal(stripThink('reasoning about it {"tool": "nope"}\n</think>\n\n{"final":"ok"}'), '{"final":"ok"}')
  assert.equal(stripThink('{"final":"a"}<think>started thinking and got cut'), '{"final":"a"}')
  assert.deepEqual(P('<think>I should search.</think>{"tool":"search_videos","args":{"query":"bias cut"}}'), {
    kind: 'tool',
    tool: 'search_videos',
    args: { query: 'bias cut' },
  })
  assert.equal(P('Let me think.</think>{"final": "Done"}').text, 'Done')
})

test('protocol: code fences and prose around the JSON', () => {
  const r = P('Sure! I will look that up.\n```json\n{"tool": "explain_term", "args": {"term": "deconstruction"}}\n```\nOne moment.')
  assert.deepEqual(r, { kind: 'tool', tool: 'explain_term', args: { term: 'deconstruction' } })
  assert.equal(P('```\n{"final": "fenced answer"}\n```').text, 'fenced answer')
})

test('protocol: raw newlines in strings, trailing commas', () => {
  assert.equal(repairJson('{"a": "x\ny",}'), '{"a": "x\\ny"}')
  const r = P('{"final": "1. first [v:aaaaaaaaaaa]\n2. second [v:bbbbbbbbbbb]",}')
  assert.equal(r.kind, 'final')
  assert.equal(r.text, '1. first [v:aaaaaaaaaaa]\n2. second [v:bbbbbbbbbbb]')
})

test('protocol: alternative shapes (OpenAI, ReAct, wrappers, flattened, arrays)', () => {
  assert.deepEqual(P('{"name": "list_tier", "arguments": "{\\"tier\\": \\"P\\"}"}'), { kind: 'tool', tool: 'list_tier', args: { tier: 'P' } })
  assert.deepEqual(P('{"tool_call": {"name": "get_channel", "arguments": {"handle": "@showstudio"}}}'), {
    kind: 'tool',
    tool: 'get_channel',
    args: { handle: '@showstudio' },
  })
  assert.deepEqual(P('{"action": "search_videos", "action_input": "tweed jackets"}'), { kind: 'tool', tool: 'search_videos', args: { query: 'tweed jackets' } })
  assert.deepEqual(P('{"action": "Final Answer", "action_input": "All done"}'), { kind: 'final', text: 'All done' })
  assert.deepEqual(P('{"tool": "learning_path", "topic": "tailoring"}'), { kind: 'tool', tool: 'learning_path', args: { topic: 'tailoring' } })
  assert.deepEqual(P('{"tool": "Search-Videos", "args": {"query": "x"}}'), { kind: 'tool', tool: 'search_videos', args: { query: 'x' } })
  // several calls at once: the first is the reply, the others ride along (run side by side)
  assert.deepEqual(P('[{"tool": "recommend", "args": {"k": 3}}, {"tool": "list_tier", "args": {"tier": "B"}}]'), {
    kind: 'tool',
    tool: 'recommend',
    args: { k: 3 },
    more: [{ tool: 'list_tier', args: { tier: 'B' } }],
  })
  assert.deepEqual(P('{"function": {"name": "recommend", "arguments": {}}}'), { kind: 'tool', tool: 'recommend', args: {} })
  assert.equal(P('{"answer": {"text": "nested"}}').text, 'nested')
})

test('protocol: JSON facts in prose are not tool calls', () => {
  const r = P('Dior was founded in 1946. {"name": "Dior", "founded": 1946} See [v:abcdefghijk].')
  assert.equal(r.kind, 'final')
  assert.match(r.text, /^Dior was founded/)
  // "[1]" or "[v:…]" spans are not JSON objects
  assert.equal(P('1. Watch [v:abcdefghijk] first [1].').kind, 'final')
})

test('protocol: plain text and truncated finals', () => {
  assert.deepEqual(P('Couture means made to measure by hand. [v:abcdefghijk]'), { kind: 'final', text: 'Couture means made to measure by hand. [v:abcdefghijk]' })
  assert.equal(P('{"final": "This answer was cut off because max_tok').text, 'This answer was cut off because max_tok')
  assert.equal(P('{"final": "line one\nline \\"two\\"').text, 'line one\nline "two"')
  assert.equal(P('').text, '')
})

test('protocol: jsonSpans skips strings and resumes after an unterminated span', () => {
  assert.deepEqual(jsonSpans('a {"x": "}"} b [1, 2]'), ['{"x": "}"}', '[1, 2]'])
  const spans = jsonSpans('{"tool": "x", "args": {"q": "unfinished')
  assert.equal(spans[0], '{"tool": "x", "args": {"q": "unfinished')
  assert.deepEqual(JSON.parse(toolCallJson('search_videos', { query: 'q' })), { tool: 'search_videos', args: { query: 'q' } })
})

// ---------------------------------------------------------------- embed text

test('embed text: title + channel + tier + summary + 300 chars of description', () => {
  const desc = `Our Fall/Winter 2025 collection, shown in Paris.\nhttps://dior.com/shop\nFollow us on Instagram: @dior\n#runway #couture\n00:00 Intro\n${'Silk faille and wool crepe. '.repeat(30)}`
  const t = buildEmbedText({ title: '  Dior Haute Couture  FW25 ', channel_name: 'Dior', tier: 'K', summary_en: 'The full show.', summary_zh: '完整秀场。', description: desc })
  const lines = t.split('\n')
  assert.equal(lines[0], 'Dior Haute Couture FW25')
  assert.equal(lines[1], 'Channel: Dior')
  assert.equal(lines[2], `Tier: ${TIER_NAMES.K}`)
  assert.equal(lines[3], 'The full show.')
  assert.ok(!/https?:|@dior|#runway|00:00|Follow us/.test(lines[4]), lines[4])
  assert.match(lines[4], /^Our Fall\/Winter 2025 collection, shown in Paris\. runway couture Intro Silk faille/)
  assert.ok(lines[4].length <= 300)
  assert.ok(!lines[4].endsWith(' '))
})

test('embed text: a cut through an emoji leaves no half character', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  for (let pad = 290; pad <= 300; pad++) {
    const desc = 'あ'.repeat(pad) + '🥹🥹🥹🥹'
    assert.ok(!lone.test(cleanDescription(desc)), `pad ${pad}`)
    assert.ok(!lone.test(buildEmbedText({ title: 't', channel_name: 'c', tier: 'Y', description: desc })), `pad ${pad}`)
  }
  assert.ok(!lone.test(buildEmbedText({ title: 'y'.repeat(1999) + '🥹', channel_name: null, tier: null })))
  assert.equal(wellFormed('a\ud83eb'), 'ab')
  assert.equal(wellFormed('a🥹b'), 'a🥹b')
})

test('embed text: zh summary fallback, missing parts, unknown tier, cap', () => {
  assert.equal(buildEmbedText({ title: '高定入门', channel_name: null, tier: 'K', summary_zh: '讲解高级定制的历史。', description: null }), `高定入门\nTier: ${TIER_NAMES.K}\n讲解高级定制的历史。`)
  assert.equal(buildEmbedText({ title: 'x', channel_name: 'c', tier: '?', description: '' }), 'x\nChannel: c')
  assert.ok(buildEmbedText({ title: 'y'.repeat(5000), channel_name: 'c', tier: 'A' }).length <= 2000)
  assert.equal(cleanDescription('Subscribe: bit\nShop now\nA real sentence here.'), 'A real sentence here.')
})

test('embed metadata + dates', () => {
  assert.deepEqual(embedMeta({ channel_id: 'UCabc', tier: 'P', published_at: '2026-10-30T12:00:00Z', channel_language: 'fr' }), {
    channel_id: 'UCabc',
    tier: 'P',
    published_at: 20261030,
    lang: 'fr',
  })
  assert.equal(embedMeta({ channel_id: 'UCx', tier: null, published_at: null, channel_language: 'multi' }).lang, 'multi')
  assert.equal(embedMeta({ channel_id: 'UCx', tier: null, published_at: null, channel_language: null }).lang, 'und')
  assert.equal(pubNum('2008-11-21T14:54:41Z'), 20081121)
  assert.equal(pubNum(null), 0)
  assert.equal(numToIso(20261027), '2026-10-27')
  const now = Date.parse('2026-11-03T15:00:00Z')
  assert.equal(sinceNum('7d', now), 20261027)
  assert.equal(sinceNum('2w', now), 20261020)
  assert.equal(sinceNum('this week', now), 20261027)
  assert.equal(sinceNum('本周', now), 20261027)
  assert.equal(sinceNum('3个月', now), 20260805)
  assert.equal(sinceNum('2026-9-1', now), 20260901)
  assert.equal(sinceNum('2024', now), 20240101)
  assert.equal(sinceNum('soon', now), null)
  assert.equal(sinceNum(undefined, now), null)
})

// ---------------------------------------------------------------- rank

test('rank: RRF fuses lists, weights, dedupes within a list', () => {
  const s = rrf([
    ['a', 'b', 'c'],
    ['c', 'a', 'd'],
  ])
  assert.deepEqual(byScore(s), ['a', 'c', 'b', 'd'])
  const w = rrf([['x'], ['y']], 60, [1, 0.5])
  assert.ok(w.get('x') > w.get('y'))
  assert.equal(rrf([['a', 'a']]).get('a'), 1 / 61)
})

test('rank: mean vector is normalized; diversify keeps order, then fills', () => {
  const m = meanVector([
    [1, 0],
    [0, 2],
  ])
  assert.ok(Math.abs(m[0] - Math.SQRT1_2) < 1e-9 && Math.abs(m[1] - Math.SQRT1_2) < 1e-9)
  assert.deepEqual(meanVector([]), [])
  const items = ['a1', 'a2', 'a3', 'b1', 'a4', 'c1'].map((id) => ({ id, ch: id[0] }))
  assert.deepEqual(
    diversify(items, (x) => x.ch, 2, 4).map((x) => x.id),
    ['a1', 'a2', 'b1', 'c1'],
  )
  assert.deepEqual(
    diversify(items, (x) => x.ch, 1, 5).map((x) => x.id),
    ['a1', 'b1', 'c1', 'a2', 'a3'],
  )
  assert.deepEqual(interleave(['a', 'b', 'c'], ['x', 'a']), ['a', 'x', 'b', 'c'])
  assert.deepEqual(['A', 'S', 'K', 'B', 'C'].sort((x, y) => pathStage(x) - pathStage(y)), ['B', 'C', 'S', 'A', 'K'])
})

// ---------------------------------------------------------------- mock agent (dev) speaks the protocol

test('mock agent: tool call, then a final that cites what it saw', () => {
  const q = [{ role: 'user', content: 'Build me a path to understand tailoring' }]
  const first = P(mockAgentReply(q, 'en'))
  assert.equal(first.kind, 'tool')
  assert.equal(first.tool, 'learning_path')
  assert.match(first.args.topic, /tailoring/)
  const after = [
    ...q,
    { role: 'assistant', content: toolCallJson(first.tool, first.args) },
    { role: 'user', content: 'TOOL RESULT learning_path {}: 3 videos\n[v:aaaaaaaaaaa] A\n[v:bbbbbbbbbbb] B\n[v:ccccccccccc] C' },
  ]
  const fin = P(mockAgentReply(after, 'en'))
  assert.equal(fin.kind, 'final')
  assert.match(fin.text, /1\. .*\[v:aaaaaaaaaaa\]\n2\. .*\[v:bbbbbbbbbbb\]/)
})

test('mock agent: greeting -> direct final; tool choice by keywords; #loop never stops', () => {
  assert.equal(P(mockAgentReply([{ role: 'user', content: '你好' }], 'zh')).kind, 'final')
  const pick = (s) => P(mockAgentReply([{ role: 'user', content: s }], 'zh'))
  assert.deepEqual(pick('这周有哪些秀'), { kind: 'tool', tool: 'search_videos', args: { query: 'runway show', tier: 'P', since: '7d', k: 8 } })
  assert.deepEqual(pick('本周时尚圈有什么热点'), { kind: 'tool', tool: 'whats_hot', args: { days: 7, k: 5 } })
  assert.equal(pick("What's trending in fashion this week?").tool, 'whats_hot')
  assert.equal(pick("What is deconstruction in Margiela's work?").tool, 'explain_term')
  assert.equal(pick('给我入门高定的 5 条视频').tool, 'learning_path')
  assert.equal(pick('推荐几条适合我的').tool, 'recommend')
  assert.equal(pick('@showstudio 是什么频道').tool, 'get_channel')
  assert.equal(pick('tier W').tool, 'list_tier')
  assert.equal(pick('bias cut gowns').tool, 'search_videos')
  assert.deepEqual(pick('Who is the creative director of Chanel now?'), { kind: 'tool', tool: 'web_search', args: { query: 'Who is the creative director of Chanel now?' } })
  assert.deepEqual(pick('总结一下 https://www.vogue.com/article/x 并推荐相关视频').args, { query: '总结一下 并推荐相关视频', url: 'https://www.vogue.com/article/x' })
  const webDone = [
    { role: 'user', content: 'Chanel news' },
    { role: 'assistant', content: '{}' },
    { role: 'user', content: 'TOOL RESULT web_search {}: Web answer (live web search …):\nBlazy.' },
  ]
  assert.match(P(mockAgentReply(webDone, 'en')).text, /comes from a web search/)
  const loop = [
    { role: 'user', content: 'bias cut #loop' },
    { role: 'assistant', content: '{}' },
    { role: 'user', content: `TOOL RESULT search_videos {}: 1 videos\n[v:aaaaaaaaaaa] A\n\n${NO_MORE_TOOLS}.` },
  ]
  assert.equal(P(mockAgentReply(loop, 'en')).kind, 'tool')
  const none = [
    { role: 'user', content: 'zzzz' },
    { role: 'assistant', content: '{}' },
    { role: 'user', content: 'TOOL RESULT search_videos {}: 0 videos found.' },
  ]
  assert.match(P(mockAgentReply(none, 'en')).text, /Nothing in the library fits.*tier C/)
})

// ---------------------------------------------------------------- the answer object, several calls, web marks

test('protocol: answer object (headline, next, names), headline only, cut-off answer keeps its headline', () => {
  assert.deepEqual(P('{"headline": "Blazy leads Chanel.", "final": "Body [v:abcdefghijk]", "next": ["Q1?", "Q1?", "Q2?", 3], "names": ["Chanel Cruise 2026/27"]}'), {
    kind: 'final',
    text: 'Body [v:abcdefghijk]',
    headline: 'Blazy leads Chanel.',
    next: ['Q1?', 'Q2?'],
    names: ['Chanel Cruise 2026/27'],
  })
  assert.deepEqual(P('{"headline": "Hi! Ask me about couture."}'), { kind: 'final', text: '', headline: 'Hi! Ask me about couture.' })
  const cut = P('{"headline": "Short \\"answer\\".", "final": "This was cut off by max_tok')
  assert.equal(cut.text, 'This was cut off by max_tok')
  assert.equal(cut.headline, 'Short "answer".')
  assert.equal(P('[{"tool": "search_videos", "args": {"query": "a"}}, {"tool": "explain_term", "args": {"term": "b"}}]').more.length, 1)
})

test('web marks: groups split, unknown letters dropped, no space before punctuation', () => {
  const L = new Set(['A', 'B'])
  assert.equal(parseWebCites('Blazy leads Chanel [w:A, w:C] .', L), 'Blazy leads Chanel [w:A].')
  assert.equal(parseWebCites('Shown in Sydney [w:B][w:Z].', L), 'Shown in Sydney [w:B].')
  assert.equal(parseWebCites('Nothing [w:Q] here', L), 'Nothing here')
})

// ---------------------------------------------------------------- web -> library bridge (terms)

test('bridge: shows from text and titles (house from the question when the text names none), split seasons, Chinese', () => {
  assert.deepEqual(showTerms('The latest show was the Cruise 2026/27 presentation in Sydney.', 'Chanel'), ['Chanel Cruise 2026/27'])
  assert.deepEqual(showTerms('The CHANEL Cruise 2026/27 show in Sydney', null), ['Chanel Cruise 2026/27'])
  assert.deepEqual(showTerms('Dior SS26 and Louis Vuitton Spring/Summer 2027; Show the Cruise 2025', null), ['Louis Vuitton Spring/Summer 2027', 'Dior Spring/Summer 2026'])
  assert.deepEqual(showTerms('香奈兒2026/27 Cruise 度假大秀從南法到南半球雪梨', null), ['Chanel Cruise 2026/27'])
  assert.deepEqual(showTerms('最近一场秀是 2026 年 11 月 5 日在悉尼发布的 2026/27 早春度假系列', 'Chanel'), ['Chanel Cruise 2026/27'])
  assert.deepEqual(showTerms('no season here, just 2026', 'Chanel'), [])
  assert.equal(houseIn('香奈儿现在的创意总监是谁？'), 'Chanel')
  assert.equal(houseIn("Who is Dior's creative director now?"), 'Dior')
  assert.equal(houseIn('nothing'), null)
})

test('bridge: people only next to a role word in the same sentence; a possessive ends the name', () => {
  const sydney = "Chanel staged its first Australian runway show, presenting Matthieu Blazy's Cruise 2026/27 collection at The Cutaway. Julia Nobis opened and closed. Guests included Margot Robbie, Nicole Kidman and Kylie Minogue, who performed."
  assert.deepEqual(personCandidates(sydney), ['Matthieu Blazy'])
  assert.deepEqual(personCandidates('Blazy was appointed in December 2024, succeeding Virginie Viard. Jonathan Anderson is Dior\'s creative director. Designer Dries van Noten retired.'), ['Virginie Viard', 'Jonathan Anderson', 'Dries van Noten'])
  const t = bridgeTerms({ question: '香奈儿现在的创意总监是谁？', webText: "Matthieu Blazy is Chanel's creative director [w:A]. The latest show was the Cruise 2026/27 presentation [w:B].", titles: ['The CHANEL Cruise 2026/27 show in Sydney'], names: ['Chanel Cruise 2026/27', 'Matthieu Blazy'] })
  assert.deepEqual(t, [
    { term: 'Chanel Cruise 2026/27', kind: 'named' },
    { term: 'Matthieu Blazy', kind: 'named' },
  ]) // the model's names first; the same terms found by rule are not repeated
})

test('bridge: slugs (suffixes, a split season by its own year, cruise <-> resort) and title matches', () => {
  const sl = termSlugs('Chanel Cruise 2026/27')
  for (const x of ['chanel-cruise-2026-27', 'chanel-cruise-2027-show', 'chanel-resort-2027', 'chanel-cruise-2027-fashion-show']) assert.ok(sl.includes(x), x)
  assert.ok(!sl.includes('chanel-cruise-2026')) // Cruise 2026 is the season before
  assert.ok(termSlugs('Dior Spring/Summer 2027').includes('dior-spring-2027-show'))
  assert.deepEqual(termSlugs('Matthieu Blazy'), ['matthieu-blazy'])
  assert.equal(termMatch('Chanel Cruise 2026/27'), 'title : ("chanel" AND ("cruise" OR "resort") AND ("2027" OR ("2026" AND "27")))')
  assert.equal(termMatch('Dior Spring/Summer 2027'), 'title : ("dior" AND "spring" AND "2027")')
  assert.equal(termMatch('Miami Art Week'), 'title : "miami art week"') // not a show: one phrase
  assert.equal(termMatch('Margiela'), null) // one word: too broad
  assert.equal(isShowTerm('Chanel Cruise 2026/27'), true)
  assert.equal(isShowTerm('Matthieu Blazy'), false)
})

// ---------------------------------------------------------------- streaming

test('stream: one JSON line per event with ms, padding first, headers keep Cloudflare from buffering', () => {
  const line = encodeEvent({ t: 'delta', f: 'body', text: 'a\nb "q"' }, Date.now() - 5)
  assert.ok(line.endsWith('\n'))
  assert.equal(line.split('\n').length, 2) // a newline inside the text stays escaped
  const ev = decodeEvent(line)
  assert.equal(ev.text, 'a\nb "q"')
  assert.ok(ev.ms >= 5)
  assert.equal(decodeEvent(SSE_PAD), null)
  assert.equal(decodeEvent('data: {"t":"done"}').t, 'done')
  assert.equal(decodeEvent('not json'), null)
  assert.match(SSE_HEADERS['Content-Type'], /text\/event-stream/)
  assert.match(SSE_HEADERS['Cache-Control'], /no-transform/)
  assert.ok(SSE_PAD.length > 2000)
})

test('stream: the answer object comes out as it is written; tool calls and other replies stay silent', () => {
  const run = (txt, step) => {
    const got = { headline: '', final: '' }
    const fs = new FinalStream((f, t) => (got[f] += t))
    for (let i = 0; i < txt.length; i += step) fs.push(txt.slice(i, i + step))
    return { state: fs.state, got, emitted: fs.emitted }
  }
  const reply = '<think>hmm</think>\n```json\n{"headline": "Blazy leads Chanel.", "final": "One [v:abcdefghijk]\\nTwo \\"q\\" \\u00e9", "next": ["a", {"x": "}"}], "names": ["Chanel Cruise 2026/27"]}\n```'
  for (const step of [1, 2, 7, 1000]) {
    const r = run(reply, step)
    assert.deepEqual(r.got, { headline: 'Blazy leads Chanel.', final: 'One [v:abcdefghijk]\nTwo "q" é' }, `step ${step}`)
    assert.equal(r.state, 'end')
  }
  assert.deepEqual(run('{"tool": "search_videos", "args": {"query": "x"}}', 3).got, { headline: '', final: '' })
  assert.equal(run('[{"tool": "a"}]', 3).state, 'off')
  assert.equal(run('Plain text answer.', 3).state, 'off')
  assert.equal(run('{"final": "cut off mid', 1).got.final, 'cut off mid')
  assert.deepEqual(sseData('{"response":"hi"}'), { text: 'hi' })
  assert.deepEqual(sseData('{"choices":[{"delta":{"content":"yo"}}]}'), { text: 'yo' })
  assert.deepEqual(sseData('{"choices":[{"delta":{"reasoning_content":"zz"}}],"usage":{"prompt_tokens":5}}'), { text: '', usage: { prompt_tokens: 5 } })
  assert.deepEqual(sseData('[DONE]'), { text: '', done: true })
  const text = 'One. Two? 三。四！\nfive'
  assert.deepEqual(textChunks(text), ['One. ', 'Two? ', '三。', '四！\n', 'five'])
  assert.equal(textChunks(text).join(''), text)
})

// ---------------------------------------------------------------- routing before the first model call

test('route: web + library side by side for current roles, news, dates, prices, links; a library search for the rest', () => {
  const R = (q, o = {}) => planRoute(q, { web: true, house: houseIn(q), ...o })
  assert.equal(R("Who is Chanel's creative director now, and what was their latest show?").kind, 'web')
  assert.deepEqual(R('香奈儿现在的创意总监是谁？最近一场秀是什么？'), { kind: 'web', lib: '香奈儿现在的创意总监是谁？最近一场秀是什么？ Chanel', form: 'answer', why: 'role' })
  assert.deepEqual(R('summarise https://www.vogue.com/article/x.'), { kind: 'web', url: 'https://www.vogue.com/article/x', form: 'answer', why: 'link' })
  assert.equal(R('What is the Pantone Color of the Year 2027?').kind, 'web')
  assert.equal(R('How much is a Birkin 25?').why, 'price')
  assert.equal(R("best videos on Margiela's tabi").kind, 'seed')
  assert.equal(R('Best videos from Paris Fashion Week 2026').kind, 'seed') // a year, but asking for videos
  assert.equal(R('Best videos from Paris Fashion Week 2026').form, 'watch')
  assert.equal(R('hi').why, 'greeting')
  assert.equal(R('hi there!').why, 'greeting')
  assert.equal(R('Hi, what is deconstruction?').kind, 'seed') // a greeting in front of a question is still a question
  assert.equal(R('more like the second one', { turn: 2 }).why, 'followup')
  // web off (no key, cap reached): the same question searches the library first
  assert.equal(planRoute("Who is Chanel's creative director now?", { web: false, house: 'Chanel' }).kind, 'seed')
})

test('route v5: shops, worth it, sizing, budgets, best-to-buy, trends go to the web; Chinese and Japanese too', () => {
  const R = (q) => planRoute(q, { web: true, house: houseIn(q) })
  assert.equal(R('Where can I buy vintage Helmut Lang in Tokyo?').why, 'buy')
  assert.equal(R('在東京哪裡買得到古著 Helmut Lang？').why, 'buy')
  assert.equal(R('东京哪里能买到古着 Helmut Lang？').why, 'buy')
  assert.equal(R('Is a Hermès Birkin a good investment in 2026?').why, 'worth')
  assert.equal(R('Birkin 值不值得买？').why, 'worth')
  assert.equal(R('How do I find my size in Japanese denim brands?').why, 'size')
  assert.equal(R('Best white T-shirts under $50?').why, 'budget')
  assert.equal(R('預算 3000 元以內的大衣推薦').kind, 'web')
  assert.equal(R('What are the best sunscreens for oily skin?').why, 'best')
  assert.equal(R('What are the key trends for spring 2027?').kind, 'web')
  assert.equal(R('今年流行什么颜色？').why, 'trend')
  assert.equal(R('When is the next Paris couture week?').kind, 'web')
  // evergreen questions stay with the library + knowledge (the web only if the library turns out weak)
  for (const q of ['What is the difference between haute couture and ready-to-wear?', "Why was Dior's New Look controversial in 1947?", 'How do I tie a silk scarf five ways?', "Compare Phoebe Philo's Céline with Hedi Slimane's Celine."]) {
    const r = R(q)
    assert.equal(r.kind, 'seed', q)
    assert.equal(r.webIfWeak, true, q)
  }
  assert.equal(R('小個子梨形身材冬天怎麼穿顯高？').webIfWeak, true) // a fashion word (the Chinese verb for wearing)
})

test('route v5: lookups that belong to a tool run before the first model call; off topic gets no lookups', () => {
  const R = (q) => planRoute(q, { web: true, house: houseIn(q) })
  assert.deepEqual(R('What is hot in fashion this week?').tool, { tool: 'whats_hot', args: { days: 7, k: 5 } })
  assert.equal(R('What is hot in fashion this week?').form, 'brief')
  assert.equal(R('本周时尚圈有什么热点').why, 'hot')
  assert.equal(R('¿Qué es tendencia en moda esta semana?').why, 'hot')
  assert.deepEqual(R('Which shows are on this week?').tool, { tool: 'search_videos', args: { tier: 'P', since: '7d', k: 8 } })
  assert.deepEqual(R("I'm getting into Japanese fashion, where do I start?").tool, { tool: 'learning_path', args: { topic: 'Japanese fashion' } })
  assert.equal(R('Teach me pattern cutting from zero, 30 minutes a day.').tool.args.topic, 'pattern cutting')
  assert.equal(R('Give me 5 videos to get into haute couture').tool.args.topic, 'haute couture')
  assert.equal(R('Give me 5 videos to get into haute couture').form, 'path')
  assert.deepEqual(R('Tell me about the channel SHOWstudio.').tool, { tool: 'get_channel', args: { handle: 'SHOWstudio' } })
  assert.equal(channelName('What is the Vogue Runway channel?'), 'Vogue Runway')
  assert.equal(channelName('look at @showstudio'), '@showstudio')
  assert.equal(R('Browse tier C').tool.tool, 'list_tier')
  assert.equal(R("What's the bitcoin price today?").kind, 'offtopic')
  assert.equal(R('Where to watch the NBA final?').kind, 'offtopic')
  assert.equal(isOffTopic('What should I wear for this weather in Paris?'), false) // a fashion word wins
  assert.equal(isOffTopic('dress code for a coding conference'), false)
  assert.equal(pathTopic('Build me a path to understand tailoring'), 'tailoring')
})

test('answer: the question decides the answer language; the UI language only when it cannot be told', () => {
  assert.equal(questionLang('Where can I buy vintage Helmut Lang in Tokyo?', 'zh-Hant'), 'en') // an English question in a Chinese UI
  assert.equal(questionLang('小個子梨形身材冬天怎麼穿顯高？', 'en'), 'zh-Hant')
  assert.equal(questionLang('小个子梨形身材冬天怎么穿显高？', 'en'), 'zh')
  assert.equal(questionLang('香奈兒現任創意總監是誰？', 'en'), 'zh-Hant')
  assert.equal(questionLang('Chanel 的 tweed 外套怎么保养？', 'en'), 'zh') // Latin names inside a Chinese question
  assert.equal(questionLang('山本耀司とコム・デ・ギャルソンの違いは？', 'en'), 'ja')
  assert.equal(questionLang('캐시미어 니트 보풀 안 생기게 관리하는 법은?', 'en'), 'ko')
  assert.equal(questionLang('ما أبرز مواضيع الموضة هذا الأسبوع؟', 'en'), 'ar')
  assert.equal(questionLang("Quelle est l'histoire du tailleur Bar de Dior ?", 'en'), 'fr')
  assert.equal(questionLang('¿Dónde comprar Helmut Lang vintage en Tokio?', 'en'), 'es')
  assert.equal(questionLang('Wie pflege ich einen Kaschmirpullover, damit er nicht pillt?', 'en'), 'de')
  assert.equal(questionLang('What does 解构 mean in Margiela?', 'zh'), 'en')
  assert.equal(questionLang('Margiela tabi', 'zh-Hant'), null) // just names: the UI language
  assert.equal(questionLang('高定', 'zh'), 'zh') // no script-specific character: the UI's Chinese
  assert.equal(questionLang('高定', 'en'), 'zh-Hant') // … else Traditional (Hong Kong and Taiwan first)
})

test('answer: relevance gate and library strength (vector over the floor, or the subject in title / tags)', () => {
  assert.deepEqual(subjectWords("How do I take care of a cashmere sweater so it doesn't pill?"), ['care', 'cashmere', 'sweater', 'pill'])
  assert.deepEqual(subjectWords("Show me Alexander McQueen's best runway shows."), ['alexander', 'mcqueen', 'runway'])
  const a = gateAnchors('Where can I buy vintage Helmut Lang in Tokyo?', ['Helmut Lang'])
  const rows = [
    { video_id: 'a', title: 'From the archive: HELMUT LANG Spring 1998', facts: null },
    { video_id: 'b', title: 'Koenji vintage shopping in Tokyo', facts: null },
    { video_id: 'c', title: 'The best leather jackets', facts: 'Ralph Lauren' }, // the 11-15 bad answer's video
    { video_id: 'd', title: 'Archive pickups', facts: 'Helmut Lang · Raf Simons' },
    { video_id: 'e', title: 'Fall outfits', facts: null },
  ]
  assert.deepEqual(rows.filter((r) => isRelevant(r, a, undefined, 0.55)).map((r) => r.video_id), ['a', 'b', 'd'])
  assert.equal(isRelevant(rows[4], a, 0.61, 0.55), true) // a vector hit over the floor needs no words
  assert.equal(isRelevant(rows[4], a, 0.52, 0.55), false)
  assert.equal(strengthOf(rows, a, { e: 0.7 }, 0.55), 4)
  // one framing word in the title is not enough: "take care of your skin" is not about cashmere
  const c = gateAnchors("How do I take care of a cashmere sweater so it doesn't pill?")
  assert.equal(isRelevant({ video_id: 'x', title: 'Take care of your skin this winter' }, c, undefined, 0.55), false)
  assert.equal(isRelevant({ video_id: 'y', title: 'How to care for cashmere' }, c, undefined, 0.55), true)
})

test('answer: each lookup line says how it ties to the question, and what it lacks', () => {
  const a = gateAnchors('What should I wear to a winter wedding in Scotland?')
  assert.equal(tieNote({ video_id: 'a', title: 'Top Wedding Dresses for Winter | Martina Liana' }, a, undefined, 0.55), 'matches: winter, wedding · missing: scotland')
  const h = gateAnchors('Where can I buy vintage Helmut Lang in Tokyo?', ['Helmut Lang'])
  assert.equal(tieNote({ video_id: 'b', title: 'HELMUT LANG Spring 1998' }, h, 0.61, 0.55), 'about helmut lang · meaning match 0.61 · missing: vintage, tokyo')
  // a year written against Han characters is there; "2024" is not inside "20245"
  const z = gateAnchors('香奈儿 2024 秋冬', ['Chanel'])
  assert.match(tieNote({ video_id: 'c', title: '香奈儿2024秋冬大秀', facts: 'Chanel' }, z, undefined, 0.55), /^about chanel · matches: .*2024/)
  assert.match(tieNote({ video_id: 'd', title: 'Chanel 20245', facts: null }, z, undefined, 0.55), /missing: 2024/)
})

test('answer: missingPins counts the season, year and name terms a video lacks, not the other words', () => {
  const a = gateAnchors('Chanel FW24 runway', ['Chanel'])
  assert.equal(missingPins({ video_id: 'a', title: 'CHANEL Fall-Winter 2024/25 Ready-to-Wear Show', facts: 'Chanel; FW24' }, a), 0, '"runway" missing does not count')
  assert.equal(missingPins({ video_id: 'b', title: 'Chanel Fall Winter 2018/19 Runway Show', facts: 'Chanel; FW18' }, a), 1)
  assert.equal(missingPins({ video_id: 'c', title: 'Fall Winter 2018 runway', facts: null }, a), 2, 'neither the season nor the name')
  const r = gateAnchors('Raf Simons Prada SS25', ['Raf Simons', 'Prada'])
  assert.equal(missingPins({ video_id: 'd', title: 'Prada SS25: Simons and Raf review', facts: null }, r), 0, 'a name word by word counts')
  assert.equal(missingPins({ video_id: 'e', title: 'Prada SS12 Review', facts: null }, r), 2)
  assert.equal(missingPins({ video_id: 'f', title: 'anything' }, gateAnchors('how to sew a French seam')), 0, 'no season, year or name asked: nothing to lack')
})

test('answer: with the search\'s season, the gate and the lookup line read each card\'s own season (any spelling)', () => {
  const FW24 = ['FW24', 'Couture FW24']
  // the season alone ("FW24 runway"): a card of that season, whatever its title says
  const s = gateAnchors('FW24 runway', [])
  assert.equal(isRelevant({ video_id: 'a', title: 'Miu Miu | Fall/Winter 2024 Fashion Show', facts: null }, s, undefined, 0.76, FW24), true)
  assert.equal(isRelevant({ video_id: 'b', title: 'Miu Miu | Fall/Winter 2024 Fashion Show', facts: null }, s, undefined, 0.76), false, 'without the season: fw24 and runway are missing words')
  assert.equal(isRelevant({ video_id: 'c', title: 'Prada Spring Summer 2024 runway', facts: null }, s, undefined, 0.76, FW24), false, 'another season')
  // a name: tied whatever the season; the line says which season it is
  const c = gateAnchors('Chanel FW24 runway', ['Chanel'])
  const fw = { video_id: 'd', title: 'CHANEL Fall-Winter 2024/25 Ready-to-Wear Show — CHANEL Shows', facts: 'Chanel; FW24' }
  const ss = { video_id: 'e', title: 'CHANEL Spring-Summer 2024 Ready-to-Wear Show', facts: 'Chanel; SS24' }
  assert.equal(isRelevant(fw, c, undefined, 0.76, FW24), true)
  assert.equal(isRelevant(ss, c, undefined, 0.76, FW24), true)
  assert.equal(tieNote(fw, c, undefined, 0.76, FW24), 'about chanel · season FW24')
  assert.equal(tieNote(ss, c, undefined, 0.76, FW24), 'about chanel · other season: SS24')
  assert.equal(tieNote({ video_id: 'f', title: 'Chanel tweed jacket history', facts: 'Chanel' }, c, undefined, 0.76, FW24), 'about chanel · season not stated')
  // other words with a season: only on a card that is not of another season
  const t = gateAnchors('FW24 tweed', [])
  assert.equal(isRelevant({ video_id: 'g', title: 'Tweed at the FW24 shows', facts: null }, t, undefined, 0.76, FW24), true)
  assert.equal(isRelevant({ video_id: 'h', title: 'Tweed jackets for SS25', facts: null }, t, undefined, 0.76, FW24), false)
})

test('answer: Shorts need the name the question gives and one of its other words, or all its words', () => {
  const dior = shortsGate("Quelle est l'histoire du tailleur Bar de Dior ?", ['Dior'])
  assert.equal(dior({ video_id: 'a', title: 'Newly Reformulated Dior Foundation #dior' }), false) // the house alone
  assert.equal(dior({ video_id: 'b', title: 'The Dior Bar jacket, explained' }), true)
  const mq = shortsGate("Show me Alexander McQueen's best runway shows.", ['Alexander McQueen'])
  assert.equal(mq({ video_id: 'c', title: 'Alexander McQueen S/S 27 Runway Spotlight' }), true)
  assert.equal(mq({ video_id: 'd', title: 'Taylor Russell wore Alexander McQueen' }), false)
  const tee = shortsGate('Best white T-shirts under $50?', [])
  assert.equal(tee({ video_id: 'e', title: 'Blue and white shirts can never go wrong' }), false) // "T-shirts" is one word
  assert.equal(tee({ video_id: 'f', title: 'The perfect white T-shirt' }), true)
  const scarf = shortsGate('How do I tie a silk scarf five ways?', [])
  assert.equal(scarf({ video_id: 'g', title: 'How to Tie the Dior Diamond Silk Scarf?' }), true)
  assert.equal(scarf({ video_id: 'h', title: 'How to Tie a Twilly Scarf on a Bag' }), false)
})

test('answer: blocks are checked, capped and their marks validated; malformed ones dropped', () => {
  const m = { ids: new Set(['aaaaaaaaaaa']), letters: new Set(['A']) }
  const cited = []
  const steps = cleanBlock({ type: 'steps', title: '**Wash**', items: [{ title: 'Cold', text: 'Inside out [v:aaaaaaaaaaa] [v:zzzzzzzzzzz] [w:A][w:Q]' }, 'Dry flat: on a towel', ...Array(9).fill({ title: 't', text: 'x' })] }, m, cited)
  assert.equal(steps.type, 'steps')
  assert.equal(steps.title, 'Wash')
  assert.equal(steps.items.length, 7)
  assert.equal(steps.items[0].text, 'Inside out [v:aaaaaaaaaaa] [w:A]')
  assert.deepEqual(steps.items[1], { title: 'Dry flat', text: 'on a towel' })
  assert.deepEqual(cited, ['aaaaaaaaaaa'])
  assert.deepEqual(cleanBlock({ type: 'facts', rows: [['Founded', '1837, Paris'], { key: 'Founder', value: 'Thierry Hermès' }] }, m).rows, [{ k: 'Founded', v: '1837, Paris' }, { k: 'Founder', v: 'Thierry Hermès' }])
  assert.equal(cleanBlock({ type: 'list', items: [{ name: 'only one' }] }, m), null) // a list of one is not a list
  assert.equal(cleanBlock({ type: 'compare', a: 'Philo', rows: [{ k: 'x', a: '1', b: '2' }, { k: 'y', a: '1', b: '2' }] }, m), null) // no b
  assert.equal(cleanBlock({ type: 'versus', a: 'Philo', b: 'Slimane', rows: [{ k: 'Mood', a: 'quiet', b: 'rock' }, { aspect: 'Logo', left: 'Céline', right: 'Celine' }] }, m).rows[1].a, 'Céline')
  assert.deepEqual(cleanBlock({ type: 'timeline', items: ['1947: the New Look', { year: '1957', event: 'Dior dies' }] }, m).items, [{ when: '1947', what: 'the New Look' }, { when: '1957', what: 'Dior dies' }])
  assert.equal(cleanBlock({ type: 'chart', rows: [] }, m), null)
  assert.equal(cleanBlocks([{ type: 'nope' }, { type: 'list', items: ['A: a', 'B: b'] }, { type: 'facts', rows: [['a', 'b'], ['c', 'd']] }, { type: 'list', items: ['C: c', 'D: d'] }], m).length, 2) // at most 2
  assert.deepEqual(cleanBlocks('not blocks', m), [])
})

test('answer: the block a question calls for (a hint in the brief)', () => {
  assert.equal(blockHint("Compare Phoebe Philo's Céline with Hedi Slimane's Celine."), 'compare')
  assert.equal(blockHint('山本耀司とコム・デ・ギャルソンの違いは？'), 'compare')
  assert.equal(blockHint("How do I take care of a cashmere sweater so it doesn't pill?"), 'steps')
  assert.equal(blockHint('Where can I buy vintage Helmut Lang in Tokyo?'), 'list')
  assert.equal(blockHint("Quelle est l'histoire du tailleur Bar de Dior ?"), 'timeline')
  assert.equal(blockHint("What is deconstruction in Margiela's work?"), null)
})

test('answer: kind, Play all (a guide for lab-shaped questions, else the cited videos), the conversation', () => {
  assert.equal(kindOf('watch', 0), 'answer')
  assert.equal(kindOf('watch', 3), 'watch')
  assert.equal(kindOf('path', 1), 'answer')
  assert.equal(kindOf('brief', 0), 'brief')
  const v = (id, d) => ({ video_id: id, duration: d })
  assert.equal(playOf({ question: 'q', shape: null, kind: 'answer', cited: [v('a', 60), v('b', 60)], headline: 'h' }), null) // 2 cited: no
  assert.deepEqual(playOf({ question: 'q', shape: null, kind: 'answer', cited: [v('a', 600), v('b', 300), v('c', 90)], headline: 'Care for cashmere' }), { url: '/guides/play?ids=a,b,c&t=Care%20for%20cashmere', n: 3, minutes: 17 })
  const shape = labShape('Teach me pattern cutting from zero, 30 minutes a day.', null)
  assert.equal(shape, 'syllabus')
  assert.equal(playOf({ question: 'Teach me pattern cutting', shape, kind: 'path', cited: [v('a', 600)], headline: 'h' }).url, '/guides/play?q=Teach%20me%20pattern%20cutting&shape=syllabus')
  assert.equal(playOf({ question: 'q', shape: null, kind: 'answer', cited: Array.from({ length: 20 }, (_, i) => v(`v${i}`, 60)), headline: '' }).n, 12)
  // an unanswered question is dropped, never merged into the next one (bug 7, 11-15)
  assert.deepEqual(normalizeMessages([{ role: 'user', content: 'Question A' }, { role: 'user', content: 'Question B' }]), [{ role: 'user', content: 'Question B' }])
  assert.deepEqual(
    normalizeMessages([{ role: 'user', content: 'A' }, { role: 'assistant', content: 'a [w:A]' }, { role: 'user', content: 'B' }, { role: 'user', content: 'C' }]).map((m) => m.content),
    ['A', 'a', 'C'],
  )
  // the last MAX_HISTORY (8) messages + the question by default; `max` keeps more or fewer, still starting with a question
  const long = Array.from({ length: 41 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }))
  assert.equal(normalizeMessages(long).length, 9)
  assert.deepEqual(normalizeMessages(long, 40).map((m) => m.content), long.map((m) => m.content))
  assert.equal(normalizeMessages(long, 12).length, 13)
  assert.equal(normalizeMessages(long, 12)[0].role, 'user')
  assert.deepEqual(normalizeMessages(long, 0).map((m) => m.content), ['m40'])
})

test('stream: each block is handed on as it closes; a cut-off reply keeps its body', () => {
  const got = []
  let started = 0
  const fs = new FinalStream(() => {}, { block: (raw) => got.push(JSON.parse(raw)), blocksStart: () => started++ })
  const reply = '{"headline": "H", "final": "Body {not a block}", "blocks": [{"type": "steps", "items": [{"title": "a}", "text": "b"}]}, {"type": "list", "items": []}], "next": ["q"]}'
  for (let i = 0; i < reply.length; i += 7) fs.push(reply.slice(i, i + 7))
  assert.equal(started, 1)
  assert.equal(got.length, 2)
  assert.equal(got[0].items[0].title, 'a}')
  assert.equal(fs.emitted.final, 'Body {not a block}')
  // max_tokens cut the reply inside the blocks: the parser keeps the body, not the JSON tail
  const cut = P('{"headline": "H", "final": "The body.", "blocks": [{"type": "steps", "items": [{"title": "a", "te')
  assert.equal(cut.kind, 'final')
  assert.equal(cut.text, 'The body.')
  assert.equal(cut.headline, 'H')
  assert.deepEqual(P('{"headline": "H", "final": "B", "blocks": [{"type": "facts"}], "next": ["x"]}').blocks, [{ type: 'facts' }])
})

console.log(`\n${n} tests passed`)
