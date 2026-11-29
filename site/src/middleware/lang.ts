import type { MiddlewareHandler } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { AppEnv } from '../env'
import { dirOf, makeT, matchLang, pickLang } from '../i18n'

/** Language: ?lang= (also remembered in a cookie), then cookie, then Accept-Language, then en (i18n/langs.ts). */
export const langMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const q = c.req.query('lang')
  const lang = pickLang(q, getCookie(c, 'lang'), c.req.header('accept-language'))
  const chosen = matchLang(q) // ?lang=zh-TW is remembered as zh-Hant
  if (chosen) setCookie(c, 'lang', chosen, { path: '/', maxAge: 60 * 60 * 24 * 365, sameSite: 'Lax' })
  c.set('lang', lang)
  c.set('dir', dirOf(lang))
  c.set('t', makeT(lang))
  await next()
  c.header('Vary', 'Cookie, Accept-Language', { append: true })
}
