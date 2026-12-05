// The FashionTube agent (Ask v5): a fashion answer engine over three first-class sources, the vetted video library,
// the live web (web.ts) and the model's own fashion knowledge.
//   route (route.ts)  web: the web call and the library searches side by side (a search's query vector may use the web
//                     call's time) · seed: the library searches, then, when the library is weak (< 3 videos really about
//                     the question, answer.ts), the web call · tool: the lookup the question belongs to (what is hot, a
//                     path, a channel, …) · none: greetings and follow-ups · offtopic: one small call, no lookups.
//                     The library searches (subjects.ts): one per house, designer, person or event the question names,
//                     with its season (at most 4, one lookup), or the question's own words; instructions never searched.
//                     All of it before the first model call, shown to the model as lookups it already made, followed by a
//                     brief (prompts.ts answerBrief: the question's language, the form, what the library and the web have),
//                     so most questions take ONE model call (each Workers AI call is ~4 s).
//   model turn -> parseAgentReply -> {"tool"} or [{"tool"}, …] runs tools.ts (several side by side) and feeds
//                                    "TOOL RESULT …" back; the answer object ends the turn.
//   At most MAX_TOOL_CALLS lookups per question in all, those run beforehand included (then the model is told to answer; a model
//   that still asks for a tool gets a deterministic answer built from what was found). Model calls <= MAX_TOOL_CALLS + 1.
//   Every model call streams (provider onDelta); stream.ts FinalStream passes the answer's headline and body on as the
//   model writes them (hooks.delta) and each structured block as it closes (hooks.blocks), while tool calls stay silent.
// The answer (v5): headline, body, up to 2 blocks (answer.ts cleanBlocks), follow-ups, the cited videos (the rail shows
// only those; with no citation, nothing), Shorts about the question
// (tools.ts findShorts, fetched while the model writes), library entities the question or answer names (chips to
// /e/<slug>), "Play all" (answer.ts playOf) and the kind (answer | watch | path | brief) the client lays it out by.
// Citations: the answer may cite only ids that a tool showed this turn or that were cited earlier in the
// conversation (re-hydrated from D1, so a forged history cannot inject videos); unknown ids are dropped. Web facts carry
// [w:A] marks for the web source cards; unknown letters are dropped.
// After a web answer, the shows and people it relies on are looked up in the library (bridge.ts / bridge-db.ts): by rule
// as soon as the web call returns, then the names the final call listed.
import type { Lang } from '../i18n'
import { etDay } from '../lib/format'
import { ALIASES, slugify as labSlug, type EntityHit } from '../lab/logic.ts'
import { NO_MORE_TOOLS, TOOL_RESULT_PREFIX } from './agent-mock'
import { blockHint, cleanBlock, cleanBlocks, kindOf, labShape, MAX_HISTORY, normalizeMessages, playOf, questionLang, subjectWords, WEAK_LIBRARY, type Block, type Kind, type Play } from './answer.ts'
import { bridgeTerms, houseIn, housesIn } from './bridge.ts'
import { AGENT_MAX_TOKENS, agentSystemPrompt, answerBrief, LANG_NAME, OFFTOPIC_MAX_TOKENS, offTopicPrompt } from './prompts'
import { parseAgentReply, repairJson, toolCallJson, type ToolCall } from './protocol'
import type { Msg, Provider } from './provider'
import { allWords, hydrate, thumbUrl, type VideoRow } from './retrieve'
import { planRoute, type Route } from './route.ts'
import { MAX_SUBJECTS, planSubjects, subjectK, type SubjectPlan } from './subjects.ts'
import { FinalStream, textChunks } from './stream'
import { oneLine, parseVideoCites, parseWebCites, plainText } from './text'
import { chipEntities, findShorts, keepEntity, questionEntities, QUESTION_ENTITY_SQL, runBridge, TOOL_NAMES, TOOLS, type AgentHooks, type ToolCtx } from './tools'
import type { WebAnswer } from './web'

export type { AgentHooks }

export const MAX_TOOL_CALLS = 3
export { MAX_HISTORY, normalizeMessages }
/** Shorts in the answer's rail; entity chips. */
const MAX_SHORTS = 6
const MAX_ENTITIES = 6

export type AgentVideo = {
  video_id: string
  title: string | null
  channel: string | null
  handle: string | null
  tier: string | null
  thumbnail: string
  duration: number | null // seconds
  published_at: string | null
  /** 1 = a YouTube Short (the Shorts rail; opens in /shorts/:id) */
  is_short?: number
}
export type AgentStep = { tool: string; args: Record<string, unknown>; n: number; error?: boolean; queries?: string[] }
/** Library videos for the names a web answer relies on ("Watch in the library"), and the names it has nothing for. */
export type AgentLibrary = { hits: { term: string; videos: AgentVideo[] }[]; misses: string[] }
/** A library entity the question or the answer names: a chip to /e/<slug>. count = long videos tagged with it. */
export type AgentEntity = { slug: string; name: string; type: string; count: number }
export type AgentTimings = { total: number; pre?: number; web?: number; calls: { ms: number; ttft?: number }[]; first_text?: number; route: string }
/** For /admin/agent-debug and the log line: the route, library strength, what the web did, per-stage times (ms). */
export type AgentDebug = {
  route: string
  form: string
  strength: number | null
  web: 'used' | 'failed' | 'off' | 'open'
  web_why?: string
  qlang: string
  /** stage: exact | approx, which scores ordered the vector hits (vec-score.ts) */
  vector?: { state: string; ms: number; cached?: boolean; stage?: string }
  stages: Record<string, number>
  /** the first characters of the last model reply (what came before the answer text) */
  raw_head?: string
  /** /admin/agent-debug: the last model reply as written (capped), to see which marks the model wrote */
  raw?: string
  /** /admin/agent-debug: each lookup result turn as the model read it (capped), to see what an answer was built on */
  lookups?: string[]
}
export type AgentResult = {
  /** headline + body (+ the blocks as plain text) as one text (old clients, search.js, the conversation history) */
  answer: string
  /** the one-sentence direct answer ('' when the model gave none) */
  headline: string
  /** the rest of the answer */
  body: string
  /** structured parts (answer.ts), at most 2 */
  blocks: Block[]
  /** follow-up questions (2–3) */
  next: string[]
  library: AgentLibrary
  videos: AgentVideo[]
  shorts: AgentVideo[]
  entities: AgentEntity[]
  play: Play | null
  kind: Kind
  /** the language the answer was asked to be written in (the question's; the UI language when unclear) */
  qlang: string
  steps: AgentStep[]
  cited: boolean
  calls: number // model calls
  inTokens: number
  outTokens: number
  embedTokens: number
  usedProfile: boolean // recommend ran (personal: never cached)
  /** the viewer's taste profile was in the prompt: the answer may speak to it, so it is not shared (never cached) */
  profiled: boolean
  /** the web answer when web_search ran (its sources go to the client apart from the videos) */
  web: WebAnswer | null
  /** subjects the library had nothing on, and names an answer listed that it could not show (counted per day with
   *  bridge-db recordWanted, never in the answer) */
  wanted: string[]
  /** the question had more subjects than this many searches (subjects.ts capped): the answer left the rest out */
  capped?: number
  degraded?: boolean // answer assembled by the server (model failed or would not finish)
  timings: AgentTimings
  debug: AgentDebug
}

/** Thrown when the first model call fails: nothing to fall back on. Carries tokens already spent. */
export class AgentError extends Error {
  tokens: number
  constructor(cause: unknown, tokens: number) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.tokens = tokens
  }
}

export const toAgentVideo = (v: VideoRow): AgentVideo => ({
  video_id: v.video_id,
  title: v.title,
  channel: v.channel_name,
  handle: v.channel_handle,
  tier: v.tier,
  thumbnail: thumbUrl(v),
  duration: v.duration_sec,
  published_at: v.published_at,
  ...(v.is_short ? { is_short: 1 } : {}),
})

const VREF = /\[v:([A-Za-z0-9_-]{11})\]/g

async function profileLine(ctx: ToolCtx): Promise<string | null> {
  const p = ctx.profile
  if (!p) return null
  const ids = p.channels.slice(0, 6).map((c) => c.id)
  let names: string[] = []
  if (ids.length) {
    const r = await ctx.db
      .prepare(`SELECT channel_id, name, handle FROM channels WHERE channel_id IN (SELECT value FROM json_each(?1))`)
      .bind(JSON.stringify(ids))
      .all<{ channel_id: string; name: string | null; handle: string | null }>()
      .catch(() => ({ results: [] as { channel_id: string; name: string | null; handle: string | null }[] }))
    const by = new Map((r.results ?? []).map((x) => [x.channel_id, x.name ?? x.handle ?? '']))
    names = ids.map((id) => by.get(id) ?? '').filter(Boolean)
  }
  const parts = [
    names.length ? `likes channels ${names.join(', ')}` : '',
    p.entities.length ? `topics ${p.entities.slice(0, 6).map((e) => e.slug).join(', ')}` : '',
    p.recent.length ? `watched ${p.recent.length} videos recently` : '',
  ].filter(Boolean)
  return parts.length ? `${parts.join('; ')}. Use recommend for personal picks; do not mention the profile unless it helps.` : null
}

/** Ids cited in earlier assistant turns: re-hydrate, allow, and spell out titles so follow-ups make sense. */
async function annotateHistory(msgs: Msg[], ctx: ToolCtx): Promise<Msg[]> {
  const ids = [...new Set(msgs.filter((m) => m.role === 'assistant').flatMap((m) => [...m.content.matchAll(VREF)].map((x) => x[1])))].slice(0, 40)
  if (!ids.length) return msgs
  const rows = await hydrate(ctx.db, ids)
  for (const r of rows.values()) ctx.seen.set(r.video_id, r)
  return msgs.map((m) => {
    if (m.role !== 'assistant') return m
    const cited = [...new Set([...m.content.matchAll(VREF)].map((x) => x[1]))].map((id) => rows.get(id)).filter((r): r is VideoRow => !!r)
    if (!cited.length) return m
    const list = cited.map((r) => `[v:${r.video_id}] ${oneLine(r.title ?? '').slice(0, 80)} — ${oneLine(r.channel_name ?? '')}`).join('; ')
    return { role: m.role, content: `${m.content}\n(Videos cited above: ${list})` }
  })
}

/** [nothing found, list heading] per UI language (tier names as in the i18n files). */
const FALLBACK: Record<Lang, readonly [string, string]> = {
  en: ['I could not put an answer together this time. Try asking another way, or browse tier B (Fashion history) and tier C (Craft & pattern).', 'Here is what I found in the library:'],
  zh: ['这次没能整理出回答。换个说法再问一次，或者先逛逛 B 档（时尚史）和 C 档（工艺与制版）。', '我在片库里找到了这些，可能用得上：'],
  'zh-Hant': ['這次沒能整理出回答。換個說法再問一次，或先逛逛 B 類（時尚史）和 C 類（工藝與打版）。', '我在片庫裡找到了這些，可能用得上：'],
  ja: ['今回は回答をまとめられませんでした。聞き方を変えてもう一度質問するか、ジャンルB（ファッション史）とジャンルC（ものづくり・パターン）をご覧ください。', 'ライブラリで見つかった動画です：'],
  ko: ['이번에는 답변을 정리하지 못했어요. 질문을 바꿔 다시 물어보거나 분야 B(패션사)와 분야 C(공예·패턴)를 둘러보세요.', '라이브러리에서 찾은 동영상이에요:'],
  es: ['Esta vez no pude armar una respuesta. Prueba a preguntarlo de otra forma o explora la sección B (Historia de la moda) y la sección C (Oficio y patronaje).', 'Esto es lo que encontré en la biblioteca:'],
  pt: ['Desta vez não consegui montar uma resposta. Tente perguntar de outro jeito ou explore a seção B (História da moda) e a seção C (Ofício e modelagem).', 'Veja o que encontrei no acervo:'],
  de: ['Diesmal konnte ich keine Antwort zusammenstellen. Frag noch einmal anders oder stöbere in Rubrik B (Modegeschichte) und Rubrik C (Handwerk & Schnitt).', 'Das habe ich in der Mediathek gefunden:'],
  fr: ['Je n’ai pas réussi à formuler de réponse cette fois. Reformulez votre question, ou parcourez la rubrique B (Histoire de la mode) et la rubrique C (Savoir-faire).', 'Voici ce que j’ai trouvé dans le catalogue :'],
  it: ['Questa volta non sono riuscito a mettere insieme una risposta. Prova a chiedere in un altro modo, oppure sfoglia la sezione B (Storia della moda) e la sezione C (Artigianato).', 'Ecco cosa ho trovato nel catalogo:'],
  ar: ['لم أتمكن من تكوين إجابة هذه المرة. جرّب صياغة السؤال بطريقة أخرى، أو تصفّح القسم B (تاريخ الموضة) والقسم C (الحِرفة والباترون).', 'هذا ما وجدته في المكتبة:'],
}

/** An off-topic question when the model's reply is unusable: one sentence per UI language. */
const OFFTOPIC: Record<Lang, string> = {
  en: 'FashionTube answers questions about fashion and beauty, so I cannot help with this one.',
  zh: 'FashionTube 只回答时尚和美妆方面的问题，这个问题帮不上忙。',
  'zh-Hant': 'FashionTube 只回答時尚與美妝相關的問題，這個問題幫不上忙。',
  ja: 'FashionTubeはファッションとビューティーの質問にお答えしています。この質問にはお答えできません。',
  ko: 'FashionTube는 패션과 뷰티 질문에 답해요. 이 질문은 도와드리기 어려워요.',
  es: 'FashionTube responde preguntas de moda y belleza, así que no puedo ayudarte con esta.',
  pt: 'O FashionTube responde perguntas sobre moda e beleza, então não consigo ajudar com esta.',
  de: 'FashionTube beantwortet Fragen zu Mode und Beauty, bei dieser Frage kann ich leider nicht helfen.',
  fr: 'FashionTube répond aux questions de mode et de beauté, je ne peux donc pas vous aider pour celle-ci.',
  it: 'FashionTube risponde a domande su moda e bellezza, quindi non posso aiutarti con questa.',
  ar: 'يجيب FashionTube عن أسئلة الموضة والجمال، لذا لا أستطيع المساعدة في هذا السؤال.',
}

function fallbackAnswer(ids: string[], ctx: ToolCtx, webText = ''): string {
  const [none, head] = FALLBACK[ctx.lang] ?? FALLBACK.en
  const rows = ids.map((id) => ctx.seen.get(id)).filter((r): r is VideoRow => !!r).slice(0, 6)
  if (!rows.length) return webText || none
  return [head, ...rows.map((r, i) => `${i + 1}. ${oneLine(r.title ?? r.video_id).slice(0, 100)} [v:${r.video_id}]`)].join('\n')
}

const nudge = (left: number, qlang: string) =>
  left > 0
    ? `Lookups left: ${left}. If the results above answer the question, reply now with the answer object {"headline": …, "final": …, "blocks": […], "next": […]} in ${LANG_NAME[qlang] ?? 'English'}; otherwise ONE JSON value: {"tool": …} or [{"tool": …}, …].`
    : `${NO_MORE_TOOLS}. Reply now with {"headline": "…", "final": "…", "blocks": […], "next": […]} in ${LANG_NAME[qlang] ?? 'English'}, using only the videos above.`

/** Follow-up questions: short, no links, no marks, at most 3. */
const cleanNext = (list: string[] | undefined): string[] =>
  (list ?? [])
    .map((q) => oneLine(q.replace(/\[(v|w):[^\]]*\]/g, '')).slice(0, 90))
    .filter((q) => q.length >= 4 && !/https?:\/\//i.test(q))
    .slice(0, 3)

/** The blocks as plain text (for `answer`: old clients, search.js and the conversation history). */
export function blocksText(blocks: Block[]): string {
  const strip = (s: string) => s.replace(/\s?\[w:[A-Z]\]/g, '')
  return blocks
    .map((b) => {
      const head = b.title ? `${b.title}\n` : ''
      switch (b.type) {
        case 'facts':
          return head + b.rows.map((r) => `${r.k}: ${strip(r.v)}`).join('\n')
        case 'steps':
          return head + b.items.map((r, i) => `${i + 1}. ${[r.title, strip(r.text)].filter(Boolean).join(': ')}`).join('\n')
        case 'list':
          return head + b.items.map((r) => `- ${[r.name, strip(r.note)].filter(Boolean).join(': ')}`).join('\n')
        case 'compare':
          return `${head}${b.a} / ${b.b}\n` + b.rows.map((r) => `${r.k}: ${strip(r.a)} / ${strip(r.b)}`).join('\n')
        case 'timeline':
          return head + b.items.map((r) => `${r.when}: ${strip(r.what)}`).join('\n')
      }
      return ''
    })
    .filter(Boolean)
    .join('\n\n')
}

/** Entities the answer names (the model's "names"), by slug (+ the alias table): primary-key lookups only. */
async function namedEntities(ctx: ToolCtx, names: string[]): Promise<EntityHit[]> {
  const slugs = [...new Set(names.flatMap((n) => [labSlug(n), ALIASES[labSlug(n)] ?? '']).filter((x) => x.length >= 2))].slice(0, 20)
  if (!slugs.length) return []
  const r = await ctx.db.prepare(QUESTION_ENTITY_SQL).bind(JSON.stringify(slugs)).all<EntityHit>()
  const by = new Map((r.results ?? []).map((e) => [e.slug, e]))
  const hay = names.join(' · ')
  return slugs.map((s) => by.get(s)).filter((e): e is EntityHit => !!e && keepEntity(e, hay, names))
}

/** news / red carpet / street style / "latest": the newest Shorts first. */
const NEWEST_FIRST = /\b(news|latest|newest|recent|this week|today|red carpet|street style|met gala|premiere|awards?)\b|最新|新闻|新聞|红毯|紅毯|街拍|本周|本週|这周|這週/i

export type AgentInput = {
  messages: Msg[]
  lang: Lang
  reasoning?: 'none'
}

export async function runAgent(p: Provider, ctx: ToolCtx, input: AgentInput, hooks: AgentHooks = {}): Promise<AgentResult> {
  const t0 = Date.now()
  const stages: Record<string, number> = {}
  const stage = (k: string, since: number) => (stages[k] = Date.now() - since)
  ctx.hooks = hooks
  let msgs = normalizeMessages(input.messages)
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') throw new Error('agent: the last message must be from the user')
  const question = msgs[msgs.length - 1].content
  ctx.question = question
  const qlang = questionLang(question, input.lang) ?? input.lang
  const route: Route = planRoute(question, { web: !!ctx.web, house: houseIn(question), turn: msgs.filter((m) => m.role === 'user').length })
  hooks.plan?.({ form: route.form, route: route.why, qlang })

  const steps: AgentStep[] = []
  const done = new Set<string>()
  const candIds: string[] = [] // every library video shown this turn, in the order found (search results first)
  const relevant = new Set<string>() // the ones that passed the relevance gate (or came from a tool that picks by topic)
  let webText = '' // a web answer: enough to fall back on if the model fails afterwards
  let calls = 0
  let toolCalls = 0
  let inTokens = 0
  let outTokens = 0
  let reply: { text: string; headline?: string; next?: string[]; names?: string[]; blocks?: unknown } | null = null
  let degraded = false
  let usedProfile = false
  let stepId = 0
  let strength: number | null = null
  let vector: AgentDebug['vector']
  let rawHead = ''
  let rawText = ''
  const lookupLog: string[] = [] // the lookup result turns as the model read them (debug only)
  const timings: AgentTimings = { total: 0, calls: [], route: route.why }
  let streamed = { headline: '', final: '' }
  let streamedBlocks: string[] = []
  const addCands = (ids: string[], first = false) => {
    const fresh = ids.filter((id) => !candIds.includes(id))
    if (first) candIds.unshift(...fresh)
    else candIds.push(...fresh)
  }
  /** library candidates for the rail before the answer exists: only strong, relevant ones */
  const sendCands = () => {
    const rel = candIds.filter((id) => relevant.has(id))
    if (rel.length >= WEAK_LIBRARY || (rel.length && route.kind === 'tool')) hooks.videos?.(rel.slice(0, 8))
  }

  // ---- off topic: one small call, nothing looked up
  if (route.kind === 'offtopic') return offTopic(p, ctx, input, { question, qlang, route, t0, hooks })

  const tPrep = Date.now()
  const [convo, pLine] = await Promise.all([annotateHistory(msgs, ctx), profileLine(ctx)])
  stage('history', tPrep)
  const system = agentSystemPrompt({ lang: input.lang, today: etDay(new Date(ctx.now)), profileLine: pLine, maxTools: MAX_TOOL_CALLS, web: !!ctx.web })
  if (route.kind !== 'none') void questionEntities(ctx) // the D1 lookup starts now, beside the searches

  /** The library searches run before the first model call: what each looked for and how many videos it showed (the
   *  brief names them one by one when there are several). */
  const searches: { query: string; n: number; best?: string[]; seasonWide?: boolean }[] = []
  /** One lookup: normalized, deduped, timed; its result text for the model. */
  const runTool = async (call: ToolCall, pre: boolean): Promise<string> => {
    const tool = TOOLS[call.tool]
    const args = tool ? tool.normalize(call.args) : {}
    const sig = `${call.tool}:${JSON.stringify(args)}`
    if (!tool) {
      steps.push({ tool: call.tool.slice(0, 40), args: {}, n: 0, error: true })
      return `${TOOL_RESULT_PREFIX} ${call.tool}: ERROR unknown tool. Tools: ${[...TOOL_NAMES].join(', ')}.`
    }
    if (done.has(sig)) return `${TOOL_RESULT_PREFIX} ${call.tool}: already done above; use those results.`
    done.add(sig)
    const id = ++stepId
    // what the viewer sees: an all-words search shows the words it looked for, not the whole question
    const { match: _m, ...shown } = args as Record<string, unknown>
    if (args.match === 'all' && typeof args.query === 'string') {
      // Chinese runs split poorly (a house name runs into the next word): show the Latin names when there are any
      const w = allWords(args.query)
      const latin = w.filter((x) => /^[\x20-\x7e]+$/.test(x))
      shown.query = (latin.length ? latin : w).slice(0, 4).join(' ') || args.query
    }
    hooks.step?.({ id, tool: call.tool, state: 'start', args: shown, ...(pre ? { pre } : {}) })
    const ts = Date.now()
    try {
      const out = await tool.run(args, ctx)
      stage(`${call.tool}${pre ? '_pre' : ''}`, ts)
      if (out.ids.length) addCands(out.ids, call.tool !== 'web_search')
      for (const v of out.relevant ?? out.ids) relevant.add(v) // tools that pick by topic (hot, channel, tier, bridge) count as relevant
      if (out.strength != null && (call.tool === 'search_videos' || call.tool === 'learning_path')) strength = Math.max(strength ?? 0, out.strength)
      if (pre && call.tool === 'search_videos' && typeof args.query === 'string') searches.push({ query: args.query, n: out.ids.length, best: (out.relevant ?? out.ids).slice(0, 2), ...(out.seasonWide ? { seasonWide: true } : {}) })
      if (out.vector && !vector) vector = out.vector
      if (out.web) timings.web = Date.now() - ts
      if (out.web?.ok) webText = out.web.text
      if (call.tool === 'recommend') usedProfile = true
      const n = out.web ? out.web.sources.length : out.ids.length
      const queries = out.web?.queries?.length ? out.web.queries : undefined
      steps.push({ tool: call.tool, args: shown, n, ...(queries ? { queries } : {}), ...(out.web && !out.web.ok ? { error: true } : {}) })
      hooks.step?.({ id, tool: call.tool, state: 'done', n, ...(queries ? { queries } : {}), ...(out.web && !out.web.ok ? { error: true } : {}) })
      sendCands()
      return `${TOOL_RESULT_PREFIX} ${call.tool} ${JSON.stringify(args)}: ${out.text}`
    } catch (err) {
      console.error('agent tool failed', call.tool, err instanceof Error ? err.message : String(err))
      steps.push({ tool: call.tool, args: shown, n: 0, error: true })
      hooks.step?.({ id, tool: call.tool, state: 'done', n: 0, error: true })
      return `${TOOL_RESULT_PREFIX} ${call.tool}: ERROR the lookup failed. Answer from what you have, or try another lookup.`
    }
  }
  /** Lookups side by side; shown to the model as one reply of its own (a call or an array of calls) and one result turn.
   *  A web call starts first, and a library search beside it may let its query vector use the web call's time. `tail` =
   *  what follows the results (the brief, or the lookups-left nudge); null = nothing (more pre-lookups follow).
   *  `lookups`: how many of the MAX_TOOL_CALLS this batch uses (the searches for a question's subjects are one). */
  const runBatch = async (batch: ToolCall[], pre: boolean, tail: string | null, lookups = batch.length) => {
    const norm = batch.map((c) => ({ tool: c.tool, args: TOOLS[c.tool] ? TOOLS[c.tool].normalize(c.args) : {} }))
    convo.push({ role: 'assistant', content: norm.length === 1 ? toolCallJson(norm[0].tool, norm[0].args) : JSON.stringify(norm) })
    const order = batch.map((c, i) => ({ c, i })).sort((a, b) => Number(b.c.tool === 'web_search') - Number(a.c.tool === 'web_search'))
    const running: Promise<string>[] = new Array(batch.length)
    for (const { c, i } of order) {
      running[i] = runTool(c, pre)
      if (c.tool === 'web_search' && batch.length > 1) ctx.vectorUntil = running[i]
    }
    const results = await Promise.all(running)
    ctx.vectorUntil = undefined
    toolCalls += lookups
    lookupLog.push(results.join('\n\n').slice(0, 6000))
    convo.push({ role: 'user', content: [results.join('\n\n'), tail].filter(Boolean).join('\n\n') })
  }

  // ---- lookups before the first model call (route.ts)
  const tp = Date.now()
  let webState: AgentDebug['web'] = ctx.web ? 'open' : 'off'
  let webWhy: string | undefined
  const brief = () => answerBrief({ qlang, form: route.form, strength, web: webState, offered: !!ctx.web, block: blockHint(question), searches })
  const webDone = () => {
    const w = ctx.web?.result
    webState = w ? (w.ok ? 'used' : 'failed') : webState
  }
  // the library searches for the question's subjects (subjects.ts): one per house, designer, person or event it names,
  // with its season, or the question's own words; instructions to the assistant are left out of every search. They run
  // side by side and count as one lookup.
  let searchCap = MAX_SUBJECTS
  const plan: SubjectPlan | null = (route.kind === 'seed' || route.kind === 'web') && route.lib && !route.url ? planSubjects(question, await questionEntities(ctx), searchCap) : null
  const libs: ToolCall[] = plan
    ? plan.subjects.map((s) => ({ tool: 'search_videos', args: { query: s.query, k: subjectK(plan.subjects.length), match: plan.split ? 'subject' : 'all' } }))
    : []
  if (route.kind === 'web' && ctx.web) {
    const batch: ToolCall[] = [{ tool: 'web_search', args: { query: question, ...(route.url ? { url: route.url } : {}) } }, ...libs]
    webWhy = route.why
    // a pasted link: the page first, then the library is searched for its subject (the page title + the names found)
    const linkFirst = !!route.url
    await runBatch(batch, true, linkFirst ? null : '', 1 + (libs.length ? 1 : 0))
    webDone()
    const w = ctx.web.result
    if (route.url && w?.ok) {
      const subject = [w.sources[0]?.title ?? '', ...(ctx.bridge?.hits.map((h) => h.term) ?? [])].join(' ').slice(0, 200).trim()
      if (subject) await runBatch([{ tool: 'search_videos', args: { query: subject, k: 8, match: 'all' } }], true, '')
    }
    convo[convo.length - 1].content += `\n\n${brief()}`
  } else if (route.kind === 'seed' && libs.length) {
    await runBatch(libs, true, null, 1)
    // a weak library: the web call before the first model call (no extra model round trip)
    const weak = (strength ?? 0) < WEAK_LIBRARY
    if (weak && ctx.web && (route.webIfWeak || (route.named && (strength ?? 0) > 0))) {
      webWhy = `weak:${strength ?? 0}`
      await runBatch([{ tool: 'web_search', args: { query: question } }], true, null)
      webDone()
    }
    convo[convo.length - 1].content += `\n\n${brief()}`
  } else if (route.kind === 'tool' && route.tool) {
    await runBatch([{ tool: route.tool.tool, args: route.tool.args }], true, brief())
  } else {
    // nothing looked up: the brief rides on the question itself
    const last = convo[convo.length - 1]
    convo[convo.length - 1] = { role: 'user', content: `${last.content}\n\n${brief()}` }
  }
  if (route.kind !== 'none') timings.pre = Date.now() - tp
  // the library is strong on this: at most one more lookup (11-15 eval: paths and "show me" questions spent a second and
  // third model call on searches the answer did not need)
  if ((strength ?? 0) >= WEAK_LIBRARY) toolCalls = Math.max(toolCalls, MAX_TOOL_CALLS - 1)

  // ---- Shorts about the question, fetched while the model writes (seed and web routes; not for paths, channels …)
  const tShorts = Date.now()
  const shortsP: Promise<VideoRow[]> =
    route.kind === 'seed' || (route.kind === 'web' && !route.url)
      ? findShorts(ctx, plan ? plan.text : question, { max: MAX_SHORTS, newest: NEWEST_FIRST.test(question), ...(plan?.split ? { subjects: plan.subjects } : {}) })
          .then((rows) => {
            stage('shorts', tShorts)
            if (rows.length) hooks.shorts?.(rows.map(toAgentVideo))
            return rows
          })
          .catch((err) => {
            console.error('shorts', String(err).slice(0, 200))
            return [] as VideoRow[]
          })
      : Promise.resolve([])

  // ---- the model loop
  const allowedNow = () => new Set(ctx.seen.keys())
  const lettersNow = () => new Set((ctx.web?.result?.ok ? ctx.web.result.sources : []).map((s) => s.letter).filter((l): l is string => !!l))
  const liveBlocks: Block[] = []
  let retried = false
  while (true) {
    const fs = new FinalStream(
      (f, t) => {
        if (timings.first_text == null) timings.first_text = Date.now() - t0
        hooks.delta?.(f === 'headline' ? 'headline' : 'body', t)
      },
      {
        blocksStart: () => hooks.blocks?.(liveBlocks, true),
        block: (raw) => {
          // each block as it closes: checked like the final ones, sent at once
          if (liveBlocks.length >= 2) return
          let v: unknown
          try {
            v = JSON.parse(repairJson(raw))
          } catch {
            return
          }
          const b = cleanBlock(v, { ids: allowedNow(), letters: lettersNow() })
          if (b) {
            liveBlocks.push(b)
            hooks.blocks?.(liveBlocks, true)
          }
        },
      },
    )
    const id = ++stepId
    hooks.step?.({ id, tool: 'model', state: 'start' })
    const tc = Date.now()
    let text: string
    try {
      const r = await p.complete({
        system,
        messages: convo,
        maxTokens: AGENT_MAX_TOKENS,
        temperature: 0.3,
        task: 'agent',
        lang: input.lang,
        ...(input.reasoning ? { reasoning: input.reasoning } : {}),
        // always streamed (the debug route and the JSON path measure the same times and salvage the same cut-offs)
        onDelta: (piece: string) => fs.push(piece),
      })
      calls++
      inTokens += r.inTokens
      outTokens += r.outTokens
      text = r.text
      rawHead = text.slice(0, 160)
      rawText = text.slice(0, 8000)
      timings.calls.push({ ms: Date.now() - tc, ...(r.ttft != null ? { ttft: r.ttft } : {}) })
      stage(`model_${calls}`, tc)
      hooks.step?.({ id, tool: 'model', state: 'done' })
    } catch (err) {
      timings.calls.push({ ms: Date.now() - tc })
      hooks.step?.({ id, tool: 'model', state: 'done', error: true })
      if (!candIds.length && !webText) throw new AgentError(err, inTokens + outTokens)
      console.error('agent model failed mid-loop', err instanceof Error ? err.message : String(err))
      degraded = true
      break
    }
    const r = parseAgentReply(text, TOOL_NAMES)
    // a reply that broke off inside its own JSON before the body (11-15: a Japanese answer stopped mid-headline after
    // 1,400 tokens): one more try; the client is told to drop what it showed
    if (r.kind === 'final' && !retried && !fs.emitted.final && !r.headline && /^\s*[{[]/.test(r.text)) {
      retried = true
      liveBlocks.length = 0
      hooks.reset?.()
      continue
    }
    if (r.kind === 'final') {
      reply = r
      streamed = { ...fs.emitted }
      streamedBlocks = [...fs.blocks]
      // a reply cut off after its body (max_tokens) parses as text with the JSON's tail in it: the stream reader has
      // the clean strings
      if (fs.emitted.final && /"(blocks|next|names)"\s*:/.test(r.text)) reply = { ...r, text: fs.emitted.final, ...(fs.emitted.headline ? { headline: fs.emitted.headline } : {}) }
      break
    }
    if (toolCalls >= MAX_TOOL_CALLS) {
      degraded = true // asked to answer, asked for another lookup instead
      break
    }
    // the model's lookups in one reply: its library searches count as one lookup (at most MAX_SUBJECTS of them, one per
    // subject, as before the first call), each other tool as one
    const asked = [{ tool: r.tool, args: r.args }, ...(r.more ?? [])]
    const left = MAX_TOOL_CALLS - toolCalls
    const libs = asked.filter((c) => c.tool === 'search_videos').slice(0, MAX_SUBJECTS)
    const others = asked.filter((c) => c.tool !== 'search_videos').slice(0, Math.max(0, left - (libs.length ? 1 : 0)))
    const batch = [...others, ...libs]
    const used = others.length + (libs.length ? 1 : 0)
    await runBatch(batch, false, nudge(left - used, qlang), used)
  }

  // ---- the answer: headline + body + blocks, video and web marks checked, follow-ups
  let headline = ''
  let bodyRaw = ''
  if (reply && (reply.text.trim() || reply.headline?.trim())) {
    headline = plainText(reply.headline ?? '').replace(/\s*\n+\s*/g, ' ')
    bodyRaw = reply.text
  } else {
    bodyRaw = fallbackAnswer(candIds.filter((x) => relevant.has(x)), ctx, webText)
    degraded = true
  }
  const allowed = allowedNow()
  const letters = lettersNow()
  const h = parseVideoCites(headline, allowed)
  const b = parseVideoCites(plainText(bodyRaw), allowed)
  headline = parseWebCites(h.answer, letters)
  const body = parseWebCites(b.answer, letters)
  const blockCites: string[] = []
  const rawBlocks = reply?.blocks ?? (streamedBlocks.length ? streamedBlocks.map((x) => { try { return JSON.parse(repairJson(x)) } catch { return null } }) : undefined)
  const blocks = degraded ? [] : cleanBlocks(rawBlocks, { ids: allowed, letters }, blockCites)
  let ids = [...new Set([...h.ids, ...b.ids, ...blockCites])]
  const cited = ids.length > 0
  // no citation: no videos. The model read the candidates and chose none (11-15 eval: the uncited "strong" ones were a
  // bridal collection for a wedding-guest question); the bridge's videos for names in a web answer still show
  if (!cited) ids = []
  if (blocks.length) hooks.blocks?.(blocks, false)

  // the stream could not carry this answer as it was written (not JSON-first, a fallback, a degraded answer): send it now
  // in sentence-sized pieces, so the client still fills in progressively and the final event only confirms it
  if (hooks.delta && !streamed.headline && !streamed.final) {
    for (const piece of textChunks(headline)) hooks.delta('headline', piece)
    for (const piece of textChunks(body)) hooks.delta('body', piece)
  }

  const videos = ids.map((x) => ctx.seen.get(x)).filter((r): r is VideoRow => !!r)
  const kind = kindOf(route.form, cited ? videos.length : 0)

  // "Play all": the guide for a lab-shaped question, else the cited videos (answer.ts)
  const tEnt = Date.now()
  const qents = route.kind === 'none' ? [] : await questionEntities(ctx)
  const shape = route.form === 'path' || route.why === 'seed' || route.why === 'watch' ? labShape(question, qents[0]?.type ?? null) : null
  const play = degraded ? null : playOf({ question, shape, kind, cited: cited ? videos.filter((v) => !v.is_short).map((v) => ({ video_id: v.video_id, duration: v.duration_sec })) : [], headline })
  if (play) hooks.play?.(play)

  // the names the answer relies on (web answers): look up the ones the rules did not already find
  const names = (reply?.names ?? []).slice(0, 8)
  const [, named] = await Promise.all([
    ctx.web?.result?.ok && names.length ? runBridge(ctx, bridgeTerms({ names }).filter((t) => t.kind === 'named')) : Promise.resolve(null),
    names.length ? namedEntities(ctx, names).catch(() => [] as EntityHit[]) : Promise.resolve([] as EntityHit[]),
  ])
  const entities: AgentEntity[] = []
  for (const e of chipEntities([...named, ...qents])) {
    if (entities.length >= MAX_ENTITIES) break
    if (!entities.some((x) => x.slug === e.slug)) entities.push({ slug: e.slug, name: e.name, type: e.type, count: e.count })
  }
  stage('entities', tEnt)
  if (entities.length) hooks.entities?.(entities)

  const cites = new Set(ids)
  const library: AgentLibrary = {
    hits: (ctx.bridge?.hits ?? [])
      .map((x) => ({ term: x.term, videos: x.rows.filter((row) => !cites.has(row.video_id)).map(toAgentVideo) }))
      .filter((x) => x.videos.length),
    // "Not in the library yet" lists the shows and people the web answer named; names the model only listed (shops,
    // a house's line) are counted below (recordWanted) but not shown: the answer is complete without them
    misses: (ctx.bridge?.misses ?? []).filter((m) => !names.some((n) => n.toLowerCase() === m.toLowerCase())),
  }
  const shortRows = await shortsP
  // the library had nothing on this: the subject is counted (bridge-db recordWanted), never shown as the substance
  const wanted: string[] = (ctx.bridge?.misses ?? []).filter((m) => !library.misses.includes(m))
  if (strength === 0 && (route.kind === 'seed' || route.kind === 'web')) {
    const proper = qents.filter((e) => ['house', 'designer', 'person', 'product'].includes(e.type)).map((e) => e.name)
    const subject = (proper.length ? proper : housesIn(question)).join(' ') || subjectWords(question).slice(0, 4).join(' ')
    if (subject) wanted.push(subject.slice(0, 80))
  }
  timings.total = Date.now() - t0
  stages.total = timings.total
  const btext = blocksText(blocks)
  return {
    answer: [headline, body, btext].filter(Boolean).join('\n\n'),
    headline,
    body,
    blocks,
    next: degraded ? [] : cleanNext(reply?.next),
    library,
    videos: videos.map(toAgentVideo),
    shorts: shortRows.map(toAgentVideo),
    entities,
    play,
    kind,
    qlang,
    steps,
    cited,
    calls,
    inTokens,
    outTokens,
    embedTokens: ctx.usage.embedTokens,
    usedProfile,
    profiled: !!pLine,
    web: ctx.web?.result ?? null,
    wanted,
    timings,
    debug: { route: route.why, form: route.form, strength, web: webState, ...(webWhy ? { web_why: webWhy } : {}), qlang, ...(vector ? { vector } : {}), stages, raw_head: rawHead, raw: rawText, lookups: lookupLog },
    ...(degraded ? { degraded } : {}),
    ...(plan?.capped ? { capped: plan.subjects.length } : {}),
  }
}

/** Off topic: one small call in the question's language, no lookups, no videos. */
async function offTopic(
  p: Provider,
  ctx: ToolCtx,
  input: { lang: Lang; reasoning?: 'none' },
  o: { question: string; qlang: string; route: Route; t0: number; hooks: AgentHooks },
): Promise<AgentResult> {
  const fs = new FinalStream((f, t) => o.hooks.delta?.(f === 'headline' ? 'headline' : 'body', t))
  const tc = Date.now()
  let text = ''
  let tin = 0
  let tout = 0
  const calls: { ms: number; ttft?: number }[] = []
  try {
    const r = await p.complete({
      system: offTopicPrompt({ qlang: o.qlang }),
      messages: [{ role: 'user', content: o.question }],
      maxTokens: OFFTOPIC_MAX_TOKENS,
      temperature: 0.3,
      task: 'agent',
      lang: input.lang,
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
      onDelta: (piece: string) => fs.push(piece),
    })
    text = r.text
    tin = r.inTokens
    tout = r.outTokens
    calls.push({ ms: Date.now() - tc, ...(r.ttft != null ? { ttft: r.ttft } : {}) })
  } catch (err) {
    console.error('agent offtopic failed', err instanceof Error ? err.message : String(err))
    calls.push({ ms: Date.now() - tc })
  }
  const r = parseAgentReply(text, TOOL_NAMES)
  const usable = r.kind === 'final' && !!(r.headline || r.text).trim()
  const headline = usable ? plainText(r.headline || r.text).replace(/\s*\n+\s*/g, ' ').replace(/\[(v|w):[^\]]*\]/g, '').slice(0, 300) : (OFFTOPIC[ctx.lang] ?? OFFTOPIC.en)
  if (o.hooks.delta && !fs.emitted.headline) for (const piece of textChunks(headline)) o.hooks.delta('headline', piece)
  const total = Date.now() - o.t0
  return {
    answer: headline,
    headline,
    body: '',
    blocks: [],
    next: usable && r.kind === 'final' ? cleanNext(r.next) : [],
    library: { hits: [], misses: [] },
    videos: [],
    shorts: [],
    entities: [],
    play: null,
    kind: 'answer',
    qlang: o.qlang,
    steps: [],
    cited: false,
    calls: calls.length && text ? 1 : 0,
    inTokens: tin,
    outTokens: tout,
    embedTokens: 0,
    usedProfile: false,
    profiled: false,
    web: null,
    wanted: [],
    timings: { total, calls, route: o.route.why, ...(fs.emitted.headline ? { first_text: calls[0]?.ttft } : {}) },
    debug: { route: o.route.why, form: 'answer', strength: null, web: 'off', qlang: o.qlang, stages: { total, model_1: calls[0]?.ms ?? 0 } },
    ...(usable ? {} : { degraded: true }),
  }
}
