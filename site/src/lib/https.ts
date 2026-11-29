// https only (security review 2026-11-19, M4): plain http goes to https with a 308 (method and body kept), and every https
// answer carries Strict-Transport-Security for a year, so a network in the middle cannot serve the site over http and
// relay a sign-in. www.fashiontube.org goes to fashiontube.org (301 over https).
// Not for local development: wrangler dev serves plain http (it shows this project as http://fashiontube.org with a
// loopback client: account/session.ts isLocalDev) and tests use localhost. The edge cache's own re-render (index.tsx)
// asks again for the https URL it was given, so it never meets the redirect; the cron does not go through fetch.
// Any other host that reaches the Worker (its workers.dev address) answers GET and HEAD with a 301 to the same path on
// CANONICAL_HOST (launch review 2026-11-21, D3: it served the whole site as a second origin, with its own sign-in, its own
// cache and itself as canonical). Other methods are left alone (a form or another site already posting there keeps working).
// CANONICAL_HOST "" turns this off (a fork, a preview Worker); local development is never redirected.
import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '../env'
import { isLocalDev } from '../account/session'

/** Hostnames of local development (also accepted as Turnstile's hostname there: ai/guard.ts turnstileHostOk). */
export const LOCAL_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1|0\.0\.0\.0|.+\.localhost)$/i
export const HSTS = 'max-age=31536000'

export const httpsOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  const u = new URL(c.req.url)
  const local = isLocalDev(c) || LOCAL_HOST.test(u.hostname)
  if (u.protocol === 'http:' && !local) {
    u.protocol = 'https:'
    if (u.hostname === 'www.fashiontube.org') u.hostname = 'fashiontube.org'
    return c.redirect(u.toString(), 308)
  }
  if (u.hostname === 'www.fashiontube.org') {
    u.hostname = 'fashiontube.org'
    return c.redirect(u.toString(), 301)
  }
  const canonical = (c.env.CANONICAL_HOST ?? '').trim().toLowerCase()
  if (canonical && !local && u.hostname !== canonical && (c.req.method === 'GET' || c.req.method === 'HEAD')) {
    // the path is set on the canonical origin, never resolved against it: "//other.host/x" (a path that starts with two
    // slashes) resolved as a relative URL is another host, which made the workers.dev address an open redirect (sweep
    // 2026-11-25)
    const to = new URL(`https://${canonical}`)
    to.pathname = u.pathname
    to.search = u.search
    return c.redirect(to.toString(), 301)
  }
  await next()
  if (u.protocol !== 'https:') return
  try {
    c.res.headers.set('Strict-Transport-Security', HSTS)
  } catch {
    // a response whose headers cannot change (passed through as it came): a copy that can
    c.res = new Response(c.res.body, c.res)
    c.res.headers.set('Strict-Transport-Security', HSTS)
  }
}
