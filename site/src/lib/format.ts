import type { Lang } from '../i18n'

export function duration(sec?: number | null): string {
  if (!sec || sec < 0) return ''
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  const mm = h ? String(m).padStart(2, '0') : String(m)
  return `${h ? h + ':' : ''}${mm}:${String(s).padStart(2, '0')}`
}

export function compact(n: number | null | undefined, lang: Lang): string {
  if (n == null) return ''
  try {
    return new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }).format(n)
  } catch {
    return String(n)
  }
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86400],
  ['month', 30 * 86400],
  ['week', 7 * 86400],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
]

export function relTime(iso: string | null | undefined, lang: Lang, now = Date.now()): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const diff = (t - now) / 1000
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
  for (const [unit, secs] of UNITS) {
    if (Math.abs(diff) >= secs) return rtf.format(Math.round(diff / secs), unit)
  }
  return rtf.format(0, 'minute')
}

export function shortDate(iso: string | null | undefined, lang: Lang): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  return new Intl.DateTimeFormat(lang, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'America/New_York' }).format(t)
}

export const thumb = (id: string) => `https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg`
/** Sharp card pictures (11-29: hqdefault is 480 px wide with black bars, soft on a 2x screen). hq720 = 1280×720 without
 *  bars; oar2 = a Short's own upright frame (720–1080 px wide). Not every video has them: public/app.js swaps a missing
 *  one (404 with a 120×90 placeholder) back to hqdefault, which every video has.
 *  YouTube's WebP copies (/vi_webp/), the same pixels at about half the bytes (measured 11-29 on 146 videos of the live
 *  site: hq720.webp 70 KB against 140 KB for the JPEG, there exactly when the JPEG is; oar2.webp 0.61 of the JPEG). */
const ytWebp = (id: string, name: string) => `https://i.ytimg.com/vi_webp/${encodeURIComponent(id)}/${name}.webp`
export const thumbHi = (id: string) => ytWebp(id, 'hq720')
export const thumbShort = (id: string) => ytWebp(id, 'oar2')
/** A 16:9 card picture's srcset: the two sizes that frame the video the way hq720 does, mqdefault 320×180 and hq720.
 *  (sddefault 640×480 and hqdefault 480×360 are 4:3 frames: cover crops a square, 4:3 or upright video differently in
 *  them, 1 in 20 of the measured videos, so they are only the fallback.) The browser takes mqdefault only where it is as
 *  sharp as the slot needs: a slot up to 320 px on a 1x screen (the related column, tiles); phones and 2x screens get
 *  hq720. */
export const thumbSet = (id: string) => `${ytWebp(id, 'mqdefault')} 320w, ${ytWebp(id, 'hq720')} 1280w`
/** `sizes` per card container: each slot's largest drawn width (measured 11-29 in Chromium from 320 to 2560 px; public/
 *  app.css), never less, since a slot drawn wider than its `sizes` gets a softer picture. Phones: full width (wide phones
 *  draw two across, which needs no other file). */
export const THUMB_SIZES = {
  /** .video-grid and its shelves: 313–560 px from 768 px */
  grid: '(max-width: 767.98px) 100vw, 560px',
  /** .video-grid--list (search results): 360 px beside the text (300 with the side column) */
  list: '(max-width: 767.98px) 100vw, 360px',
  /** .video-grid--compact (related videos beside the player): 168 px from 768 px */
  compact: '(max-width: 767.98px) 100vw, 168px',
  /** .tiles: two across on phones; minmax(220px, 1fr) from 768 px, at most 338 px (280 beside the full rail) */
  tiles: '(max-width: 767.98px) calc(50vw - 22px), (max-width: 1279.98px) 340px, 280px',
  /** .tiles--row (the home name shelves): as wide as .tiles, 2.3 across on phones */
  row: '(max-width: 767.98px) 45vw, (max-width: 1279.98px) 340px, 300px',
} as const
export type ThumbSizes = keyof typeof THUMB_SIZES

/** A channel picture from YouTube's image host, asked for at 3× the size it is drawn (`=s108` for a 36 px avatar)
 *  instead of the stored 800 px copy: about 2 KB instead of 27 KB, and a 108 px square to decode instead of 800 px.
 *  Any other URL is returned unchanged. */
export const avatarSrc = (src: string, px: number) =>
  src.replace(/^(https:\/\/yt3\.(?:ggpht|googleusercontent)\.com\/[^=]+=s)\d+(?=-|$)/, `$1${Math.min(800, Math.ceil(px * 3))}`)

/** The start of a long text as one line for a meta description or link preview: whitespace collapsed, cut at a word
 *  near `max` characters with an ellipsis. Nothing useful (empty, or only links) gives undefined. */
export function previewText(text: string | null | undefined, max = 180): string | undefined {
  const line = String(text ?? '').replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim()
  if (line.length < 20) return undefined
  if (line.length <= max) return line
  const cut = line.slice(0, max)
  const at = cut.lastIndexOf(' ')
  return (at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.!?，。、；：]+$/u, '') + '…'
}

/** A language or region code as a name in the reader's language ("it" -> "Italian", or its Chinese name on a Chinese page; "US" -> "United
 *  States"); undefined for "multi", an unknown code or where Intl.DisplayNames is missing (the page then says nothing). */
export function codeName(code: string | null | undefined, uiLang: string, type: 'language' | 'region' = 'language'): string | undefined {
  const c = String(code ?? '').trim()
  if (!c || c.toLowerCase() === 'multi' || c.toLowerCase() === 'und') return undefined
  try {
    const name = new Intl.DisplayNames([uiLang, 'en'], { type, fallback: 'none' }).of(c)
    return name && name.toLowerCase() !== c.toLowerCase() ? name : undefined
  } catch {
    return undefined
  }
}

/** JSON for <script type="application/json">: safe against </script> and U+2028/2029. */
export function jsonForScript(v: unknown): string {
  return JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
export const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{1,8})?$/
export const TIERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')

/** Day key in America/New_York (all scheduling/storage is ET). */
export function etDay(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

/** The deepest page of a list (launch review 2026-11-21, B4: /t/Y?page=500 read about 12,000 rows): 50 pages of 24 =
 *  1,200 videos. A page past it is read as the last one, and the pager offers no "next" there. */
export const MAX_PAGE = 50
/** A channel's own pages go deeper (one index walk of 24 rows a page): 100 pages = 2,400 videos. */
export const CHANNEL_MAX_PAGE = 100

export function clampInt(v: string | undefined | null, def: number, min: number, max: number): number {
  const n = Number.parseInt(v ?? '', 10)
  if (Number.isNaN(n)) return def
  return Math.min(max, Math.max(min, n))
}
