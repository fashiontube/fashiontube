// UI languages and how a request picks one. No imports, so node tests can load it directly (langs.test.mjs).

/** The UI languages, in switcher order: English first (the primary language). Code zh is Simplified Chinese
 *  (cookies and URLs already use it); pt is Brazilian Portuguese. */
export const LANGS = [
  { code: 'en', label: 'English' },
  { code: 'zh-Hant', label: '繁體中文' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'es', label: 'Español' },
  { code: 'pt', label: 'Português' },
  { code: 'de', label: 'Deutsch' },
  { code: 'fr', label: 'Français' },
  { code: 'it', label: 'Italiano' },
  { code: 'ar', label: 'العربية' },
  { code: 'zh', label: '简体中文' },
] as const

export type Lang = (typeof LANGS)[number]['code']

/** Languages with their own UI strings (all of LANGS now), in switcher order: the switcher lists them and
 *  Accept-Language may pick them. A language added to LANGS without strings stays out of this list. */
export const WITH_STRINGS = ['en', 'zh-Hant', 'ja', 'ko', 'es', 'pt', 'de', 'fr', 'it', 'ar', 'zh'] as const
export type StringsLang = (typeof WITH_STRINGS)[number]

const CODES = new Set<string>(LANGS.map((l) => l.code))
const AUTO = new Set<string>(WITH_STRINGS)
const RTL = new Set<string>(['ar'])

export const isLang = (v: unknown): v is Lang => typeof v === 'string' && CODES.has(v)
export const dirOf = (lang: Lang): 'ltr' | 'rtl' => (RTL.has(lang) ? 'rtl' : 'ltr')

/** Simplified (zh) or Traditional (zh-Hant) Chinese UI. */
export const isChinese = (lang: string | null | undefined): lang is 'zh' | 'zh-Hant' => lang === 'zh' || lang === 'zh-Hant'

/** BCP 47 tag for <html lang> and hreflang: zh -> zh-Hans, pt -> pt-BR (the strings are Brazilian); the other codes
 *  are valid tags already. */
export const htmlLang = (lang: Lang): string => (lang === 'zh' ? 'zh-Hans' : lang === 'pt' ? 'pt-BR' : lang)

/** The YouTube player's hl (interface language): it knows zh-TW, not zh-Hant (its pt is Brazilian already). */
export const ytHl = (lang: Lang): string => (lang === 'zh-Hant' ? 'zh-TW' : lang)

/** Any language tag (any case, "-" or "_") -> the UI language it means, or null when it is not one of LANGS.
 *  Chinese is script and region aware: Hant, TW, HK, MO (and Cantonese, yue) -> zh-Hant; Hans, CN, SG, MY and
 *  bare zh -> zh. Other languages by their primary subtag (pt-PT and pt-BR -> pt, es-MX -> es, ar-SA -> ar). */
export function matchLang(tag: unknown): Lang | null {
  if (typeof tag !== 'string') return null
  const parts = tag.trim().toLowerCase().replace(/_/g, '-').split('-')
  const primary = parts[0]
  if (primary === 'zh') {
    if (parts.includes('hant')) return 'zh-Hant'
    if (parts.includes('hans')) return 'zh'
    return parts.some((p) => p === 'tw' || p === 'hk' || p === 'mo') ? 'zh-Hant' : 'zh'
  }
  if (primary === 'yue') return 'zh-Hant'
  return isLang(primary) ? primary : null
}

/** Accept-Language -> the most preferred language that has UI strings, or null. */
export function acceptLang(accept: string | null | undefined): Lang | null {
  if (!accept) return null
  const prefs = accept
    .split(',')
    .map((part, i) => {
      const [tag, ...params] = part.trim().split(';')
      const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='))
      const w = q ? Number(q.slice(2)) : 1
      return { tag: tag.trim(), q: Number.isFinite(w) ? w : 0, i }
    })
    .filter((p) => p.tag && p.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i)
  for (const p of prefs) {
    const lang = matchLang(p.tag)
    if (lang && AUTO.has(lang)) return lang
  }
  return null
}

/** ?lang= beats cookie beats Accept-Language beats en. The query and the cookie may name any of LANGS (aliases
 *  such as zh-TW, zh-HK or zh-Hans are understood); Accept-Language only picks a language that has UI strings. */
export function pickLang(query?: string | null, cookie?: string | null, accept?: string | null): Lang {
  return matchLang(query) ?? matchLang(cookie) ?? acceptLang(accept) ?? 'en'
}
