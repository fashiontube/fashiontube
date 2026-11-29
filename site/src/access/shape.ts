// What an agent gets back: compact objects built field by field from D1 rows (a whitelist, never a spread), so nothing
// the YouTube API Services policies keep out can slip through:
//   - no view, like or subscriber counts, and no order built on them (Developer Policies III.E.4);
//   - every video carries its FashionTube link (/v/<id>, Shorts /shorts/<id>) and its YouTube link;
//   - a description is never returned whole: a cleaned excerpt of at most EXCERPT_MAX characters.
import { cleanDescription, TIER_NAMES } from '../ai/embed-text'
import { duration } from '../lib/format'

export const SITE = 'https://fashiontube.org'
export const EXCERPT_MAX = 300
/** Excerpt length in lists (search results, a channel's recent videos). */
export const EXCERPT_LIST = 160

export const videoUrl = (id: string, short?: boolean | number | null) => `${SITE}/${short ? 'shorts' : 'v'}/${id}`
export const youtubeUrl = (id: string, short?: boolean | number | null) => (short ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`)
export const nameUrl = (slug: string) => `${SITE}/e/${encodeURIComponent(slug)}`
export const channelUrl = (c: { handle?: string | null; channel_id: string }) =>
  `${SITE}/c/${c.handle && /^@[\w.-]+$/.test(c.handle) ? c.handle : encodeURIComponent(c.handle || c.channel_id)}`
export const youtubeChannelUrl = (id: string) => `https://www.youtube.com/channel/${id}`

/** "P (Runway)" */
export const tierLabel = (t: string | null | undefined) => (t ? (TIER_NAMES[t] ? `${t} (${TIER_NAMES[t]})` : t) : undefined)
export const BANDS = ['featured', 'included', 'candidate'] as const
export const bandOf = (rank: number | null | undefined) => (rank != null && rank >= 0 && rank <= 2 ? BANDS[rank] : undefined)

const one = (s: string | null | undefined, max: number) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}
/** Drop undefined, null, '' and false (keeps objects small; a missing field means "not known" or "no"). */
const compact = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false)) as T

/** The fields a video shape reads (VideoRow of ai/retrieve.ts and VideoCard of lib/db.ts both have them). */
export type VideoIn = {
  video_id: string
  title: string | null
  published_at: string | null
  duration_sec: number | null
  tier: string | null
  content_type: string | null
  live_status?: string | null
  scheduled_start?: string | null
  is_short?: number | null
  channel_id: string
  channel_name: string | null
  channel_handle: string | null
  facts?: string | null
  description?: string | null
}

export type VideoOut = {
  id: string
  title: string
  url: string
  youtube: string
  channel?: string
  handle?: string
  published?: string
  duration?: string
  short?: true
  live?: 'live' | 'upcoming'
  starts?: string
  format?: string
  tier?: string
  labels?: string
  excerpt?: string
  why?: string
  stage?: string
}

/** One video. excerpt = max characters of the cleaned description (0 = none, capped at EXCERPT_MAX). */
export function videoOut(v: VideoIn, o: { excerpt?: number; why?: string; stage?: string; labels?: boolean } = {}): VideoOut {
  const short = !!v.is_short
  const live = v.live_status === 'live' || v.live_status === 'upcoming' ? v.live_status : undefined
  const n = Math.min(EXCERPT_MAX, Math.max(0, o.excerpt ?? 0))
  return compact({
    id: v.video_id,
    title: one(v.title, 200) || '(untitled)',
    url: videoUrl(v.video_id, short),
    youtube: youtubeUrl(v.video_id, short),
    channel: one(v.channel_name, 80) || undefined,
    handle: v.channel_handle || undefined,
    published: live === 'upcoming' ? undefined : v.published_at?.slice(0, 10),
    duration: duration(v.duration_sec) || undefined,
    short: short ? (true as const) : undefined,
    live,
    starts: live === 'upcoming' ? v.scheduled_start ?? undefined : undefined,
    format: v.content_type && v.content_type !== 'other' ? v.content_type : undefined,
    tier: tierLabel(v.tier),
    labels: o.labels === false ? undefined : one(v.facts, 200) || undefined,
    excerpt: n ? cleanDescription(v.description, n) || undefined : undefined,
    why: o.why || undefined,
    stage: o.stage || undefined,
  })
}

export type ChannelIn = {
  channel_id: string
  handle: string | null
  name: string | null
  tier: string | null
  band_rank: number
  score: number | null
  kind: string | null
  language: string | null
  region: string | null
  site_videos: number
  why: string | null
  why_en: string | null
}

/** One channel: who it is and the reason it is in the library (the English line; the Chinese one when no English). */
export function channelOut(c: ChannelIn, o: { why?: number } = {}) {
  return compact({
    name: one(c.name, 100) || c.handle || c.channel_id,
    handle: c.handle || undefined,
    id: c.channel_id,
    url: channelUrl(c),
    youtube: youtubeChannelUrl(c.channel_id),
    tier: tierLabel(c.tier),
    band: bandOf(c.band_rank),
    score: c.score ?? undefined,
    kind: c.kind || undefined,
    language: c.language || undefined,
    region: c.region || undefined,
    videos: c.site_videos || undefined,
    why: one(c.why_en || c.why, o.why ?? 300) || undefined,
  })
}

/** A name of the entity graph (house, designer, person, season …) with its page. */
export const nameOut = (e: { slug: string; type: string; name: string; count: number }, extra: Record<string, unknown> = {}) =>
  compact({ name: e.name, type: e.type, slug: e.slug, videos: e.count, url: nameUrl(e.slug), ...extra })

/** Types the name is also tagged under (entities.facets {"t": {type: n}}), most common first, its main type left out. */
export function alsoTypes(facets: string | null | undefined, main: string): string[] {
  try {
    const t = (JSON.parse(facets ?? '{}') as { t?: Record<string, number> }).t ?? {}
    return Object.entries(t)
      .filter(([k, n]) => k !== main && k !== 'ref' && n >= 3)
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k)
      .slice(0, 4)
  } catch {
    return []
  }
}

/** Every key anywhere in a value (tests: nothing named like a YouTube statistic leaves the server). */
export function allKeys(v: unknown, acc = new Set<string>()): Set<string> {
  if (Array.isArray(v)) for (const x of v) allKeys(x, acc)
  else if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) {
      acc.add(k)
      allKeys(x, acc)
    }
  return acc
}
