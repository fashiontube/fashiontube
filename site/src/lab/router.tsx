// Guides (/guides, formerly /lab): "you ask, and you get something you can watch": a watch path, a season board or a
// syllabus made of real library videos, with save and progress on the device.
//   GET  /guides            the ask box, three ready examples, the viewer's saved guides, a short explanation (indexable,
//                           edge-cached like other pages)
//   GET  /guides/play?q=[&shape=path|board|syllabus]   the playable answer (shape: asked for, e.g. by an AI answer's
//                           "Play all"; a board still needs a house or designer; part of the cache key). A cached result is embedded in the page (renders at once). Otherwise
//                           public/lab.js asks POST /api/lab at once; the page carries the Turnstile site key (while
//                           verification is on), so the browser runs the check while the page loads and the first POST
//                           already has its token (no 403 round trip). noindex, not cached.
//   GET  /guides/play?ids=<≤ 12 video ids>&t=<title>   the same player for an explicit list ("Play all" on AI answers):
//                           no model call, primary-key lookups only, listed long videos only (live / upcoming, Shorts,
//                           channel-only and unknown ids skipped, order kept), title cleaned (search/logic.cleanTitle,
//                           ≤ 120 chars). noindex.
//   GET  /lab, /lab/play    301 to /guides, /guides/play with the query kept
//   POST /api/lab           {q, lang, shape?} -> a stream of JSON lines, sent as text/event-stream with no-transform so Cloudflare
//                           neither buffers nor compresses it (11-15: as application/x-ndjson the steps reached the
//                           browser all at once). Events, each with ms = time since the request started: {"t":"step","step":"read"|"find"|"write","note"?} ·
//                           {"t":"shape","shape"} · {"t":"plan","result"} (the videos, playable at once) ·
//                           {"t":"lines","lines","by"} · {"t":"web","web":{text,sources}} (fewer than 3 videos fit: a live web
//                           note, ai/web.ts) · {"t":"done","result","cached"?,"usage"?} · {"t":"error","error"}.
//                           Before the stream: 400 / 403 turnstile_* / 429 limit / 503 (JSON), exactly like /api/agent.
//   POST /admin/lab-debug   ?q=&lang=[&names=a,b] bearer ADMIN_TOKEN -> the parsed question, rules and final shape, the
//                           topic call (made only when it would be), search texts, every candidate with its vector score,
//                           keyword rank and why it was kept or dropped, the picks, timings per stage. No reasons are
//                           written and the cache is neither read nor written. names= stands in for the topic call.
// readyGuides(): the home page's "Start here" row: fixed questions whose results are in the cache (KV reads only).
// Shape: rules (logic.ts decideShape; the three examples always land on theirs). The model is asked about the subject
// only when the library has no entity for it (run.ts), at most once per question, before the reasons.
// Cost and limits: the same provider, quota bucket ("agent": AI_LIMIT_AGENT_IP / _GLOBAL) and daily token budget as
// /ask. A board makes no model call (D1 only), so it costs no free answer; like every answer that is not cached it passes
// Turnstile first (launch review 2026-11-21, B5: boards skipped both, and each one reads up to 20,000 links, so a script
// could ask for one board after another), and POST /api/lab is rate-limited per visitor (index.tsx).
// Results are cached in KV lab:v2:<lang>:<sha256(question)> for 24 h (mock entries are never served to a real model).
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { raw } from 'hono/html'
import type { AppEnv } from '../env'
import { AI_CSS_HREF } from '../views/layout'
import { dictFor, matchLang, ytHl, type Lang } from '../i18n'
import * as db from '../lib/db'
import { jsonForScript } from '../lib/format'
import { cleanTitle, parseIdList } from '../search/logic'
import type { GuideCardData } from '../views/components'
import { sameSecret } from '../ai/embed'
import { checkQuota, questionGate, verifyTurnstile, type Ticket } from '../ai/guard'
import type { RenderPage } from '../ai/page'
import { LANG_NAME } from '../ai/prompts'
import { AiConfigError, getProvider, isLocalHost, usableCache, type Provider } from '../ai/provider'
import { aiEnv, type C } from '../ai/types'
import { getIndex } from '../ai/vector'
import { webAnswer, type WebAnswer } from '../ai/web'
import { type Diag, type LabItem, type LabResult } from './build'
import { thumbUrl } from '../ai/retrieve'
import type { Shape } from './logic'
import { rules, runLab, type Rules } from './run'
import { linesPrompt, mergeLines, mockLines, parseLines } from './write'

const MAX_Q = 500
const CACHE_TTL = 24 * 60 * 60
const LAB_CSS = '/lab.css?v=4'
const NOINDEX = 'noindex, nofollow'

const normQ = (q: string) => q.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
async function sha256hex(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
/** v2 (11-15): relevance floor, 3–8 paths, related names; v1 entries are ignored. A shape asked for (?shape=) is part
 *  of the key: the same words asked as a syllabus are another result. */
const cacheKey = async (lang: string, q: string, shape?: Shape | null) => `lab:v2:${lang}:${await sha256hex(normQ(q))}${shape ? `:${shape}` : ''}`
/** ?shape= / body.shape: path | board | syllabus, else null. */
const shapeOf = (v: unknown): Shape | null => (v === 'path' || v === 'board' || v === 'syllabus' ? v : null)

type Cached = { model?: string; at?: string; result?: LabResult }
async function readCache(env: ReturnType<typeof aiEnv>, key: string, p: Provider | null): Promise<LabResult | null> {
  const hit = await env.RL.get<Cached>(key, 'json').catch(() => null)
  if (!hit?.result) return null
  // a board is the same whatever the model (no lines); lines written by the dev mock are never served to a real model
  if (p && !usableCache(hit.model, p)) return null
  return hit.result
}

function providerOf(c: C): Provider | null {
  try {
    return getProvider(aiEnv(c), new URL(c.req.url).hostname)
  } catch (err) {
    if (err instanceof AiConfigError) return null
    throw err
  }
}

/** UI strings for public/lab.js: every lab.* key, plus format (ct.*) and tier names (missing ones fall back to English). */
// (+ the site's offline line, account.err.network: lab.js when the request got no answer)
const labStrings = (lang: Lang) => Object.fromEntries(Object.entries(dictFor(lang)).filter(([k]) => k.startsWith('lab.') || k.startsWith('ct.') || k.startsWith('tier.short.') || k === 'account.err.network'))

// ---------------------------------------------------------------- pages

const ShapeIcon = ({ shape }: { shape: Shape | 'list' }) => (
  <svg class="lab-ico" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    {shape === 'path' ? (
      <>
        <circle cx="6" cy="6" r="2.2" />
        <circle cx="18" cy="12" r="2.2" />
        <circle cx="6" cy="18" r="2.2" />
        <path d="M8.2 6.6 15.8 11M15.8 13 8.2 17.4" />
      </>
    ) : shape === 'board' ? (
      <>
        <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
        <path d="M3.5 9.5h17M3.5 14.5h17M9.5 9.5v10M15 9.5v10" />
      </>
    ) : shape === 'list' ? (
      <>
        <path d="M9 6.5h11M9 12h11M9 17.5h11" />
        <path d="M4 5v3l2.4-1.5ZM4 10.5v3l2.4-1.5ZM4 16v3l2.4-1.5Z" />
      </>
    ) : (
      <>
        <rect x="4" y="5" width="16" height="15" rx="2.5" />
        <path d="M4 9.5h16M8.5 3.5v3M15.5 3.5v3M8 13.5l1.6 1.6L12.5 12" />
      </>
    )}
  </svg>
)

const SendIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 19V5" />
    <path d="m5 12 7-7 7 7" />
  </svg>
)

const TURNSTILE_JS = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
/** The Turnstile site key when verification is on (TURNSTILE_SECRET set): the page starts the check early. */
const siteKeyOf = (env: ReturnType<typeof aiEnv>) => (env.TURNSTILE_SECRET && env.TURNSTILE_SITE_KEY ? env.TURNSTILE_SITE_KEY : null)

const head = (turnstile = false, index = false) => (
  <>
    {!index && <meta name="robots" content={NOINDEX} />}
    <link rel="stylesheet" href={AI_CSS_HREF} data-ai-css="" />
    <link rel="stylesheet" href={LAB_CSS} />
    {turnstile && <link rel="preload" as="script" href={TURNSTILE_JS} />}
  </>
)

/** The play page of a question. */
export const guideHref = (q: string) => `/guides/play?q=${encodeURIComponent(q)}`

/** /guides: indexable and the same for everyone with the same language (saved guides are drawn by lab.js). */
function guidesPage(c: C, render: RenderPage) {
  const t = c.get('t')
  const lang = c.get('lang')
  const examples: { shape: Shape; q: string }[] = (['path', 'board', 'syllabus'] as Shape[]).map((shape) => ({ shape, q: t(`lab.ex.${shape}`) }))
  const ts = siteKeyOf(aiEnv(c))
  return render(c, {
    page: 'guides',
    nav: 'guides',
    title: t('lab.title'),
    description: t('lab.lead'),
    // no Turnstile script in the head here: lab.js loads it once the visitor starts typing a question (nothing goes to
    // Cloudflare's check on page load; the privacy page: the check runs before an AI request)
    head: head(false, true),
    scripts: ['/lab.js'],
    children: (
      <section class="lab" aria-labelledby="lab-title">
        <header class="lab-hero">
          <p class="lab-kicker">{t('lab.kicker')}</p>
          <h1 class="lab-hero__title" id="lab-title">
            {t('lab.h1')}
          </h1>
          <p class="lab-hero__lead">{t('lab.lead')}</p>
        </header>
        <form class="ai-composer lab-composer" id="lab-form" method="get" action="/guides/play">
          <span class="ai-ring" aria-hidden="true"></span>
          <label class="visually-hidden" for="lab-input">
            {t('lab.label')}
          </label>
          <span class="ai-composer__field">
            <textarea id="lab-input" class="ai-composer__input" name="q" rows={1} maxlength={MAX_Q} placeholder={t('lab.placeholder')} autocomplete="off" enterkeyhint="go" required></textarea>
            <span class="ask-hint" aria-hidden="true"></span>
            <kbd class="ai-composer__tab" aria-hidden="true">
              Tab
            </kbd>
          </span>
          <button class="ai-composer__send ask-btn" type="submit" aria-label={t('lab.send')} title={t('lab.send')}>
            <span class="ask-btn__sheen" aria-hidden="true"></span>
            <SendIcon />
          </button>
        </form>
        <h2 class="lab-h2">{t('lab.try')}</h2>
        <ul class="lab-examples">
          {examples.map((ex) => (
            <li>
              <a class="lab-example" href={guideHref(ex.q)} data-shape={ex.shape}>
                <span class="lab-example__shape">
                  <ShapeIcon shape={ex.shape} />
                  {t(`lab.shape.${ex.shape}`)}
                </span>
                <span class="lab-example__q">
                  {ex.q}
                </span>
                <span class="lab-example__d">{t(`lab.shape.${ex.shape}_d`)}</span>
              </a>
            </li>
          ))}
        </ul>
        <section class="lab-saved" id="lab-saved" aria-labelledby="lab-saved-title" hidden>
          <h2 class="lab-h2" id="lab-saved-title">
            {t('lab.saved')}
          </h2>
          <ul class="lab-saved__list" id="lab-saved-list"></ul>
          <p class="lab-note">{t('lab.sync_note')}</p>
        </section>
        <section class="lab-about" aria-labelledby="lab-about-title">
          <h2 class="lab-h2" id="lab-about-title">
            {t('lab.about_title')}
          </h2>
          <ol class="lab-about__steps">
            {[1, 2, 3].map((i) => (
              <li>
                <span class="lab-about__n" aria-hidden="true">
                  {i}
                </span>
                <span>{t(`lab.about_${i}`)}</span>
              </li>
            ))}
          </ol>
        </section>
        <p class="lab-fine">{t('lab.fine')}</p>
        <div class="lab-ts" id="lab-ts" aria-hidden="true"></div>
        <script id="lab-data" type="application/json">
          {raw(jsonForScript({ page: 'home', lang, ts, s: labStrings(lang) }))}
        </script>
      </section>
    ),
  })
}

/** An explicit list (/guides/play?ids=&t=) as a guide: listed long videos in the given order, nothing generated. */
async function listResult(c: C, ids: string[], title: string): Promise<LabResult> {
  const lang = c.get('lang')
  const cards = (await db.videosByIds(c.env.DB, ids, { listedOnly: true }).catch(() => [] as db.VideoCard[])).filter((v) => v.live_status !== 'live' && v.live_status !== 'upcoming')
  const items: LabItem[] = cards.map((v) => ({
    id: v.video_id,
    title: v.title ?? '',
    channel: v.channel_name ?? '',
    handle: v.channel_handle ?? null,
    dur: v.duration_sec,
    tier: v.tier,
    fmt: v.content_type,
    pub: v.published_at,
    thumb: thumbUrl({ video_id: v.video_id }),
  }))
  return { v: 2, q: title, lang, shape: 'path', kind: 'list', topic: title, entity: null, items, created_at: new Date().toISOString() }
}

async function playPage(c: C, render: RenderPage) {
  const t = c.get('t')
  const lang = c.get('lang')
  const url = new URL(c.req.url)
  const ids = parseIdList(c.req.query('ids'))
  const isList = c.req.query('ids') != null
  const q = isList ? cleanTitle(c.req.query('t')) || t('lab.list_title') : (c.req.query('q') ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_Q)
  if (!q || (isList && !ids.length)) return c.redirect('/guides', 302)
  const env = aiEnv(c)
  const shape = isList ? null : shapeOf(c.req.query('shape'))
  const result = isList ? await listResult(c, ids, q) : await readCache(env, await cacheKey(lang, q, shape), providerOf(c))
  // not cached: every answer passes Turnstile (a board too), so the browser starts it now (only when verification is on:
  // the TURNSTILE_SECRET secret is set) and the first POST carries a token
  const ts = result ? null : siteKeyOf(env)
  // a list is kept (saved, progress) under its ids; a question under its words
  const key = isList ? `ids:${ids.join(',')}` : null
  const href = isList ? `/guides/play?${new URLSearchParams({ ids: ids.join(','), t: q })}` : guideHref(q) + (shape ? `&shape=${shape}` : '')
  c.header('X-Robots-Tag', NOINDEX)
  c.header('Cache-Control', 'no-store')
  return render(c, {
    page: 'guides-play',
    nav: 'guides',
    title: q,
    description: t('lab.lead'),
    head: head(!!ts),
    scripts: ['/lab.js'],
    children: (
      <div class="lab-play" id="lab-play" data-state={result ? 'ready' : 'loading'} data-shape={result?.shape ?? ''}>
        <div class="lab-play__main">
          <div class="lab-play__stage">
            <div class="player lab-player" id="lab-player">
              <div id="lab-yt"></div>
            </div>
            <p class="lab-now" id="lab-now" aria-live="polite"></p>
          </div>
          <header class="lab-head">
            <a class="lab-back" href="/guides">
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M14.5 6 8.5 12l6 6" />
              </svg>
              {t('lab.back')}
            </a>
            <p class="lab-kicker" id="lab-shape"></p>
            <h1 class="lab-head__q" dir="auto">
              {q}
            </h1>
            <p class="lab-head__meta" id="lab-meta"></p>
            <div class="lab-actions" id="lab-actions" hidden>
              <button class="btn btn--primary" type="button" data-lab-play>
                <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="currentColor">
                  <path d="M8 5.5v13l10.5-6.5Z" />
                </svg>
                <span data-lab-play-label>{t('lab.play_all')}</span>
              </button>
              <button class="btn" type="button" data-lab-save aria-pressed="false">
                <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">
                  <path d="M6.5 4.5h11v15l-5.5-3.6-5.5 3.6Z" />
                </svg>
                <span data-lab-save-label>{t('lab.save')}</span>
              </button>
              <button class="btn" type="button" data-lab-share>
                <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 15V4M8 8l4-4 4 4" />
                  <path d="M6 12v6.5A1.5 1.5 0 0 0 7.5 20h9a1.5 1.5 0 0 0 1.5-1.5V12" />
                </svg>
                {t('lab.share')}
              </button>
            </div>
            <p class="lab-note" id="lab-sync" hidden>
              {t('lab.sync_note')}
            </p>
            <div class="lab-progress" id="lab-progress" hidden>
              <div class="lab-progress__track">
                <span class="lab-progress__bar" id="lab-progress-bar"></span>
              </div>
              <span class="lab-progress__text" id="lab-progress-text"></span>
            </div>
          </header>
        </div>
        <div class="lab-play__side">
          <div class="lab-gen" id="lab-gen" hidden={!!result}>
            <ol class="lab-steps" id="lab-steps" aria-live="polite">
              {(['read', 'find', 'write'] as const).map((s, i) => (
                <li class="lab-step" data-step={s} data-state={i === 0 ? 'active' : 'todo'}>
                  <span class="lab-step__dot" aria-hidden="true"></span>
                  <span class="lab-step__text">
                    {t(`lab.gen.${s}`)}
                    <span class="lab-step__note" data-note></span>
                  </span>
                </li>
              ))}
            </ol>
            <div class="lab-ts" id="lab-ts"></div>
          </div>
          <p class="lab-msg" id="lab-msg" role="status" hidden></p>
          <div class="lab-body" id="lab-body">
            {!result && (
              <div class="lab-skel" aria-hidden="true">
                {[0, 1, 2, 3].map(() => (
                  <div class="lab-skel__row">
                    <span></span>
                    <div>
                      <i style="width: 82%"></i>
                      <i style="width: 48%"></i>
                      <i style="width: 66%"></i>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          <p class="lab-note lab-note--by" id="lab-by" hidden></p>
          <p class="lab-fine">{isList ? t('lab.fine_list') : t('lab.fine')}</p>
        </div>
        <div class="lab-toast" id="lab-toast" role="status" aria-live="polite" hidden></div>
        <script id="lab-data" type="application/json">
          {raw(jsonForScript({ page: 'play', q, key, href, shape, lang, result, ts, yt: { origin: url.origin, hl: ytHl(lang), cc: lang }, s: labStrings(lang) }))}
        </script>
      </div>
    ),
  })
}

/** Questions of the home page's "Start here" row whose results are in the cache, as cards (KV reads only: no model call,
 *  no D1). A question that is not cached is left out. */
export async function readyGuides(c: C, questions: string[]): Promise<GuideCardData[]> {
  const env = aiEnv(c)
  const lang = c.get('lang')
  const p = providerOf(c)
  const got = await Promise.all(
    questions.map(async (q) => {
      const r = await readCache(env, await cacheKey(lang, q), p).catch(() => null)
      if (!r || !r.items?.length) return null
      return { href: guideHref(q), q, shape: r.shape, n: r.items.length, sec: r.items.reduce((a, v) => a + (v.dur ?? 0), 0), thumb: r.items[0]?.thumb ?? null } as GuideCardData
    }),
  )
  return got.filter((x): x is GuideCardData => !!x)
}

// ---------------------------------------------------------------- generation

/** /lab asks to learn or watch something ("get me into X"), not to buy it: the web note gives the background. */
const labWebQuestion = (q: string) =>
  `A viewer asked a fashion video library: "${q}". The library has few or no videos on it. In 2–4 sentences, in the language of their question, give the background they need to get into the subject: what it is, who matters, and where it stands now. No shopping or prices.`

type Send = (o: Record<string, unknown>) => Promise<void>
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  // no-transform: Cloudflare neither compresses nor buffers it; text/event-stream is never buffered either
  'Cache-Control': 'no-store, no-transform',
  'X-Accel-Buffering': 'no',
}
/** One event = one JSON line (the body stays NDJSON, so a lab.js cached from before this change still reads it; only
 *  the content type changed, which is what Cloudflare looks at). */
const sse = (o: Record<string, unknown>) => `${JSON.stringify(o)}\n`
/** A comment line first (":" = ignored by lab.js): some proxies hold the first few KB; this pushes the first event out. */
const SSE_PAD = `:${' '.repeat(2048)}\n`

async function generate(c: C, send: Send, o: { q: string; lang: Lang; p: Provider; key: string; ticket: Ticket | null; rules: Rules }) {
  const env = aiEnv(c)
  const { q, lang, p } = o
  let tokens = 0
  // dev only: with the offline mock everything takes milliseconds; LAB_DEV_DELAY_MS (a --var for wrangler dev) waits
  // that long at each stage so the progressive page (steps, videos first, reasons after) can be seen. Ignored with a
  // real model (production).
  const devDelay = p.name === 'mock' ? Math.min(10_000, Number((env as Record<string, unknown>).LAB_DEV_DELAY_MS ?? 0) || 0) : 0
  const pause = () => (devDelay ? new Promise((r) => setTimeout(r, devDelay)) : Promise.resolve())
  const host = new URL(c.req.url).hostname
  try {
    await send({ t: 'step', step: 'read' })
    await pause()
    const run = await runLab({
      env,
      host,
      p,
      q,
      lang,
      rules: o.rules,
      hooks: { step: (step, note) => send({ t: 'step', step, ...(note ? { note } : {}) }), shape: (shape) => send({ t: 'shape', shape }) },
    })
    await pause()
    tokens += run.tokens
    const { base, rows, context, skip } = run
    const shape = base.shape
    // the library is thin (fewer than 3 videos fit; boards excluded): a short live web note (ai/web.ts, same daily cap
    // and token budget as the agent's web_search), asked now so it runs beside the lines call; the videos are unchanged
    const webP: Promise<WebAnswer | null> | null =
      shape !== 'board' && rows.length < 3
        ? webAnswer(env, { question: labWebQuestion(q), lang }, {
            mock: p.name === 'mock',
            local: isLocalHost(host),
            src: 'lab',
            langName: LANG_NAME[lang] ?? 'English',
          }).catch(() => null)
        : null
    let web: WebAnswer | null = null
    const addWeb = async () => {
      web = webP ? await webP : null
      if (!web) return
      tokens += web.inTokens + web.outTokens
      if (!web.ok) return
      base.web = { text: web.text, sources: web.sources }
      await send({ t: 'web', web: base.web })
    }
    if (!rows.length) {
      await addWeb()
      o.ticket?.commit(tokens, tokens > 0) // nothing to show: counts only if a model call was made
      await send({ t: 'done', result: base, empty: true })
      return
    }
    await send({ t: 'plan', result: base })

    let degraded = false
    if (shape === 'board') {
      base.lines_by = 'none'
    } else if (p.name === 'mock') {
      await send({ t: 'step', step: 'write' })
      await pause()
      base.lines = mockLines(shape, rows, lang, skip)
      base.lines_by = 'mock'
    } else {
      await send({ t: 'step', step: 'write' })
      let got: (string | null)[] = []
      try {
        const r = await p.complete(linesPrompt({ lang, shape, question: q, rows, context }))
        tokens += r.inTokens + r.outTokens
        got = parseLines(r.text, rows.length)
      } catch (err) {
        console.error('lab lines failed', err instanceof Error ? err.message : String(err))
      }
      const m = mergeLines(shape, rows, got, lang, skip)
      base.lines = m.lines
      degraded = m.missing > Math.floor(rows.length / 3)
      base.lines_by = degraded ? 'labels' : p.model
    }
    if (base.lines) await send({ t: 'lines', lines: base.lines, by: base.lines_by })
    await addWeb()
    o.ticket?.commit(tokens)
    const w = web as WebAnswer | null
    console.log(JSON.stringify({ evt: 'lab', shape, topic_call: run.topicCall.made, videos: rows.length, tokens, degraded, ...(w ? { web: { ok: w.ok, s: w.searches, f: w.fetches } } : {}) }))
    if (!degraded) {
      const model = shape === 'board' ? 'none' : p.model
      const write = env.RL.put(o.key, JSON.stringify({ model, at: base.created_at, result: base }), { expirationTtl: CACHE_TTL }).catch((err) => console.error('lab cache', String(err)))
      try {
        c.executionCtx.waitUntil(write)
      } catch {
        await write
      }
    }
    await send({ t: 'done', result: base, ...(o.ticket ? { usage: o.ticket.usage } : {}) })
  } catch (err) {
    console.error('lab failed', err instanceof Error ? (err.stack ?? err.message) : String(err))
    o.ticket?.commit(tokens, false)
    await send({ t: 'error', error: 'internal' }).catch(() => undefined)
  }
}

export function labRouter(render: RenderPage) {
  const lab = new Hono<AppEnv>()
  const limit = bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: 'too_large', max_bytes: 4096 }, 413) })

  lab.get('/guides', (c) => guidesPage(c, render))
  lab.get('/guides/play', (c) => playPage(c, render))
  // the old names: permanent redirects, the query kept
  for (const [from, to] of [
    ['/lab', '/guides'],
    ['/lab/play', '/guides/play'],
  ])
    lab.get(from, (c) => c.redirect(to + new URL(c.req.url).search, 301))

  lab.post('/api/lab', limit, async (c) => {
    c.header('X-Robots-Tag', NOINDEX)
    const body = (await c.req.json<Record<string, unknown>>().catch(() => null)) ?? null
    if (!body || typeof body !== 'object') return c.json({ error: 'bad_request', field: 'body' }, 400)
    const q = String(body.q ?? body.question ?? '').replace(/\s+/g, ' ').trim()
    const lang = body.lang == null || body.lang === '' ? c.get('lang') : matchLang(body.lang)
    if (!q || q.length > MAX_Q) return c.json({ error: 'bad_request', field: 'q' }, 400)
    if (!lang) return c.json({ error: 'bad_request', field: 'lang' }, 400)
    const env = aiEnv(c)
    const p = providerOf(c)
    if (!p) return c.json({ error: 'ai_unconfigured' }, 503)
    const force = shapeOf(body.shape)
    const key = await cacheKey(lang, q, force)
    const hit = await readCache(env, key, p)
    if (hit) return c.body(sse({ t: 'done', result: hit, cached: true, ms: 0 }), 200, SSE_HEADERS)

    // shape from the rules (+ the library's entity); a model call follows for the reasons (path, syllabus) and, only
    // when the library has no entity for the subject, for the subject
    // (the rules' D1 lookup, the quota read and the token check run side by side: the token check is a round trip to
    // Cloudflare; a board needs no quota and ignores that answer, but needs the token like every other answer)
    const hasToken = !!(c.req.header('cf-turnstile-response') || (typeof body.turnstile === 'string' && body.turnstile))
    const [r, tk, early] = await Promise.all([rules(env.DB, q, force), checkQuota(c, 'agent'), hasToken ? verifyTurnstile(c, body.turnstile) : Promise.resolve(undefined)])
    let ticket: Ticket | null = null
    if (r.shape !== 'board') {
      if (tk instanceof Response) return tk
      const ts = early === undefined ? await verifyTurnstile(c, body.turnstile) : early
      if (ts) {
        tk.release() // no model call: a paid count taken before it goes back (ai/guard.ts)
        return ts
      }
      // its library searches take their part of the site's new searches this minute (ai/guard.ts questionGate); a board
      // reads a name's links, not a search
      const busy = await questionGate(c)
      if (busy) {
        tk.release()
        return busy
      }
      ticket = tk
    } else {
      // a board makes no model call: no free answer is counted (a limit reached does not stop it), but it passes the
      // browser check like every answer that is not cached (B5)
      if (!(tk instanceof Response)) tk.release()
      const ts = early === undefined ? await verifyTurnstile(c, body.turnstile) : early
      if (ts) return ts
    }

    const t0 = Date.now()
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
    const w = writable.getWriter()
    const enc = new TextEncoder()
    const send: Send = (o) => w.write(enc.encode(sse({ ...o, ms: Date.now() - t0 })))
    const work = (async () => {
      await w.write(enc.encode(SSE_PAD))
      await generate(c, send, { q, lang, p, key, ticket, rules: r })
    })()
      .catch((err) => console.error('lab stream', String(err)))
      .finally(() => w.close().catch(() => undefined))
    try {
      c.executionCtx.waitUntil(work)
    } catch {
      /* no execution context (tests) */
    }
    return c.body(readable, 200, SSE_HEADERS)
  })

  // ---------------------------------------------------------------- admin: why did a question get these videos?
  lab.post('/admin/lab-debug', async (c) => {
    const env = aiEnv(c)
    const token = env.ADMIN_TOKEN
    if (!token) return c.json({ error: 'not_found' }, 404) // route disabled until the secret exists
    const given = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? ''
    if (!given || !(await sameSecret(given, token))) return c.json({ error: 'unauthorized' }, 401)
    c.header('Cache-Control', 'no-store')
    const q = (c.req.query('q') ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_Q)
    const lang = matchLang(c.req.query('lang') ?? 'en') ?? 'en'
    if (!q) return c.json({ error: 'bad_request', field: 'q' }, 400)
    const p = providerOf(c)
    if (!p) return c.json({ error: 'ai_unconfigured' }, 503)
    const names = c.req.query('names') != null ? (c.req.query('names') ?? '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 6) : null
    const t0 = Date.now()
    const diag: Diag = { timings: {} }
    const r = await rules(env.DB, q)
    diag.timings.rules_ms = Date.now() - t0
    const host = new URL(c.req.url).hostname
    const run = await runLab({ env, host, p, q, lang, rules: r, diag, names })
    diag.timings.total_ms = Date.now() - t0
    const { base } = run
    return c.json({
      q,
      lang,
      provider: `${p.name}:${p.model}`,
      index: getIndex(env, host).kind,
      parsed: r.parsed,
      rules: { shape: r.shape, subject: r.subject, entity_lookups: r.ents.cands.map((x) => x.slug), entities_found: r.ents.found, needs_topic_call: r.needsTopic },
      topic_call: run.topicCall,
      shape: base.shape,
      topic: base.topic,
      entity: base.entity,
      related_in_library: base.related ?? [],
      search: diag.search ?? null,
      picked: base.items.map((x, i) => ({ n: i + 1, id: x.id, title: x.title, channel: x.channel, tier: x.tier, fmt: x.fmt, dur: x.dur })),
      board: base.board ? { rowsKind: base.board.rowsKind, filled: base.board.filled, rows: base.board.rows.length } : undefined,
      syllabus: base.syllabus ? { minutes: base.syllabus.minutes, days: base.syllabus.weeks.reduce((a, w) => a + w.days.length, 0), planned: base.syllabus.plannedDays } : undefined,
      timings: diag.timings,
      candidates: diag.candidates ?? [],
    })
  })

  return lab
}
