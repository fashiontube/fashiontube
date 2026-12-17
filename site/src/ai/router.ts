// FashionTube AI endpoints, mounted from index.tsx with app.route('/', aiRouter(render)).
//   POST /api/translate    {video_id, lang}            -> {video_id, lang, from, source, lines:[{s,d,t}]}
//   POST /api/ask-video    {video_id, question, lang, ready?, stream?}  -> {answer, cites:[{t_ms,ref,label,text,i}], grounded,
//                          cached?} (ready = one of the page's ready questions: kept and free once checked, entry.ts;
//                          stream = {t:"delta", text} events, then {t:"done", …})
//   POST /api/agent        {messages:[{role,content}], lang, profile?, stream?}
//                          -> v5 {v:5, lang, answer, headline, body, blocks?:[Block], next:[q], kind:"answer"|"watch"|"path"|"brief",
//                              library:{hits:[{term, videos}], misses:[term]},
//                              videos:[{video_id,title,channel,handle,tier,thumbnail,duration,published_at,is_short?}] (cited only),
//                              shorts?:[same card, is_short:1], entities?:[{slug,name,type,count}], play?:{url,n,minutes,shape?},
//                              steps:[{tool,args,n,queries?}], cited, web?:[{url,title,site,date?,icon?,image?,letter}],
//                              qlang, usage, timings, cached?, degraded?}   (agent.ts, answer.ts, tools.ts; web = sources of a
//                              live web answer, web.ts; library = the web -> library bridge, bridge.ts). Block = {type:"facts",
//                              title?, rows:[{k,v}]} | {type:"steps", title?, items:[{title,text}]} | {type:"list", title?,
//                              items:[{name,note}]} | {type:"compare", title?, a, b, rows:[{k,a,b}]} | {type:"timeline", title?,
//                              items:[{when,what}]}; block text may carry [v:ID] and [w:X] marks like the body.
//                          With "Accept: text/event-stream" (or stream: true): the same as a stream of JSON lines (the /lab
//                          pattern: text/event-stream, no-transform, a padding line first), each with ms since the start:
//                          {t:"plan", form, route} (right after routing) · {t:"step", id, tool, state:"start"|"done", args?, n?,
//                          queries?, pre?} (tool "model" = a model call) · {t:"videos", videos} (library candidates that passed
//                          the relevance gate, only when the library is strong) · {t:"web", web, queries} · {t:"images",
//                          images:{url: image}} (lead images, og.ts) · {t:"library", library} (bridge) · {t:"delta",
//                          f:"headline"|"body", text} (the answer as it is written) · {t:"blocks", blocks, pending} (each block
//                          as it closes; pending = more may follow) · {t:"shorts", shorts} · {t:"play", play} · {t:"entities",
//                          entities} · {t:"reset"} (drop the text shown so far: a broken reply is retried) · {t:"done", …payload}
//                          · {t:"error", error}. Unknown events and fields are ignored by
//                          clients. Errors before any work (400/403/413/429/503) stay JSON, as on /api/lab.
//                          Without a stream the JSON has the web marks [w:A] removed from `answer` (old clients).
//   POST /admin/embed      ?n=500[&dry=1]  bearer ADMIN_TOKEN -> embedding job report (embed.ts; the write profile,
//                          AI_EMBED_WRITE); n=0 -> status (read and write profiles, their indexes, pending, today, Shorts)
//   POST /admin/search-debug ?q=[&profile=g256]  bearer ADMIN_TOKEN -> the vector half of /search for one query with
//                          that profile (default AI_EMBED_READ): per match the exact cosine and Vectorize's approximate
//                          score, which stage ordered the list, per-stage ms, both floors and how many clear each
//   POST /admin/wanted     ?days=7  bearer ADMIN_TOKEN -> names web answers relied on that the library could not show,
//                          per ET day {day: {term: count}} (KV wanted:<day>, bridge-db.ts)
//                          (n=0&full=1 adds done/failed counts: a full table scan that stalls D1 for seconds)
//   POST /admin/ingest     [?dry=1][&status=1][&channels=UC…,UC…][&n=][&deep=1]  bearer ADMIN_TOKEN -> one daily-update pass
//                          (deep=1 with channels=: the 50 newest long uploads per channel from playlistItems, 1 unit each)
//                          (src/ingest/ingest.ts); dry = RSS discovery + report only (no API units, no model, no writes)
//   POST /admin/takedown   ?ids=ID,ID[&dry=1] | ?list=1  bearer ADMIN_TOKEN -> take videos down for good at a rights
//                          holder's request (ingest.ts takedownVideos: removed like a gone video, and a staging row in
//                          state 'takedown' that no ingest pass or export brings back); dry = what would go, nothing
//                          written; list = every taken-down id. 409 busy while a daily-update pass holds the lock.
//   POST /admin/agent-debug ?q=&lang=[&web=0]  bearer ADMIN_TOKEN -> the agent for one question with no Turnstile, quota or
//                          cache (tokens still count toward AI_DAILY_TOKEN_BUDGET): the payload + debug {route, form,
//                          strength, web, qlang, vector, emb (the read embedding profile), stages (ms per lookup / model
//                          call / Shorts / entities), tokens}
//   GET  /ask              ?q= (prefill + auto-send)   -> chat page (site layout) driving POST /api/agent
// Errors: 400 bad_request · 404 not_found|no_subtitles · 413 too_large · 403 turnstile_required|turnstile_failed
//         · 429 {error:"limit", scope, limit, remaining:0, resets_at} · 502 ai_unavailable · 503 ai_unconfigured
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { AppEnv } from '../env'
import { isChinese, makeT, matchLang, type Lang } from '../i18n'
import { ASK_VIDEO_TTL, askVideoKey, FIXED_AGENT_TTL, fixedForm, videoQuestions } from './entry'
import * as q from '../lib/db'
import { etDay, VIDEO_ID_RE } from '../lib/format'
import { notifyOn, send } from '../lib/notify'
import { dailyReport, operatorText } from '../ingest/report'
import { AgentError, runAgent, toAgentVideo, type AgentDebug, type AgentEntity, type AgentHooks, type AgentInput, type AgentLibrary, type AgentStep, type AgentTimings, type AgentVideo } from './agent'
import type { Block, Kind, Play } from './answer'
import { recordWanted, wantedKey, type BridgeHit } from './bridge-db'
import { ogImages } from './og'
import { encodeEvent, SSE_HEADERS, SSE_PAD } from './stream'
import { freeLock, ingestStatus, runIngest, takeLock, takedownVideos, TAKEDOWN, type IngestEnv } from '../ingest/ingest'
import { sitemapStatus } from '../lib/sitemap'
import { nameIndexStatus } from '../lib/name-index'
import { embedStatus, embedTextsById, runEmbedJob, sameSecret } from './embed'
import { budgetTicket, checkQuota, QUESTION_SEARCH_UNITS, questionGate, verifyTurnstile, type Endpoint, type Ticket, type Usage } from './guard'
import { askPage, type RenderPage } from './page'
import { askVideoPrompt, LANG_NAME } from './prompts'
import { AiConfigError, getProvider, isLocalHost, usableCache, type Msg, type Provider } from './provider'
import { loadLines, r2GetJson, r2PutJson, sumKey, trKey, type TrDoc } from './store'
import { ASK_VIDEO_CONTEXT_TOKENS, parseCitations, plainText, transcriptForPrompt } from './text'
import { sanitizeProfile, type Profile } from './tools'
import { accountProfile } from '../account/session'
import { translateLines, type TranslateResult } from './translate'
import { aiEnv, numVar, type C } from './types'
import { normQuery, SEARCH_WINDOW } from './search'
import { approxFloorOf, floorSource, PROFILES, profileById, readProfile } from './embed-model'
import { debugView, type DebugRow } from './vec-score'
import { embedQueries, getIndex, vectorFloor, VectorizeIndex } from './vector'
import { webHook, type WebAnswer, type WebHookOpts, type WebSource } from './web'

const MAX_BODY = 4 * 1024
const MAX_QUESTION = 500

const limitBody = bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: 'too_large', max_bytes: MAX_BODY }, 413) })

type Body = Record<string, unknown>
async function readBody(c: C): Promise<Body | null> {
  const b = await c.req.json<unknown>().catch(() => null)
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Body) : null
}
const bad = (c: C, field: string) => c.json({ error: 'bad_request', field }, 400)
/** Body/query lang -> a UI language (aliases such as zh-TW or zh-Hans understood); missing -> the page's language. */
const pickLang = (c: C, v: unknown): Lang | null => (v == null || v === '' ? c.get('lang') : matchLang(v))

function provider(c: C): Provider | Response {
  try {
    return getProvider(aiEnv(c), new URL(c.req.url).hostname)
  } catch (err) {
    if (err instanceof AiConfigError) {
      console.error('ai config', err.message)
      return c.json({ error: 'ai_unconfigured' }, 503)
    }
    throw err
  }
}
function upstreamFailed(c: C, err: unknown, ticket?: Ticket, tokens = 0) {
  console.error('ai failed', c.req.path, err instanceof Error ? err.message : String(err))
  ticket?.commit(tokens, false) // spend counts toward the token budget; the viewer's request does not
  return c.json({ error: 'ai_unavailable' }, 502)
}
const trimDesc = (s: string | null | undefined, n: number) => (s ?? '').replace(/\n{3,}/g, '\n\n').trim().slice(0, n)


// ---------------------------------------------------------------- agent plumbing

let AGENT_MAX_BODY = 32 * 1024 // history + profile
let AGENT_MAX_MESSAGES = 30
const AGENT_CACHE_TTL = 3 * 60 * 60 // single-question answers (suggested prompts) are shared for 3 h
const agentLimit = bodyLimit({ maxSize: AGENT_MAX_BODY, onError: (c) => c.json({ error: 'too_large', max_bytes: AGENT_MAX_BODY }, 413) })

type AgentPayload = {
  /** contract version (5: blocks, shorts, entities, play, kind) */
  v?: 5
  lang: Lang
  /** headline + body + the blocks as text (web marks kept here; stripped for JSON clients) */
  answer: string
  headline?: string
  body?: string
  blocks?: Block[]
  next?: string[]
  kind?: Kind
  library?: AgentLibrary
  /** the videos the answer cites, in answer order (nothing uncited, unless the library was strong and nothing was cited) */
  videos: AgentVideo[]
  shorts?: AgentVideo[]
  entities?: AgentEntity[]
  play?: Play
  /** the language the answer was written in (the question's) */
  qlang?: string
  steps: AgentStep[]
  cited: boolean
  /** web sources (web_search) as cards: publisher, title, date, icon, lead image, letter; apart from the videos */
  web?: WebSource[]
  usage?: Usage & { model_calls: number; tokens_in: number; tokens_out: number; tokens_embed: number; tokens_web?: number; web_calls?: number }
  timings?: AgentTimings
  cached?: boolean
  degraded?: boolean
  /** /admin/agent-debug only */
  debug?: AgentDebug & { emb: string; tokens: { in: number; out: number; embed: number; web: number; total: number }; web_searches?: number }
}

async function sha256hex(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** v6 (11-28): one library search per subject of the question (subjects.ts), absence said only for a search that found 0.
 *  v5 (11-15): the answer engine (blocks, shorts, entities, play, kind; routing by need). v4 = headline, body, next,
 *  library, web cards with letters and images. Older entries are ignored. */
const agentCacheKey = async (lang: string, q: string) => `agent:v7:${lang}:${await sha256hex(q.normalize('NFKC').trim().toLowerCase())}`
const stripWebMarks = (s: string) => s.replace(/\s?\[w:[A-Z]\]/g, '')
/** For JSON clients (cached ai.js from before the stream, search.js): no web marks in the text. */
const forJson = (p: AgentPayload): AgentPayload => ({ ...p, answer: stripWebMarks(p.answer) })

type Prepared = {
  p: Provider
  ticket: Ticket
  web: Awaited<ReturnType<typeof webHook>>
  cacheKey: string | null
  host: string
}
/** A ready video question's kept answer (KV av:v1:…, entry.ts askVideoKey). transcript: the transcript tokens it read
 *  (ASK_VIDEO_CONTEXT_TOKENS, or a member's plan's); payload.sampled: the transcript was longer and excerpted. */
type KeptVideo = { model?: string; at?: string; payload?: Record<string, unknown> & { sampled?: boolean }; transcript?: number }
/** A kept answer (KV agent:v7:…). capped: its question had more subjects than the answer searched (agent.ts). */
type Kept = { model?: string; payload?: AgentPayload; capped?: number }

/** Shared by /api/agent (JSON or stream) and /api/ask: cache (single question) -> provider -> quota, Turnstile and the
 *  web cap side by side. Returns an error Response, a cached payload, or what the run needs. */
async function agentPrepare(c: C, input: { messages: Msg[]; lang: Lang }, ep: Endpoint, turnstile: unknown): Promise<Response | { cached: AgentPayload } | Prepared> {
  const env = aiEnv(c)
  const p = provider(c)
  if (p instanceof Response) return p
  const cacheKey = input.messages.length === 1 ? await agentCacheKey(input.lang, input.messages[0].content) : null
  if (cacheKey) {
    const hit = await env.RL.get<Kept>(cacheKey, 'json').catch(() => null)
    let usable = !!hit?.payload && usableCache(hit.model, p)
    if (hit?.payload && usable) {
      c.header('Cache-Control', 'no-store')
      return { cached: { ...hit.payload, cached: true } }
    }
  }
  const host = new URL(c.req.url).hostname
  const hook: WebHookOpts = { mock: p.name === 'mock', local: isLocalHost(host), lang: input.lang, langName: LANG_NAME[input.lang] ?? 'English', userTexts: input.messages.filter((m) => m.role === 'user').map((m) => m.content) }
  // the quota read, the Turnstile check and the web cap read are independent round trips: side by side
  const [ticket, ts, shared] = await Promise.all([
    checkQuota(c, ep),
    verifyTurnstile(c, turnstile),
    // live web answers (web.ts): null = off (no DEEPSEEK_API_KEY in production, or today's WEB_DAILY_CALLS used up)
    webHook(env, hook),
  ])
  if (ticket instanceof Response) return ticket
  let web = shared
  if (ts) {
    ticket.release() // no model call: a paid count taken before it goes back (guard.ts)
    return ts
  }
  // a question that will run takes its library searches of the site's new searches this minute (guard.ts questionGate);
  // after the daily counts, so a visitor over their own limit cannot use up everyone's minute
  let searches = QUESTION_SEARCH_UNITS
  let busy = await questionGate(c, searches)
  if (busy) {
    ticket.release()
    return busy
  }
  const prep: Prepared = { p, ticket, web, cacheKey, host }
  return prep
}

class AgentFailed extends Error {}

const waitUntil = (c: C, task: Promise<unknown>) => {
  try {
    c.executionCtx.waitUntil(task)
  } catch {
    /* no execution context (tests) */
  }
}

/** The run: agent + lead images for the web cards + the bridge's misses counted + cache. `hooks` = live events (stream).
 *  debug = /admin/agent-debug: the payload carries the route, strength, stages and tokens, and nothing is cached. */
async function agentRun(
  c: C,
  prep: Prepared,
  input: { messages: Msg[]; lang: Lang; profile: Profile | null },
  ep: Endpoint,
  hooks: AgentHooks = {},
  send?: (o: Record<string, unknown>) => void,
  o: { debug?: boolean } = {},
): Promise<AgentPayload> {
  const env = aiEnv(c)
  const { p, ticket, web } = prep
  const webTokens = () => (web?.result ? web.result.inTokens + web.result.outTokens : 0)
  const emb = readProfile(env) // the embedding profile of every query (AI_EMBED_READ)
  const ctx = {
    db: env.DB,
    index: getIndex(env, prep.host, { waitUntil: (t: Promise<unknown>) => waitUntil(c, t) }, emb),
    lang: input.lang,
    profile: input.profile,
    seen: new Map(),
    usage: { embedTokens: 0 },
    now: Date.now(),
    web,
    floor: vectorFloor(env, emb),
    margin: emb.margin,
    env,
  }
  // lead images: started the moment the web answer is back, beside the final model call (og.ts; never for the mock)
  let images: Promise<Record<string, string>> = Promise.resolve({})
  const onWeb = (w: WebAnswer) => {
    if (w.mock) return
    const timeoutMs = Math.min(5000, numVar(env.WEB_OG_TIMEOUT_MS, 1500))
    images = ogImages(env.RL, w.sources.map((s) => s.url), { timeoutMs, waitUntil: (t) => waitUntil(c, t) }).then((m) => {
      if (Object.keys(m).length) send?.({ t: 'images', images: m })
      return m
    })
  }
  const bridgeVideos = (hits: BridgeHit[]) => hits.map((h) => ({ term: h.term, videos: h.rows.map(toAgentVideo) }))
  let res
  try {
    const run: AgentInput = { messages: input.messages, lang: input.lang, ...((env.AI_AGENT_REASONING ?? '').trim() === 'none' ? { reasoning: 'none' as const } : {}) }
    res = await runAgent(p, ctx, run, {
      ...hooks,
      web: (w) => {
        onWeb(w)
        hooks.web?.(w)
      },
      ...(send
        ? {
            library: (b) => send({ t: 'library', library: { hits: bridgeVideos(b.hits), misses: b.misses } }),
            videos: (ids) => send({ t: 'videos', videos: ids.map((id) => ctx.seen.get(id)).filter(Boolean).map(toAgentVideo) }),
            plan: (pl) => send({ t: 'plan', ...pl }),
            blocks: (b, pending) => send({ t: 'blocks', blocks: b, pending }),
            shorts: (v) => send({ t: 'shorts', shorts: v }),
            entities: (e) => send({ t: 'entities', entities: e }),
            play: (pl) => send({ t: 'play', play: pl }),
            reset: () => send({ t: 'reset' }),
          }
        : {}),
    })
  } catch (err) {
    console.error('ai failed', c.req.path, err instanceof Error ? err.message : String(err))
    ticket.commit((err instanceof AgentError ? err.tokens : 0) + webTokens(), false) // spend counts toward the budget; the request does not
    throw new AgentFailed('ai_unavailable')
  }
  // web tokens count against AI_DAILY_TOKEN_BUDGET like the agent's own (its searches have their own cap, web.ts)
  const tokens = res.inTokens + res.outTokens + res.embedTokens + webTokens()
  ticket.commit(tokens)
  const w = res.web
  const img = await images.catch(() => ({}) as Record<string, string>)
  const webSources = w?.ok ? w.sources.map((s) => (img[s.url] && !s.image ? { ...s, image: img[s.url] } : s)) : []
  const d = res.debug
  console.log(JSON.stringify({ evt: 'agent', ep, index: ctx.index.kind, ...(ctx.index.kind === 'vectorize' ? { emb: emb.id } : {}), route: d.route, form: d.form, kind: res.kind, strength: d.strength, webState: d.web, ...(d.vector ? { vec: d.vector } : {}), qlang: res.qlang, calls: res.calls, steps: res.steps.map((s) => s.tool), tin: res.inTokens, tout: res.outTokens, temb: res.embedTokens, videos: res.videos.length, shorts: res.shorts.length, blocks: res.blocks.map((b) => b.type), entities: res.entities.length, degraded: !!res.degraded, ms: res.timings, stages: d.stages, ...(w ? { web: { ok: w.ok, s: w.searches, f: w.fetches, tok: w.inTokens + w.outTokens, ms: w.ms, img: Object.keys(img).length } } : {}), ...(res.library.hits.length || res.library.misses.length ? { bridge: { hits: res.library.hits.map((h) => h.term), misses: res.library.misses } } : {}) }))
  const payload: AgentPayload = {
    v: 5,
    lang: input.lang,
    answer: res.answer,
    headline: res.headline,
    body: res.body,
    ...(res.blocks.length ? { blocks: res.blocks } : {}),
    next: res.next,
    kind: res.kind,
    library: res.library,
    videos: res.videos,
    ...(res.shorts.length ? { shorts: res.shorts } : {}),
    ...(res.entities.length ? { entities: res.entities } : {}),
    ...(res.play ? { play: res.play } : {}),
    qlang: res.qlang,
    steps: res.steps,
    cited: res.cited,
    ...(webSources.length ? { web: webSources } : {}),
    ...(res.degraded ? { degraded: true } : {}),
  }
  // names and subjects the library could not show: counted per ET day (POST /admin/wanted), never in the answer's substance
  const wanted = [...res.library.misses, ...res.wanted]
  if (wanted.length && !w?.mock && p.name !== 'mock') waitUntil(c, recordWanted(env.RL as never, wanted).catch((err) => console.error('wanted', String(err))))
  // shared with everyone who asks the same question: never an answer made with the asker's taste profile in the prompt
  // (launch review 2026-11-21, D7: the profile line was in the prompt, the answer was cached for 3 hours all the same)
  if (!o.debug && prep.cacheKey && !res.usedProfile && !res.profiled && !res.degraded && (res.videos.length || webSources.length || res.blocks.length || res.body.length > 200)) {
    // a question of one of the ready forms the pages offer (entry.ts: the Ask button's questions, the companion's
    // questions about a video's subject) is asked again and again: kept 24 hours instead of 3 (capped as any other)
    const ttl = fixedForm(input.messages[0]?.content ?? '', input.lang) ? FIXED_AGENT_TTL : AGENT_CACHE_TTL
    const kept: Kept & { at: string } = { model: p.model, at: new Date().toISOString(), payload, ...(res.capped ? { capped: res.capped } : {}) }
    waitUntil(c, env.RL.put(prep.cacheKey, JSON.stringify(kept), { expirationTtl: ttl }).catch((err) => console.error('agent cache', String(err))))
  }
  const tw = w ? w.inTokens + w.outTokens : 0
  return {
    ...payload,
    timings: res.timings,
    usage: { ...ticket.usage, model_calls: res.calls, tokens_in: res.inTokens, tokens_out: res.outTokens, tokens_embed: res.embedTokens, ...(w ? { tokens_web: tw, web_calls: w.searches + w.fetches } : {}) },
    ...(o.debug
      ? { debug: { ...d, emb: emb.id, tokens: { in: res.inTokens, out: res.outTokens, embed: res.embedTokens, web: tw, total: res.inTokens + res.outTokens + res.embedTokens + tw }, ...(w ? { web_searches: w.searches + w.fetches } : {}) } }
      : {}),
  }
}

/** JSON: prepare + run (no live events). */
async function agentReply(c: C, input: { messages: Msg[]; lang: Lang; profile: Profile | null }, ep: Endpoint, turnstile: unknown): Promise<AgentPayload | Response> {
  const prep = await agentPrepare(c, input, ep, turnstile)
  if (prep instanceof Response) return prep
  if ('cached' in prep) return prep.cached
  try {
    return await agentRun(c, prep, input, ep)
  } catch (err) {
    if (err instanceof AgentFailed) return c.json({ error: 'ai_unavailable' }, 502)
    throw err
  }
}

/** Stream: the same run, every step sent as it happens (see the header for the events). */
async function agentStream(c: C, input: { messages: Msg[]; lang: Lang; profile: Profile | null }, turnstile: unknown): Promise<Response> {
  const prep = await agentPrepare(c, input, 'agent', turnstile)
  if (prep instanceof Response) return prep
  if ('cached' in prep) return c.body(encodeEvent({ t: 'done', ...prep.cached, ms: 0 }), 200, SSE_HEADERS)
  const t0 = Date.now()
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const w = writable.getWriter()
  const enc = new TextEncoder()
  let open = true
  const send = (o: Record<string, unknown>) => {
    if (!open) return
    w.write(enc.encode(encodeEvent(o, t0))).catch(() => {
      open = false // the viewer left: keep the run going (it is paid for and may be cached), stop writing
    })
  }
  const hooks: AgentHooks = {
    step: (e) => send({ t: 'step', ...e }),
    web: (r) => send({ t: 'web', web: r.sources, ...(r.queries?.length ? { queries: r.queries } : {}) }),
    delta: (f, text) => send({ t: 'delta', f, text }),
  }
  const work = (async () => {
    await w.write(enc.encode(SSE_PAD)).catch(() => undefined)
    try {
      const out = await agentRun(c, prep, input, 'agent', hooks, send)
      send({ t: 'done', ...out })
    } catch (err) {
      if (!(err instanceof AgentFailed)) console.error('agent stream', err instanceof Error ? (err.stack ?? err.message) : String(err))
      send({ t: 'error', error: 'ai_unavailable' })
    }
  })().finally(() => w.close().catch(() => undefined))
  waitUntil(c, work)
  return c.body(readable, 200, SSE_HEADERS)
}

/** messages:[{role:"user"|"assistant", content}] -> Msg[] or the name of the bad field. */
function readMessages(v: unknown): Msg[] | string {
  if (!Array.isArray(v) || !v.length || v.length > AGENT_MAX_MESSAGES) return 'messages'
  const out: Msg[] = []
  for (const m of v) {
    if (!m || typeof m !== 'object') return 'messages'
    const role = (m as Record<string, unknown>).role
    const content = (m as Record<string, unknown>).content
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') return 'messages'
    out.push({ role, content })
  }
  const last = out[out.length - 1]
  if (last.role !== 'user' || !last.content.trim() || last.content.length > MAX_QUESTION) return 'messages'
  return out
}

export function aiRouter(render: RenderPage) {
  const ai = new Hono<AppEnv>()

  // ---------------------------------------------------------------- translate
  ai.post('/api/translate', limitBody, async (c) => {
    const body = await readBody(c)
    if (!body) return bad(c, 'body')
    const id = String(body.video_id ?? '')
    const lang = matchLang(body.lang)
    if (!VIDEO_ID_RE.test(id)) return bad(c, 'video_id')
    if (!lang) return bad(c, 'lang')
    const env = aiEnv(c)
    const video = await q.videoFull(env.DB, id)
    if (!video) return c.json({ error: 'not_found' }, 404)
    const subLangs = (video.sub_langs ?? '').split(',').filter(Boolean)
    const orig = subLangs[0]
    if (!orig) return c.json({ error: 'no_subtitles' }, 404)
    const p = provider(c)
    if (p instanceof Response) return p

    const cached = await r2GetJson<TrDoc>(env.SUBS, trKey(id, lang))
    if (Array.isArray(cached?.lines) && cached.lines.length && usableCache(cached.model, p)) {
      return c.json({ video_id: id, lang, from: cached.from ?? orig, source: 'cached', partial: !!cached.partial, lines: cached.lines })
    }
    // a subtitle track already in that language (or the original itself): free. zh-TW/zh-Hant tracks serve zh-Hant,
    // zh/zh-CN/zh-Hans tracks serve zh; without one, a track in the other Chinese script is used rather than a model call
    const same = subLangs.find((l) => matchLang(l) === lang) ?? (isChinese(lang) ? subLangs.find((l) => isChinese(matchLang(l))) : undefined)
    if (same) {
      const lines = await loadLines(env.SUBS, id, same)
      if (lines) return c.json({ video_id: id, lang, from: same, source: same === orig ? 'original' : 'subtitles', lines })
    }
    const lines = await loadLines(env.SUBS, id, orig)
    if (!lines) return c.json({ error: 'no_subtitles' }, 404)

    const ticket = await checkQuota(c, 'translate')
    if (ticket instanceof Response) return ticket
    const ts = await verifyTurnstile(c, body.turnstile)
    if (ts) {
      ticket.release()
      return ts
    }

    // every request makes its own translation: a job shared through a module-level map (until 2026-11-25) was a promise
    // kept across requests, which never settles once the request that started it is cut off (its viewer left), and then
    // every later request for the same video and language in this isolate waited on it with its quota ticket held
    const tally = { inTokens: 0, outTokens: 0 }
    let res: TranslateResult
    try {
      res = await translateLines(p, { lines, lang, title: video.title ?? '', channel: video.channel_name ?? '' }, tally)
      const doc: TrDoc = {
        video_id: id,
        lang,
        from: orig,
        source: `ai/${p.name}/${p.model}`,
        model: p.model,
        created_at: new Date().toISOString(),
        ...(res.partial ? { partial: true } : {}),
        lines: res.lines,
      }
      await r2PutJson(env.SUBS, trKey(id, lang), doc, { model: p.model, from: orig })
    } catch (err) {
      return upstreamFailed(c, err, ticket, tally.inTokens + tally.outTokens)
    }
    ticket.commit(res.inTokens + res.outTokens)
    return c.json({ video_id: id, lang, from: orig, source: 'translated', partial: res.partial, lines: res.lines, usage: ticket.usage })
  })

  // ---------------------------------------------------------------- ask about this video
  // body.ready = true: one of the watch page's ready questions (entry.ts, the companion): its answer is kept per video,
  // language and question for 30 days and served free (no daily count, no Turnstile, no D1 read) once the server has
  // checked that the question is one of this video's own (from its labels, before anything is kept: a forged or
  // out-of-date question is answered as the visitor's own and not kept). A question of one's own is never kept, as before.
  // body.stream = true (or Accept: text/event-stream): the answer as it is written, one JSON line per event (the agent's
  // pattern): {t:"delta", text} · {t:"done", …the JSON answer} · {t:"error", error}. Errors before the model call stay JSON.
  ai.post('/api/ask-video', limitBody, async (c) => {
    const body = await readBody(c)
    if (!body) return bad(c, 'body')
    const id = String(body.video_id ?? '')
    const question = String(body.question ?? body.q ?? '').trim()
    const lang = pickLang(c, body.lang)
    if (!VIDEO_ID_RE.test(id)) return bad(c, 'video_id')
    if (!question || question.length > MAX_QUESTION) return bad(c, 'question')
    if (!lang) return bad(c, 'lang')
    const streamed = body.stream === true || /text\/event-stream/i.test(c.req.header('accept') ?? '')
    const env = aiEnv(c)
    const p = provider(c)
    if (p instanceof Response) return p
    const key = body.ready === true ? await askVideoKey(id, lang, question) : null
    if (key) {
      const hit = await env.RL.get<KeptVideo>(key, 'json').catch(() => null)
      let usable = !!hit?.payload && usableCache(hit.model, p)
      // an answer from excerpts of a long video, made with less transcript than this member's plan reads: made again,
      if (hit?.payload && usable) {
        c.header('Cache-Control', 'no-store')
        const out = { ...hit.payload, cached: true }
        return streamed ? c.body(encodeEvent({ t: 'done', ...out, ms: 0 }), 200, SSE_HEADERS) : c.json(out)
      }
    }
    const video = await q.videoFull(env.DB, id)
    if (!video) return c.json({ error: 'not_found' }, 404)
    // a ready question is kept only when it is one of this video's own (its labels: one indexed read, on a miss only)
    let keep = false
    if (key) {
      const entities = await q.videoEntities(env.DB, id).catch(() => [])
      keep = videoQuestions({ video_id: id, content_type: video.content_type, sub_langs: video.sub_langs, entities }, makeT(lang), lang).some((x) => x.route === 'video' && x.q === question)
    }
    const ticket = await checkQuota(c, 'ask_video')
    if (ticket instanceof Response) return ticket
    const ts = await verifyTurnstile(c, body.turnstile)
    if (ts) {
      ticket.release()
      return ts
    }

    /** The model's answer (pieces to onDelta as it is written). From here to the model's reply every failure gives the
     *  ticket back (upstreamFailed): reading the transcript from R2 throwing held the reservation until midnight (sweep
     *  2026-11-25). */
    const run = async (onDelta?: (text: string) => void) => {
      const orig = (video.sub_langs ?? '').split(',').filter(Boolean)[0]
      const [lines, cachedSum] = await Promise.all([
        orig ? loadLines(env.SUBS, id, orig) : Promise.resolve(null),
        isChinese(lang) || lang === 'en' ? Promise.resolve(null) : env.RL.get<{ summary?: string }>(sumKey(id, lang), 'json').catch(() => null),
      ])
      const summary = (isChinese(lang) ? video.summary_zh : null) ?? video.summary_en ?? video.summary_zh ?? cachedSum?.summary ?? null
      let budget = ASK_VIDEO_CONTEXT_TOKENS
      const tr = lines ? transcriptForPrompt(lines, budget) : null
      const r = await p.complete({
        ...askVideoPrompt({
          lang,
          title: video.title ?? '',
          channel: video.channel_name ?? '',
          description: trimDesc(video.description, 2000),
          summary,
          tags: [video.content_type && video.content_type !== 'other' ? `format ${video.content_type}` : '', video.facts ?? ''].filter(Boolean).join('; ') || null,
          transcript: tr?.text,
          sampled: tr?.sampled,
          question,
        }),
        ...(onDelta ? { onDelta } : {}),
      })
      ticket.commit(r.inTokens + r.outTokens) // the tokens are spent: counted before anything else can fail
      const answer = plainText(r.text)
      const payload = { video_id: id, lang, answer, cites: lines ? parseCitations(answer, lines) : [], grounded: lines ? 'transcript' : 'metadata', sampled: !!tr?.sampled }
      // kept for everyone who taps the same ready question on this video (an answer from the transcript only)
      // (with the transcript tokens it read: a member whose plan reads more gets an answer from excerpts made again)
      const kept: KeptVideo = { model: p.model, at: new Date().toISOString(), payload, transcript: budget }
      if (key && keep && lines) waitUntil(c, env.RL.put(key, JSON.stringify(kept), { expirationTtl: ASK_VIDEO_TTL }).catch((err) => console.error('ask-video cache', String(err))))
      return { ...payload, usage: ticket.usage }
    }

    if (!streamed) {
      try {
        return c.json(await run())
      } catch (err) {
        return upstreamFailed(c, err, ticket)
      }
    }
    const t0 = Date.now()
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
    const w = writable.getWriter()
    const enc = new TextEncoder()
    let open = true
    const send = (o: Record<string, unknown>) => {
      if (!open) return
      w.write(enc.encode(encodeEvent(o, t0))).catch(() => {
        open = false // the viewer left: the answer is paid for and may be kept, so the run goes on
      })
    }
    const work = (async () => {
      await w.write(enc.encode(SSE_PAD)).catch(() => undefined)
      try {
        send({ t: 'done', ...(await run((text) => send({ t: 'delta', text }))) })
      } catch (err) {
        console.error('ai failed', c.req.path, err instanceof Error ? err.message : String(err))
        ticket.commit(0, false) // no answer: the request does not count
        send({ t: 'error', error: 'ai_unavailable' })
      }
    })().finally(() => w.close().catch(() => undefined))
    waitUntil(c, work)
    return c.body(readable, 200, SSE_HEADERS)
  })

  // ---------------------------------------------------------------- the agent
  ai.post('/api/agent', agentLimit, async (c) => {
    const body = await readBody(c)
    if (!body) return bad(c, 'body')
    const messages = readMessages(body.messages)
    if (typeof messages === 'string') return bad(c, messages)
    const lang = pickLang(c, body.lang)
    if (!lang) return bad(c, 'lang')
    // the browser sends its taste profile (state.js); a signed-in person whose browser sent none gets the one in their
    // synced lists (account/session.ts accountProfile: one read on the accounts database, never the content database)
    const input = { messages, lang, profile: sanitizeProfile(body.profile) ?? sanitizeProfile(await accountProfile(c)) }
    if (body.stream === true || /text\/event-stream/i.test(c.req.header('accept') ?? '')) return agentStream(c, input, body.turnstile)
    const out = await agentReply(c, input, 'agent', body.turnstile)
    return out instanceof Response ? out : c.json(forJson(out))
  })

  // ---------------------------------------------------------------- embedding job (admin)
  ai.post('/admin/embed', async (c) => {
    const env = aiEnv(c)
    const token = env.ADMIN_TOKEN
    if (!token) return c.json({ error: 'not_found' }, 404) // route disabled until the secret exists
    const auth = c.req.header('authorization') ?? ''
    const given = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() ?? ''
    if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    const n = Math.max(0, Math.min(2000, Number.parseInt(c.req.query('n') ?? '500', 10) || 0))
    if (n === 0) return c.json(await embedStatus(env, c.req.query('full') === '1'))
    const rep = await runEmbedJob(env, { n, dry: c.req.query('dry') === '1', source: 'admin' })
    return c.json(rep, rep.ok ? 200 : rep.skipped === 'unconfigured' ? 503 : 500)
  })

  // ---------------------------------------------------------------- demand the library cannot meet yet (admin)
  // POST /admin/wanted?days=7  -> {day: {term: count}} for the last N ET days (names web answers relied on, not in the library)
  ai.post('/admin/wanted', async (c) => {
    const env = aiEnv(c)
    const token = env.ADMIN_TOKEN
    if (!token) return c.json({ error: 'not_found' }, 404)
    const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
    if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    const days = Math.max(1, Math.min(30, Number.parseInt(c.req.query('days') ?? '7', 10) || 7))
    const out: Record<string, unknown> = {}
    for (let i = 0; i < days; i++) {
      const day = etDay(new Date(Date.now() - i * 86_400_000))
      const v = await env.RL.get(wantedKey(day), 'json').catch(() => null)
      if (v) out[day] = v
    }
    return c.json(out)
  })

  // ---------------------------------------------------------------- the AI's entrances, used (admin)
  // POST /admin/ai-entry?days=7 -> {day: {key: n}} for the last N ET days (entry.ts ENTRY_KEYS: cs / cq / co the companion
  // shown, a ready question tapped, one's own sent; fo / fq / ft:<kind of page> the Ask button opened, a ready question
  // tapped, one's own sent). Anonymous daily totals (lib/behavior.ts); each day is a primary-key prefix of bh_click_day.
  ai.post('/admin/ai-entry', async (c) => {
    const env = aiEnv(c)
    const token = env.ADMIN_TOKEN
    if (!token) return c.json({ error: 'not_found' }, 404)
    const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
    if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    const days = Math.max(1, Math.min(30, Number.parseInt(c.req.query('days') ?? '7', 10) || 7))
    const list = Array.from({ length: days }, (_, i) => etDay(new Date(Date.now() - i * 86_400_000)))
    const res = await env.DB.batch<{ k: string; n: number }>(list.map((day) => env.DB.prepare(`SELECT k, n FROM bh_click_day WHERE day = ?1 AND src = 'ai'`).bind(day)))
    const out: Record<string, Record<string, number>> = {}
    list.forEach((day, i) => {
      const rows = res[i]?.results ?? []
      if (rows.length) out[day] = Object.fromEntries(rows.map((r) => [r.k, r.n]))
    })
    return c.json(out)
  })

  // ---------------------------------------------------------------- search tuning (admin)
  // POST /admin/search-debug?q=…[&profile=g256]  -> the vector half of /search for one query (no cache, no cap),
  // embedded with that profile and looked up in its index whatever AI_EMBED_READ says (default: the read profile), so
  // both indexes can be compared and both floors calibrated on production before the read var is flipped. Each match
  // carries its exact cosine and Vectorize's approximate score (vec-score.ts); `order` says which stage ordered the list
  // (the exact stage gets a long budget here, so it is the exact order unless it failed; exact_in_budget says whether it
  // would have made the production budget AI_VECTOR_EXACT_MS); kept = matches over each floor; approx_order = the
  // order Vectorize's default scoring gives. &text=1 adds each video's embedding text (scripts/vector-ab.mjs judges it).
  ai.post('/admin/search-debug', async (c) => {
    const env = aiEnv(c)
    const token = env.ADMIN_TOKEN
    if (!token) return c.json({ error: 'not_found' }, 404)
    const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
    if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    const asked = c.req.query('profile')
    const p = asked ? profileById(asked) : readProfile(env)
    if (!p) return c.json({ error: 'bad_request', field: 'profile', profiles: Object.keys(PROFILES) }, 400)
    const index = getIndex(env, new URL(c.req.url).hostname, undefined, p)
    const text = normQuery(c.req.query('q') ?? '')
    if (!(index instanceof VectorizeIndex) || !env.AI || !text) return c.json({ error: 'unavailable', profile: p.id, binding: p.binding, bound: !!env[p.binding] }, 503)
    const floor = vectorFloor(env, p)
    const approxFloor = approxFloorOf(env, p)
    const t0 = Date.now()
    const { vectors, tokens } = await embedQueries(env.AI, p, [text])
    const t1 = Date.now()
    const r = await index.queryDetail(vectors[0], {}, SEARCH_WINDOW, { keep: true, exactMs: 15_000 })
    const d = debugView(r, { n: SEARCH_WINDOW, floor, approxFloor, budgetMs: index.exactMs })
    const ids = [...new Set([...d.matches.map((m) => m.id), ...d.approx_order.map((m) => m.id)])]
    const [cardList, texts] = await Promise.all([
      q.videosByIds(env.DB, ids, { listedOnly: true }),
      c.req.query('text') === '1' ? embedTextsById(env.DB, ids) : Promise.resolve(null),
    ])
    const cards = new Map(cardList.map((v) => [v.video_id, v]))
    const named = (m: DebugRow) => ({ ...m, title: cards.get(m.id)?.title ?? null, channel: cards.get(m.id)?.channel_name ?? null, ...(texts ? { text: texts.get(m.id) ?? null } : {}) })
    return c.json({
      q: text,
      profile: p.id, model: p.model, index: p.index, read: readProfile(env).id,
      floor, floor_from: floorSource(env, p), approx_floor: approxFloor,
      ...d,
      ms: { embed: t1 - t0, ...d.ms }, tokens,
      matches: d.matches.map(named),
      approx_order: d.approx_order.map(named),
    })
  })

  // ---------------------------------------------------------------- the agent for one question, with its workings (admin)
  // POST /admin/agent-debug?q=…&lang=en[&web=0]  -> the payload + debug (route, strength, web, stages, tokens). No Turnstile,
  // per-IP quota or cache; the tokens still count toward the day's AI_DAILY_TOKEN_BUDGET (and the web cap).
  ai.post('/admin/agent-debug', async (c) => {
    const env = aiEnv(c)
    const token = env.ADMIN_TOKEN
    if (!token) return c.json({ error: 'not_found' }, 404)
    const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
    if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    const question = (c.req.query('q') ?? '').trim()
    if (!question || question.length > MAX_QUESTION) return bad(c, 'q')
    const lang = matchLang(c.req.query('lang') ?? 'en') ?? 'en'
    const p = provider(c)
    if (p instanceof Response) return p
    const ticket = await budgetTicket(c)
    if (ticket instanceof Response) return ticket
    const host = new URL(c.req.url).hostname
    const messages: Msg[] = [{ role: 'user', content: question }]
    const web =
      c.req.query('web') === '0'
        ? null
        : await webHook(env, { mock: p.name === 'mock', local: isLocalHost(host), lang, langName: LANG_NAME[lang] ?? 'English', userTexts: [question], src: 'debug' })
    try {
      return c.json(await agentRun(c, { p, ticket, web, cacheKey: null, host }, { messages, lang, profile: null }, 'agent', {}, undefined, { debug: true }))
    } catch (err) {
      if (err instanceof AgentFailed) return c.json({ error: 'ai_unavailable' }, 502)
      throw err
    }
  })

  // ---------------------------------------------------------------- phone messages (admin)
  // POST /admin/notify-test[?report=1]  -> one test message to every channel, or the daily report for yesterday right now
  ai.post('/admin/notify-test', async (c) => {
    const env = aiEnv(c)
    const token = env.ADMIN_TOKEN
    if (!token) return c.json({ error: 'not_found' }, 404)
    const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
    if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    if (!notifyOn(env)) return c.json({ ok: false, error: 'no channel is configured (BARK_KEY, or TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)' }, 503)
    if (c.req.query('report') === '1') {
      await env.RL.delete(`report:${etDay()}`)
      return c.json({ ok: await dailyReport(env, new Date(new Date().setUTCHours(23, 0, 0, 0))) })
    }
    // per channel: true = accepted, false = refused or unreachable, null = not configured
    return c.json(await send(env, ...operatorText(env).test(), true))
  })

  // ---------------------------------------------------------------- D1 read replication (admin)
  // POST /admin/db-where -> which instance answers a read made through a session, and one made without
  // ({region, primary} from the result's meta). With read replication on, `session.primary` is false most of the time.
  ai.post('/admin/db-where', async (c) => {
    const env = aiEnv(c)
    const token = env.ADMIN_TOKEN
    if (!token) return c.json({ error: 'not_found' }, 404)
    const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
    if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    const where = (r: { meta?: Record<string, unknown> } | null) => ({ region: r?.meta?.served_by_region ?? null, primary: r?.meta?.served_by_primary ?? null, ms: r?.meta?.duration ?? null })
    const db = env.DB as D1Database & { withSession?: (constraint?: string) => { prepare: D1Database['prepare'] } }
    const plain = await env.DB.prepare('SELECT 1 AS x').all().catch(() => null)
    const session = typeof db.withSession === 'function' ? await db.withSession('first-unconstrained').prepare('SELECT 1 AS x').all().catch(() => null) : null
    return c.json({ flag: (env as { DB_READ_REPLICAS?: string }).DB_READ_REPLICAS ?? null, plain: where(plain), session: where(session) })
  })

  // ---------------------------------------------------------------- daily update (admin)
  ai.post('/admin/ingest', async (c) => {
    const env = aiEnv(c) as IngestEnv
    const token = env.ADMIN_TOKEN
    if (!token) return c.json({ error: 'not_found' }, 404)
    const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
    if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    // + the sitemap's pass, last full pass and URL counts (lib/sitemap.ts) and the name index pages' (lib/name-index.ts;
    // KV only)
    if (c.req.query('status') === '1') return c.json({ ...(await ingestStatus(env)), sitemap: await sitemapStatus(env), name_index: await nameIndexStatus(env) })
    const dry = c.req.query('dry') === '1'
    // a real pass spends YouTube units and model tokens: only with the kill switch on
    if (!dry && (env.INGEST_ENABLED ?? '').trim() !== '1') return c.json({ error: 'disabled', hint: 'set INGEST_ENABLED=1 or use dry=1' }, 409)
    const channels = (c.req.query('channels') ?? '').split(',').map((s) => s.trim()).filter((s) => /^UC[A-Za-z0-9_-]{22}$/.test(s)).slice(0, 50)
    const nq = Number.parseInt(c.req.query('n') ?? '', 10)
    const rep = await runIngest(env, { source: 'admin', dry, channels: channels.length ? channels : undefined, n: Number.isFinite(nq) ? Math.max(0, Math.min(nq, 500)) : undefined,
      deep: c.req.query('deep') === '1' })
    return c.json(rep, rep.ok ? 200 : 500)
  })

  // ---------------------------------------------------------------- takedowns (admin)
  ai.post('/admin/takedown', async (c) => {
    const env = aiEnv(c) as IngestEnv
    const token = env.ADMIN_TOKEN
    if (!token) return c.json({ error: 'not_found' }, 404)
    const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
    if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    if (c.req.query('list') === '1') {
      // SEARCH ingest_videos USING INDEX idx_ingest_videos_state (state=?)
      const rows = (await env.DB.prepare(`SELECT video_id, channel_id, reason, updated_at FROM ingest_videos WHERE state = ?1 ORDER BY updated_at`).bind(TAKEDOWN).all()).results ?? []
      return c.json({ takedowns: rows })
    }
    const raw = (c.req.query('ids') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    const bad = raw.filter((id) => !VIDEO_ID_RE.test(id))
    if (!raw.length || bad.length || raw.length > 50) return c.json({ error: 'bad_request', hint: 'ids=<11-char video id>,… (at most 50)', bad }, 400)
    const dry = c.req.query('dry') === '1'
    if (dry) return c.json(await takedownVideos(env, raw, { dry: true }))
    // the daily update's lock: a pass that read these rows before the takedown cannot write them back after it
    const lock = await takeLock(env.DB, `takedown:${Date.now()}`)
    if (!lock) return c.json({ error: 'busy', hint: 'a daily-update pass is running: try again in a few minutes' }, 409)
    try {
      return c.json(await takedownVideos(env, raw, { dry: false }))
    } finally {
      await freeLock(env.DB, lock).catch((err) => console.error('takedown lock', String(err)))
    }
  })

  // ---------------------------------------------------------------- /ask page
  ai.get('/ask', (c) => askPage(c, render))

  return ai
}
