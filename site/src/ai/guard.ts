// Guardrails for the AI endpoints (no surprise bills; limits read as tiers, not walls).
//   per-IP daily count per endpoint      ai:<ET day>:<ep>:ip:<ip>      vars AI_LIMIT_<EP>_IP (signed-out visitors, and
//                                                                      signed-in people too: personCounts)
//   per-person daily count per endpoint  ai:<ET day>:<ep>:u:<user id>  signed in: the same per-visitor limit, counted on
//                                                                      the account
//   global daily count per endpoint      q:g:<ep>                      vars AI_LIMIT_<EP>_GLOBAL
//   global daily token budget (in+out)   q:t:free:answers              var  AI_DAILY_TOKEN_BUDGET (every endpoint but
//                                                                      translations)
//   translations' own token budget       q:t:free:translate            var  AI_TRANSLATE_DAILY_TOKEN_BUDGET
// The per-person counts are in KV; the site-wide ones (the money fence) are atomic counters in the accounts database
// (account/quota.ts; launch review 2026-11-21, C2: in KV a burst read the same stale count and passed the day's budget by
// a multiple), taken before the call with a reservation (FREE_TOKEN_RESERVE, a translation TRANSLATE_TOKEN_RESERVE) and
// settled after it. Without the accounts database (a fork without accounts) they fall back to KV keys
// ai:<ET day>:<ep>:g and ai:<ET day>:tokens as before.
// Days roll at midnight America/New_York (lib/format.ts etDay()). KV is eventually
// consistent, so caps are approximate. Only model calls are counted: cache hits and label summaries
// are free and skip both the counters and Turnstile. Counters are written after the call succeeds.
import { etDay } from '../lib/format'
import { alert } from '../lib/notify'
import { strictGate } from '../lib/rate'
import { MAX_SUBJECTS } from './subjects'
import { adjustAll, dayWindow, freeGlobalKey, freeTokensKey, takeAll, type Take } from '../account/quota'
import { currentAccount, isLocalDev } from '../account/session'
import { LOCAL_HOST } from '../lib/https'
import { aiEnv, numVar, type AiBindings, type C } from './types'

export type Endpoint = 'translate' | 'ask_video' | 'ask' | 'summary' | 'agent'

export const DEFAULT_LIMITS: Record<Endpoint, { ip: number; global: number }> = {
  translate: { ip: 3, global: 10 },
  ask_video: { ip: 30, global: 1000 },
  ask: { ip: 30, global: 1000 },
  summary: { ip: 100, global: 3000 },
  agent: { ip: 40, global: 2000 },
}
export const DEFAULT_TOKEN_BUDGET = 4_000_000
/** Translations' own day budget (C1): one long translation is 25,000–100,000 tokens, which must never empty the day's
 *  answers. About 5–20 long translations a day, at most ~$0.4 at the agent model's prices. */
export const DEFAULT_TRANSLATE_TOKEN_BUDGET = 500_000
/** Tokens reserved against the free budget before each free model call (a translation: more, it is long). */
export const FREE_TOKEN_RESERVE = 8_000
export const TRANSLATE_TOKEN_RESERVE = 40_000
/** Which free token budget an endpoint draws on, its day limit and its reservation. */
export function freeBudget(env: AiBindings, ep: Endpoint): { name: 'answers' | 'translate'; limit: number; reserve: number; kvKey: (day: string) => string } {
  return ep === 'translate'
    ? { name: 'translate', limit: numVar(env.AI_TRANSLATE_DAILY_TOKEN_BUDGET, DEFAULT_TRANSLATE_TOKEN_BUDGET), reserve: TRANSLATE_TOKEN_RESERVE, kvKey: (day) => `ai:${day}:tokens:translate` }
    : { name: 'answers', limit: numVar(env.AI_DAILY_TOKEN_BUDGET, DEFAULT_TOKEN_BUDGET), reserve: FREE_TOKEN_RESERVE, kvKey: (day) => `ai:${day}:tokens` }
}
export function limitsFor(env: AiBindings, ep: Endpoint) {
  const k = ep.toUpperCase() as 'TRANSLATE' | 'ASK_VIDEO' | 'ASK' | 'SUMMARY' | 'AGENT'
  return {
    ip: numVar(env[`AI_LIMIT_${k}_IP`], DEFAULT_LIMITS[ep].ip),
    global: numVar(env[`AI_LIMIT_${k}_GLOBAL`], DEFAULT_LIMITS[ep].global),
  }
}

/** Next midnight in America/New_York as a Date (DST-safe: midnight is never skipped or repeated). */
export function nextEtMidnight(now = new Date()): Date {
  const [y, m, d] = etDay(now).split('-').map(Number)
  const tomorrow = etDay(new Date(Date.UTC(y, m - 1, d + 1, 12)))
  for (const offH of [4, 5]) {
    const t = new Date(Date.UTC(y, m - 1, d + 1, offH))
    if (etDay(t) === tomorrow && etDay(new Date(t.getTime() - 1)) !== tomorrow) return t
  }
  return new Date(Date.UTC(y, m - 1, d + 1, 5))
}

/**
 * The counting bucket of an address: IPv4 as it is; IPv6 by its /64, so the addresses one allocation rotates through share
 * a counter. The text is expanded first ("::" stands for any run of zero groups, so "2001:db8::1:2:3:4" is
 * 2001:db8:0:0:1:2:3:4), then the first four groups are written without leading zeros: one /64 is always one key,
 * "2001:db8:0:0::/64". An IPv4 address written as IPv6 (::ffff:1.2.3.4) is that IPv4 address. Anything unreadable is kept
 * as it is (lower-cased), so it still has a bucket of its own.
 */
export function ipBucket(raw: string): string {
  let ip = raw.trim().toLowerCase().replace(/%.*$/, '').replace(/^\[|\]$/g, '')
  if (!ip.includes(':')) return ip
  const v4 = /^(?:0{0,4}:){0,5}(?:0{0,4}:)?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip) ?? /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip)
  if (v4) return v4[1]
  // an embedded IPv4 tail counts as two groups
  ip = ip.replace(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/, (_m, a, b, c2, d) => `${((+a << 8) | +b).toString(16)}:${((+c2 << 8) | +d).toString(16)}`)
  const halves = ip.split('::')
  if (halves.length > 2) return ip
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return ip
  const groups = [...head, ...Array(fill).fill('0'), ...tail]
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return ip
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

export const clientIp = (c: C) => ipBucket(c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? '0.0.0.0')

/** What an answer says about the caller's limit: today's, what is left of it and when it starts again. */
export type Usage = {
  limit: number
  remaining: number
  resets_at: string
}
/** commit: after the model call (countRequest false = no answer: the request is not counted, its tokens are).
 *  release: no model call was made after all (Turnstile refused, a board, a cache hit): everything taken goes back. */
export type Ticket = {
  usage: Usage
  commit(tokens: number, countRequest?: boolean): void
  release(): void
}

const TTL = { expirationTtl: 60 * 60 * 48 }

/** scope "ip" = this caller's own daily limit (per IP signed out, per person signed in); "global" / "budget" =
 *  everyone's. */
export function limitBody(scope: 'ip' | 'global' | 'budget', limit: number, resetsAt: Date) {
  return { error: 'limit', scope, limit, remaining: 0, resets_at: resetsAt.toISOString() }
}

/** The daily count key of one endpoint: per person when signed in, else per IP (as before accounts). */
export const quotaKey = (day: string, ep: Endpoint, who: { user: string } | { ip: string }) => ('user' in who ? `ai:${day}:${ep}:u:${who.user}` : `ai:${day}:${ep}:ip:${who.ip}`)

/**
 * The per-person daily counts of one endpoint and their limits (the 429 "ip" scope). Signed out: the IP's bucket with the
 * visitor limit. Signed in: the account's count with its limit and the IP's bucket with the visitor limit, both counted
 * and both checked, so the answers of aliases and of signing out come out of one allowance.
 */
export function personCounts(day: string, ep: Endpoint, who: { id: string } | null, ip: string, personLimit: number, ipLimit: number) {
  const byIp = { key: quotaKey(day, ep, { ip }), limit: ipLimit }
  if (!who) return [byIp]
  const byUser = { key: quotaKey(day, ep, { user: who.id }), limit: personLimit }
  return [byUser, byIp]
}

const waitFor = (c: C, job: Promise<unknown>) => {
  try {
    c.executionCtx.waitUntil(job)
  } catch {
    /* no execution context (tests): the job runs on its own */
  }
}

/** The ET day this isolate last told the operator that a free budget was used up, per budget (a settled value only). */
const budgetToldOn = new Map<string, string>()

/** A free token budget is used up: free answers (or translations) stop for everyone until midnight ET. The operator hears
 *  it once a day (lib/notify.ts alert, quiet 20 h; this isolate asks KV at most once a day per budget), so a raise of
 *  AI_DAILY_TOKEN_BUDGET can be decided on the day. */
function budgetSpent(c: C, name: 'answers' | 'translate', limit: number) {
  const day = etDay()
  if (budgetToldOn.get(name) === day) return
  budgetToldOn.set(name, day)
  const v = name === 'translate' ? 'AI_TRANSLATE_DAILY_TOKEN_BUDGET' : 'AI_DAILY_TOKEN_BUDGET'
  const what = name === 'translate' ? 'Subtitle translations' : 'Free AI answers'
  waitFor(c, alert(c.env as never, `ai_budget:${name}`, `FashionTube: today's free AI budget is used up (${name})`,
    `${what} stop for everyone until midnight ET: ${limit.toLocaleString('en')} tokens (${v}) were spent today. If this is real use, raise ${v} in wrangler.jsonc.`, 20).catch(() => undefined))
}

/** What holds a caller on one endpoint besides the counts everyone shares: a signed-in person's own daily limit. */
type Terms = {
  personLimit: number
}

/** Check the caps before a model call. Returns a 429 Response, or a ticket to commit (or release) after the call. */
export async function checkQuota(c: C, ep: Endpoint): Promise<Ticket | Response> {
  const env = aiEnv(c)
  const lim = limitsFor(env, ep)
  const day = etDay()
  // whose counts apply (personCounts): signed out, the IP's bucket as before; signed in, the account's and the IP's
  // bucket both, so another address or signing out gives nothing extra. account/session.ts reads the accounts database
  // only when the request carries our cookie.
  const acct = await currentAccount(c)
  const users = (env as { USERS?: D1Database }).USERS
  // a signed-in person's own daily limit: the visitor limit
  let terms: Terms = { personLimit: lim.ip }
  const people = personCounts(day, ep, acct ? { id: acct.user.id } : null, clientIp(c), terms.personLimit, lim.ip)
  const budget = freeBudget(env, ep)
  // the site-wide counts: atomic in the accounts database, or (none bound) in KV as before
  const kvSite = users ? null : { gKey: `ai:${day}:${ep}:g`, tKey: budget.kvKey(day) }
  const [pRaw, gRaw, tRaw] = await Promise.all([
    Promise.all(people.map((p) => env.RL.get(p.key))),
    kvSite ? env.RL.get(kvSite.gKey) : null,
    kvSite ? env.RL.get(kvSite.tKey) : null,
  ])
  const pN = pRaw.map((x) => Number(x ?? 0) || 0)
  const gN = Number(gRaw ?? 0) || 0
  const tN = Number(tRaw ?? 0) || 0
  const resets = nextEtMidnight()
  c.header('Cache-Control', 'no-store')
  // translations' own budget used up stops translations only: the browser remembers a "budget" reply as a pause of every
  // answer (public/ai-limit.js), a "global" one for that endpoint
  const budgetScope = budget.name === 'translate' ? 'global' : 'budget'
  if (kvSite && tN >= budget.limit) {
    budgetSpent(c, budget.name, budget.limit)
    return c.json(limitBody(budgetScope, budget.limit, resets), 429)
  }
  if (kvSite && gN >= lim.global) return c.json(limitBody('global', lim.global, resets), 429)
  const full = people.findIndex((p, i) => pN[i] >= p.limit)
  if (full >= 0) return c.json(limitBody('ip', people[full].limit, resets), 429)
  // this person may: take one of the endpoint's day and the reservation of the budget, at once (a burst cannot pass)
  let taken: Take[] | null = null
  if (users) {
    const w = dayWindow()
    const takes: Take[] = [
      { key: freeGlobalKey(ep), ...w, amount: 1, limit: lim.global },
      { key: freeTokensKey(budget.name), ...w, amount: budget.reserve, limit: budget.limit },
    ]
    const got = await takeAll(users, takes)
    if (!got.ok && got.refused === 1) budgetSpent(c, budget.name, budget.limit)
    if (!got.ok) return got.refused === 1 ? c.json(limitBody(budgetScope, budget.limit, resets), 429) : c.json(limitBody('global', lim.global, resets), 429)
    taken = takes
  }
  const left = Math.min(...people.map((p, i) => p.limit - pN[i]))
  const usage: Usage = { limit: Math.min(...people.map((p) => p.limit)), remaining: Math.max(0, left - 1), resets_at: resets.toISOString() }
  let settled = false
  const settle = (deltas: { key: string; win: number; exp: number; delta: number }[]) => {
    if (settled || !taken || !users) return
    settled = true
    waitFor(c, adjustAll(users, deltas).catch((err) => console.error('free quota', String(err))))
  }
  return {
    usage,
    release() {
      // no model call: the endpoint's count and the reservation go back (the per-person counts were not touched)
      if (taken) settle([{ ...taken[0], delta: -1 }, { ...taken[1], delta: -budget.reserve }])
    },
    commit(tokens, countRequest = true) {
      if (taken) settle([{ ...taken[1], delta: Math.ceil(Math.max(0, tokens)) - budget.reserve }, ...(countRequest ? [] : [{ ...taken[0], delta: -1 }])])
      // per person (KV): read-modify-write again so concurrent requests in this isolate don't overwrite each other's counts
      const write = (async () => {
        const [p2, g2, t2] = await Promise.all([
          Promise.all(people.map((p) => env.RL.get(p.key))),
          kvSite && countRequest ? env.RL.get(kvSite.gKey) : null,
          kvSite && tokens > 0 ? env.RL.get(kvSite.tKey) : null,
        ])
        await Promise.all([
          ...(countRequest ? people.map((p, i) => env.RL.put(p.key, String(Math.max(pN[i], Number(p2[i] ?? 0) || 0) + 1), TTL)) : []),
          kvSite && countRequest ? env.RL.put(kvSite.gKey, String(Math.max(gN, Number(g2 ?? 0) || 0) + 1), TTL) : null,
          kvSite && tokens > 0 ? env.RL.put(kvSite.tKey, String(Math.max(tN, Number(t2 ?? 0) || 0) + Math.ceil(tokens)), TTL) : null,
        ])
      })().catch((err) => console.error('quota write', String(err)))
      waitFor(c, write)
    },
  }
}

/** How many of the site's new searches a minute (lib/rate.ts RATE_SEARCH_SITE_PER_MIN) one AI question takes: the
 *  library searches of its subjects, run side by side before the first model call (subjects.ts MAX_SUBJECTS). The model
 *  may ask for a lookup or two more, which are not counted: this is what a question costs D1 at least, as one unit is
 *  what a new search on /search costs. */
export const QUESTION_SEARCH_UNITS = MAX_SUBJECTS

/**
 * An AI question that will run (no kept answer; its daily counts and the browser check passed) reaches D1 with library
 * searches nobody asked before, like a new search on /search, so it takes QUESTION_SEARCH_UNITS of the site's new searches
 * this minute. The daily caps alone let a burst of questions put several hundred searches a minute on D1 (it holds about
 * 1.6 a second) while /search, /api/search/* and the agent access were held to the ceiling. Over it: 503 {error: "busy"}
 * with Retry-After and nothing taken of the minute; the AI box says "AI is unavailable right now. Try again in a moment."
 * (public/ai.js errorText), the guides their "Try again" line. The caller gives its ticket back. null = go on. `units`:
 * a question that may run more searches takes as many (the agent's searches for its subjects: agent.ts).
 */
export async function questionGate(c: C, units = QUESTION_SEARCH_UNITS): Promise<Response | null> {
  const g = await strictGate((c.env as { USERS?: D1Database }).USERS, c.env as never, { ip: '', cls: 'search', visitor: false, site: true, units })
  if (g.ok || g.scope !== 'site') return null
  console.log(JSON.stringify({ evt: 'rate', cls: 'question', scope: 'site' }))
  c.header('Retry-After', String(g.retryAfterS))
  c.header('Cache-Control', 'no-store')
  return c.json({ error: 'busy' }, 503)
}

/** Admin runs (POST /admin/agent-debug): no per-IP or per-endpoint count, but the day's token budget still applies and
 *  the tokens are added to it (an eval of 25 questions is ~200k tokens of the 3M). */
export async function budgetTicket(c: C): Promise<Ticket | Response> {
  const env = aiEnv(c)
  const budget = freeBudget(env, 'agent')
  const resets = nextEtMidnight()
  const usage = { limit: 0, remaining: 0, resets_at: resets.toISOString() }
  const users = (env as { USERS?: D1Database }).USERS
  if (users) {
    // the same atomic budget as free traffic: the reservation taken now, settled after the run
    const take: Take = { key: freeTokensKey(budget.name), ...dayWindow(), amount: budget.reserve, limit: budget.limit }
    const got = await takeAll(users, [take])
    if (!got.ok) return c.json(limitBody('budget', budget.limit, resets), 429)
    let settled = false
    const settle = (delta: number) => {
      if (settled) return
      settled = true
      waitFor(c, adjustAll(users, [{ ...take, delta }]).catch((err) => console.error('quota write', String(err))))
    }
    return { usage, release: () => settle(-budget.reserve), commit: (tokens) => settle(Math.ceil(Math.max(0, tokens)) - budget.reserve) }
  }
  const tKey = budget.kvKey(etDay())
  const tN = Number((await env.RL.get(tKey)) ?? 0) || 0
  if (tN >= budget.limit) return c.json(limitBody('budget', budget.limit, resets), 429)
  return {
    usage,
    release() {
      /* nothing was counted before the call */
    },
    commit(tokens) {
      if (!(tokens > 0)) return
      const write = env.RL.get(tKey)
        .then((t2) => env.RL.put(tKey, String(Math.max(tN, Number(t2 ?? 0) || 0) + Math.ceil(tokens)), TTL))
        .catch((err) => console.error('quota write', String(err)))
      waitFor(c, write)
    },
  }
}

/** What Cloudflare's test secret keys answer as the hostname (developers.cloudflare.com/turnstile/troubleshooting/testing). */
export const TURNSTILE_TEST_HOST = 'example.com'

/**
 * Was the challenge served on one of our pages? `hostname` is siteverify's "hostname where the challenge was served"
 * (sweep 2026-11-25: it was not checked, so a token solved on any host the site key allows, local development's
 * included, passed in production).
 * Accepted: CANONICAL_HOST (fashiontube.org); without one (a fork, a preview Worker) the request's own host; in local
 * development also loopback names and the test keys' example.com. A reply without a hostname is accepted (logged): only
 * Cloudflare decides what the reply holds, and the docs do not promise the field.
 */
export function turnstileHostOk(hostname: unknown, o: { canonical: string; requestHost: string; local: boolean }): boolean {
  if (hostname == null || hostname === '') {
    console.log(JSON.stringify({ evt: 'turnstile', note: 'no hostname in the reply' }))
    return true
  }
  const h = String(hostname).trim().toLowerCase()
  const canonical = o.canonical.trim().toLowerCase()
  if (canonical ? h === canonical : h === o.requestHost.toLowerCase()) return true
  return o.local && (h === o.requestHost.toLowerCase() || LOCAL_HOST.test(h) || h === TURNSTILE_TEST_HOST)
}

/**
 * Turnstile, only on paths that will call the model. Skipped (X-Turnstile: skipped) while the
 * TURNSTILE_SECRET secret is unset (local dev). Token: header cf-turnstile-response or body.turnstile.
 * Missing token -> 403 {error:"turnstile_required", site_key} so the client can render the widget and retry.
 * A token solved on a host that is not ours (turnstileHostOk) -> 403 turnstile_failed, codes ["hostname_mismatch"].
 */
export async function verifyTurnstile(c: C, bodyToken?: unknown): Promise<Response | null> {
  const env = aiEnv(c)
  const secret = env.TURNSTILE_SECRET
  if (!secret) {
    c.header('X-Turnstile', 'skipped')
    return null
  }
  const token = c.req.header('cf-turnstile-response') || (typeof bodyToken === 'string' ? bodyToken : '')
  if (!token) return c.json({ error: 'turnstile_required', site_key: env.TURNSTILE_SITE_KEY || null }, 403)
  const form = new FormData()
  form.append('secret', secret)
  form.append('response', token.slice(0, 2048))
  form.append('remoteip', c.req.header('cf-connecting-ip') ?? '')
  let ok = false
  let codes: string[] = []
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form, signal: AbortSignal.timeout(8000) })
    const out = (await r.json().catch(() => ({}))) as { success?: boolean; 'error-codes'?: string[]; hostname?: string }
    ok = !!out.success
    codes = out['error-codes'] ?? []
    if (ok) {
      const u = new URL(c.req.url)
      const canonical = String((c.env as { CANONICAL_HOST?: string }).CANONICAL_HOST ?? '')
      if (!turnstileHostOk(out.hostname, { canonical, requestHost: u.hostname, local: isLocalDev(c) || LOCAL_HOST.test(u.hostname) })) {
        ok = false
        codes = ['hostname_mismatch']
        console.log(JSON.stringify({ evt: 'turnstile', note: 'hostname_mismatch', hostname: String(out.hostname).slice(0, 80) }))
      }
    }
  } catch {
    codes = ['siteverify_unreachable']
  }
  if (!ok) return c.json({ error: 'turnstile_failed', codes, site_key: env.TURNSTILE_SITE_KEY || null }, 403)
  c.header('X-Turnstile', 'verified')
  return null
}
