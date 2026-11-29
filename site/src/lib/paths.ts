import type { MiddlewareHandler } from 'hono'

/**
 * One address per page: a path that ends in "/" (/about/, /t/P/) answers 301 with the same path without it, the query
 * kept. GET and HEAD only (a POST to /mcp/ is left alone). The new address is built on this request's origin and its
 * path starts with exactly one "/", so "//other.host/" can never become a redirect to another site.
 */
export const trailingSlash: MiddlewareHandler = async (c, next) => {
  const method = c.req.method
  if (method !== 'GET' && method !== 'HEAD') return next()
  const url = new URL(c.req.url)
  if (url.pathname.length <= 1 || !url.pathname.endsWith('/')) return next()
  const path = `/${url.pathname.replace(/^\/+/, '').replace(/\/+$/, '')}`
  return c.redirect(url.origin + path + url.search, 301)
}
