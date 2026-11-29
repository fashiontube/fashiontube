// Accounts: pages, sign-in, the signed-in person's data and sync.
//
//   GET  /account                 the account page (the same HTML for everyone; account-page.js asks /api/me)
//   GET  /api/me                  {signed_in:false} | {signed_in:true, email, created_at, usage, sync}; the counts in usage
//                                 are for the page's percentage, which never prints them
//   POST /api/auth/start          {email, turnstile?, lang?} -> {ok, expires_in} (the same whether or not the address has
//                                 an account) · 400 email · 403 turnstile_* · 429 too_many · 503 mail_unconfigured
//   POST /api/auth/verify         {email, code} | {email, link} -> {ok, created} + the session cookie · 400 code_invalid
//   POST /api/auth/signout        ends this session (cookie cleared)
//   POST /api/me/signout-all      ends every session of the account, this one too
//   GET  /api/me/state?kinds=     the synced lists {kinds: {kind: {data, at}}}
//   POST /api/me/state            {kinds: {kind: data}} -> {ok, stamps: {kind: at}} (last write wins per kind)
//   GET  /api/me/export           everything the account holds, as a JSON download
//   POST /api/me/delete           deletes the account (rows, lists, every session) and clears the cookie
//
// While accounts are closed (session.ts accountsOpen: ACCOUNTS_OPEN and the USERS binding) every route here but /api/me
// answers 404, and /api/me says {signed_in: false}: nothing can be signed into, synced or counted per account.
// Every answer that depends on the session is Cache-Control: private, no-store; pages never read the session, so the edge
// cache (index.tsx, keyed by URL + language + rail) can neither split on the cookie nor hand one person's page to another.
// Requests that change something must come from our own pages: Origin equal to this site's origin (403 otherwise), and
// over https outside local dev. Nothing here reads or writes the content database.
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import type { AppEnv } from '../env'
import { clientIp, limitsFor, nextEtMidnight, quotaKey, verifyTurnstile } from '../ai/guard'
import type { RenderPage } from '../ai/page'
import { aiEnv } from '../ai/types'
import { readCapped } from '../access/router'
import { etDay } from '../lib/format'
import { CONTACT_EMAIL } from '../lib/contact'
import { alert } from '../lib/notify'
import { matchLang, makeT } from '../i18n'
import {
  checkCode,
  clearCookie,
  CODE_TTL_S,
  emailKey,
  issueCode,
  newSessionId,
  newUserId,
  normCode,
  normEmail,
  readSessionId,
  sessionCookie,
  sessionHash,
  SESSION_MS,
  takeNewUser,
  take,
  takeSave,
  takeStart,
  takeVerify,
  LIMITS,
} from './auth'
import { deleteSession, deleteUser, deleteUserSessions, findOrCreateUser, insertSession, putState, setLocale, stateRows, stateStamps, userByEmail, userSessions, type User } from './db'
import { signInMail, sendMail } from './mail'
import { accountsOpen, currentAccount, isLocalDev, isSecure, usersDb } from './session'
import { isKind, KINDS, MAX_KIND_BYTES, normalizeKind, type Kind } from './sync'
import { AccountPage } from './views'

type C = Context<AppEnv>

export const ACCOUNT_CSS = '/account.css?v=9'
export const MAX_BODY = 4 * 1024
const MAX_STATE_BODY = KINDS.length * MAX_KIND_BYTES

const PRIVATE = 'private, no-store'
export const priv = (c: C) => c.header('Cache-Control', PRIVATE)

/** The body as JSON (an object), or null; reads at most `max` bytes (a chunked body too: access/router.tsx readCapped). */
export async function jsonBody(c: C, max: number): Promise<Record<string, unknown> | null> {
  const text = await readCapped(c.req.raw, max).catch(() => null)
  if (text == null) return null
  try {
    const v = JSON.parse(text || 'null')
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

/** State-changing requests: from our own pages only (CSRF: Origin must be this site's), over https outside local dev. */
export const sameOrigin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') return next()
  priv(c)
  const here = new URL(c.req.url)
  if (here.protocol !== 'https:' && !isLocalDev(c)) return c.json({ error: 'https_required' }, 403)
  const origin = c.req.header('origin')
  if (!origin || origin !== here.origin) return c.json({ error: 'bad_origin' }, 403)
  return next()
}

/** A page no other site may frame (a framed "Delete my account" could be clicked by a trick). */
export const noFrames: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next()
  const csp = c.res.headers.get('Content-Security-Policy')
  // the site's own frame-ancestors 'self' (index.tsx) becomes 'none' here
  if (csp) c.res.headers.set('Content-Security-Policy', /frame-ancestors/.test(csp) ? csp.replace(/frame-ancestors [^;]+/, "frame-ancestors 'none'") : `${csp}; frame-ancestors 'none'`)
  c.res.headers.set('X-Frame-Options', 'DENY')
}

/** 503 while this deployment has no accounts database. */
const needDb = (c: C) => (usersDb(c) ? null : c.json({ error: 'accounts_off' }, 503))

/** Accounts closed: the route does not exist (but /api/me, which a "/api/me/*" pattern also matches, answers). */
const whileClosed: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (accountsOpen(c.env) || c.req.path === '/api/me') return next()
  priv(c)
  return c.json({ error: 'not_found' }, 404)
}

/** A string's size as stored (UTF-8 bytes, not UTF-16 units). */
const bytes = (s: string) => new TextEncoder().encode(s).length

export function retryAfter(c: C, s: number) {
  c.header('Retry-After', String(Math.max(1, Math.ceil(s))))
}

/** The link in the mail: the code's twin, in the URL fragment (never sent to a server, never in a Referer or a log). */
const signInLink = (origin: string, email: string, token: string) => `${origin}/account#signin=${encodeURIComponent(email)}&k=${token}`

/** Today's AI answers as /api/me and the account page show them, counted the way ai/guard.ts counts them: by the account
 *  and this network's bucket (the Ask agent's count), so `used` is the larger of the two and `shared` says the network's
 *  count is part of it. The numbers are for the page to work with: it shows a percentage and a line, never the counts. */
export async function freeUsage(c: C, user: User) {
  const env = aiEnv(c)
  const limit = limitsFor(env, 'agent').ip
  const day = etDay()
  const read = (k: string) => env.RL.get(k).then((v) => Number(v ?? 0) || 0, () => 0)
  const [mine, net] = await Promise.all([read(quotaKey(day, 'agent', { user: user.id })), read(quotaKey(day, 'agent', { ip: clientIp(c) }))])
  return { used: Math.min(Math.max(mine, net), limit), limit, resets_at: nextEtMidnight().toISOString(), shared: true }
}

/** What /api/me says about the person's AI answers. */
async function meView(c: C, user: User) {
  return { usage: await freeUsage(c, user) }
}

/** The signed-in person (or the 401 / 503 to answer). */
export async function signedIn(c: C) {
  priv(c)
  const off = needDb(c)
  if (off) return off
  const a = await currentAccount(c)
  return a ?? c.json({ error: 'signed_out' }, 401)
}

export function accountRouter(render: RenderPage) {
  const r = new Hono<AppEnv>()
  const pageProps = (c: C) => ({
    t: c.get('t'),
    lang: c.get('lang'),
  })

  // ---------------------------------------------------------------- the page (the same for everyone)
  // Its script, public/account-page.js, is loaded by /account.js (every page) when body[data-page] is account. It may
  // not be framed by another site.
  r.use('/account', noFrames)
  r.get('/account', (c) =>
    render(c, {
      page: 'account',
      title: c.get('t')('account.title'),
      head: (
        <>
          <link rel="stylesheet" href={ACCOUNT_CSS} />
          <meta name="robots" content="noindex" />
        </>
      ),
      children: <AccountPage {...pageProps(c)} />,
    }),
  )

  r.use('/api/auth/*', whileClosed)
  r.use('/api/me/*', whileClosed)
  r.use('/api/auth/*', sameOrigin)
  r.use('/api/me', sameOrigin)
  r.use('/api/me/*', sameOrigin)

  // ---------------------------------------------------------------- who am I
  r.get('/api/me', async (c) => {
    priv(c)
    // closed: the same answer as for anyone signed out (cached pages' scripts stay quiet), and nothing is read
    if (!accountsOpen(c.env)) return c.json({ signed_in: false })
    const a = await currentAccount(c)
    if (!a) {
      // a cookie that no longer opens a session is cleared
      if (readSessionId(c.req.header('cookie'), isSecure(c))) c.header('Set-Cookie', clearCookie(isSecure(c)))
      return c.json({ signed_in: false })
    }
    // the session was moved forward today: the browser gets the cookie again with the new end
    const sid = a.renewed ? readSessionId(c.req.header('cookie'), isSecure(c)) : null
    if (sid && a.renewed) c.header('Set-Cookie', sessionCookie(sid, isSecure(c), Math.max(60, Math.floor((a.renewed - Date.now()) / 1000))))
    const db = usersDb(c)!
    const [view, sync] = await Promise.all([meView(c, a.user), stateStamps(db, a.user.id).catch(() => ({}))])
    return c.json({
      signed_in: true,
      id: a.user.id,
      email: a.user.email,
      created_at: new Date(a.user.created_at).toISOString(),
      ...view,
      sync,
    })
  })

  // ---------------------------------------------------------------- sign-in: a code by email
  r.post('/api/auth/start', async (c) => {
    const off = needDb(c)
    if (off) return off
    const body = await jsonBody(c, MAX_BODY)
    if (!body) return c.json({ error: 'bad_request' }, 400)
    const email = normEmail(body.email)
    if (!email) return c.json({ error: 'bad_request', field: 'email' }, 400)
    const local = isLocalDev(c)
    if (!local && !(c.env.AUTH_SECRET && c.env.AUTH_SECRET.length >= 16)) {
      console.error(JSON.stringify({ evt: 'auth', step: 'start', error: 'auth_secret_missing' }))
      return c.json({ error: 'auth_unconfigured' }, 503)
    }
    if (!local && !c.env.MAIL) {
      console.error(JSON.stringify({ evt: 'auth', step: 'start', error: 'mail_unconfigured' }))
      return c.json({ error: 'mail_unconfigured' }, 503)
    }
    const ts = await verifyTurnstile(c, body.turnstile)
    if (ts) return ts
    const db = usersDb(c)!
    const mailsPerDay = Number(c.env.AUTH_MAIL_DAILY_MAX ?? '') || LIMITS.mailsPerDay
    const lim = await takeStart(db, await emailKey(email), clientIp(c), Date.now(), mailsPerDay)
    if (lim) {
      // the site's day of sign-in mails used up: nobody new can sign in until midnight UTC, so the operator is told
      if (lim.scope === 'site') {
        console.error(JSON.stringify({ evt: 'auth', step: 'start', error: 'site_mail_cap', limit: mailsPerDay }))
        const job = alert(c.env as never, 'auth:mail_cap', 'FashionTube sign-in: the day\'s mail cap is reached', `${mailsPerDay} sign-in mails were sent today (UTC): new sign-ins wait until midnight UTC. If this is real traffic, raise AUTH_MAIL_DAILY_MAX; if not, a script is asking for codes.`).catch(() => undefined)
        try {
          c.executionCtx.waitUntil(job)
        } catch {
          /* no execution context (tests) */
        }
      }
      retryAfter(c, lim.retryAfterS)
      return c.json({ error: 'too_many', scope: lim.scope, retry_after_s: lim.retryAfterS }, 429)
    }
    const lang = matchLang(body.lang) ?? c.get('lang')
    const { code, link } = await issueCode(db, c.env.AUTH_SECRET, email, lang)
    const url = signInLink(new URL(c.req.url).origin, email, link)
    const mail = signInMail(makeT(lang), lang, code, url, CODE_TTL_S / 60)
    const sent = await sendMail(c.env, email, mail.subject, mail.text, mail.html, CONTACT_EMAIL || undefined)
    if (!sent.ok && local) {
      // local dev without the mail binding: the code goes to this terminal, and only here (never in production logs)
      console.log(`[dev] sign-in code for ${email}: ${code}  (link: /account#signin=${encodeURIComponent(email)}&k=${link})`)
      return c.json({ ok: true, expires_in: CODE_TTL_S, delivery: 'console' })
    }
    if (!sent.ok) {
      // the mail service refused: nobody can sign in until it sends again, so the operator is
      // told, at most once per 6 hours (lib/notify.ts alert), with the service's error code only
      if (sent.reason === 'failed') {
        const job = alert(c.env as never, 'auth:mail_failed', 'FashionTube sign-in: a sign-in mail could not be sent', `Cloudflare Email Service refused a sign-in mail (code ${sent.code ?? 'unknown'}). If this repeats, nobody can sign in: check Email Sending for fashiontube.org in the dashboard (domain, DNS, limits) and the send_email binding.`).catch(() => undefined)
        try {
          c.executionCtx.waitUntil(job)
        } catch {
          /* no execution context (tests) */
        }
      }
      return c.json({ error: sent.reason === 'unconfigured' ? 'mail_unconfigured' : 'mail_failed' }, sent.reason === 'unconfigured' ? 503 : 502)
    }
    console.log(JSON.stringify({ evt: 'auth', step: 'start', sent: true }))
    return c.json({ ok: true, expires_in: CODE_TTL_S })
  })

  r.post('/api/auth/verify', async (c) => {
    const off = needDb(c)
    if (off) return off
    const db = usersDb(c)!
    const body = await jsonBody(c, MAX_BODY)
    if (!body) return c.json({ error: 'bad_request' }, 400)
    const email = normEmail(body.email)
    const code = normCode(body.code)
    const link = typeof body.link === 'string' ? body.link : null
    if (!email || (!code && !link)) return c.json({ error: 'bad_request' }, 400)
    const ip = clientIp(c)
    const v = await takeVerify(db, ip)
    if (v.over) {
      retryAfter(c, v.retryAfterS)
      return c.json({ error: 'too_many', scope: 'ip', retry_after_s: v.retryAfterS }, 429)
    }
    // the try is counted before the comparison and the code is used once (auth.ts checkCode)
    const res = await checkCode(db, c.env.AUTH_SECRET, email, { code, link })
    if (res !== 'ok') return c.json({ error: 'code_invalid' }, 400)
    const now = Date.now()
    const lang = matchLang(body.lang) ?? c.get('lang')
    const known = await userByEmail(db, email)
    if (!known) {
      const n = await takeNewUser(db, ip, now)
      if (n.over) {
        retryAfter(c, n.retryAfterS)
        return c.json({ error: 'too_many', scope: 'new_accounts', retry_after_s: n.retryAfterS }, 429)
      }
    }
    const { user, created } = known ? { user: known, created: false } : await findOrCreateUser(db, email, lang, newUserId(), now)
    if (!created && user.locale !== lang) await setLocale(db, user.id, lang).catch(() => undefined)
    // a new session id at every sign-in; the one this browser had (if any) ends now (no session fixation)
    const secure = isSecure(c)
    const old = readSessionId(c.req.header('cookie'), secure)
    if (old) await deleteSession(db, await sessionHash(old)).catch(() => undefined)
    const sid = newSessionId()
    await insertSession(db, await sessionHash(sid), user.id, now, now + SESSION_MS)
    c.header('Set-Cookie', sessionCookie(sid, secure))
    console.log(JSON.stringify({ evt: 'auth', step: 'verify', ok: true, created, via: code ? 'code' : 'link' }))
    return c.json({ ok: true, created })
  })

  r.post('/api/auth/signout', async (c) => {
    const db = usersDb(c)
    const secure = isSecure(c)
    const sid = readSessionId(c.req.header('cookie'), secure)
    if (db && sid) await deleteSession(db, await sessionHash(sid)).catch(() => undefined)
    c.header('Set-Cookie', clearCookie(secure))
    return c.json({ ok: true })
  })

  // ---------------------------------------------------------------- the synced lists
  r.get('/api/me/state', async (c) => {
    const a = await signedIn(c)
    if (a instanceof Response) return a
    const asked = (c.req.query('kinds') ?? '').split(',').filter(isKind)
    const rows = await stateRows(usersDb(c)!, a.user.id, asked.length ? asked : undefined)
    const kinds: Record<string, { data: unknown; at: number }> = {}
    for (const row of rows) {
      if (!isKind(row.kind)) continue
      try {
        kinds[row.kind] = { data: JSON.parse(row.data), at: row.updated_at }
      } catch {
        /* a row that does not parse is skipped (it is overwritten by the next save) */
      }
    }
    return c.json({ kinds })
  })

  r.post('/api/me/state', async (c) => {
    const a = await signedIn(c)
    if (a instanceof Response) return a
    const body = await jsonBody(c, MAX_STATE_BODY)
    if (!body || !body.kinds || typeof body.kinds !== 'object') return c.json({ error: 'bad_request', max_bytes: MAX_STATE_BODY }, 400)
    const db = usersDb(c)!
    const now = Date.now()
    const stmts: D1PreparedStatement[] = []
    const stamps: Record<string, number> = {}
    for (const [k, v] of Object.entries(body.kinds as Record<string, unknown>)) {
      if (!isKind(k)) return c.json({ error: 'bad_request', field: k }, 400)
      const data = normalizeKind(k as Kind, v)
      if (data === null && k !== 'lang') return c.json({ error: 'bad_request', field: k }, 400)
      const text = JSON.stringify(data)
      if (bytes(text) > MAX_KIND_BYTES) return c.json({ error: 'too_large', field: k, max_bytes: MAX_KIND_BYTES }, 413)
      stmts.push(putState(db, a.user.id, k, text, now))
      stamps[k] = now
    }
    if (!stmts.length) return c.json({ ok: true, stamps })
    // saves per account per minute (a browser sends at most one every 30 s per tab): the database cannot be kept busy
    const w = await takeSave(db, a.user.id, now)
    if (w.over) {
      retryAfter(c, w.retryAfterS)
      return c.json({ error: 'too_many', retry_after_s: w.retryAfterS }, 429)
    }
    await db.batch(stmts)
    return c.json({ ok: true, stamps })
  })

  // ---------------------------------------------------------------- export, delete
  r.get('/api/me/export', async (c) => {
    const a = await signedIn(c)
    if (a instanceof Response) return a
    const [rows, sessions] = await Promise.all([stateRows(usersDb(c)!, a.user.id), userSessions(usersDb(c)!, a.user.id)])
    const u = a.user
    const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null)
    const out = {
      app: 'fashiontube',
      exported_at: new Date().toISOString(),
      account: {
        email: u.email,
        created_at: iso(u.created_at),
        language: u.locale,
      },
      lists: Object.fromEntries(
        rows.map((row) => {
          let data: unknown = null
          try {
            data = JSON.parse(row.data)
          } catch {
            data = row.data
          }
          return [row.kind, { data, updated_at: iso(row.updated_at) }]
        }),
      ),
      this_session: { started_at: iso(a.session.created_at), last_seen: iso(a.session.last_seen), expires_at: iso(a.session.expires_at) },
      // every browser signed in to the account (sweep 2026-11-25: the export held only this one), newest use first
      sessions: sessions
        .sort((x, y) => y.last_seen - x.last_seen)
        .map((s) => ({ started_at: iso(s.created_at), last_seen: iso(s.last_seen), expires_at: iso(s.expires_at), this_browser: s.id_hash === a.hash })),
    }
    c.header('Content-Disposition', `attachment; filename="fashiontube-account-${etDay()}.json"`)
    return c.body(JSON.stringify(out, null, 2), 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': PRIVATE })
  })

  // every session of this account ends (a lost or shared device included); this browser's cookie is cleared
  r.post('/api/me/signout-all', async (c) => {
    const a = await signedIn(c)
    if (a instanceof Response) return a
    await deleteUserSessions(usersDb(c)!, a.user.id)
    c.header('Set-Cookie', clearCookie(isSecure(c)))
    console.log(JSON.stringify({ evt: 'auth', step: 'signout_all', ok: true }))
    return c.json({ ok: true })
  })

  r.post('/api/me/delete', async (c) => {
    const a = await signedIn(c)
    if (a instanceof Response) return a
    await deleteUser(usersDb(c)!, a.user.id)
    c.header('Set-Cookie', clearCookie(isSecure(c)))
    console.log(JSON.stringify({ evt: 'auth', step: 'delete', ok: true }))
    return c.json({ ok: true })
  })

  return r
}
