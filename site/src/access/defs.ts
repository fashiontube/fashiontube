// Agent access: what a connecting model sees (server instructions, the 8 tools and their input schemas) and the
// argument checks (pure; the tool runs are in ./data.ts). Arguments are read leniently (a number given as a string,
// "P,K" or ["P","K"] for tiers, unknown keys ignored), out-of-range counts are clamped, and anything that cannot be
// read is a tool execution error that says what to send instead (the model can correct itself).
import { sinceNum } from '../ai/embed-text'
import type { ToolDef } from './protocol'

export const SERVER_INFO = { name: 'fashiontube', title: 'FashionTube', version: '1.0.0' }

export const INSTRUCTIONS = `FashionTube (https://fashiontube.org) is a fashion video database: more than 1.2 million fashion and beauty videos from 3,874 YouTube channels chosen by a written standard (runway shows, reviews and criticism, interviews, documentaries, fashion history, craft and tutorials, red carpet, beauty). Videos are labeled with their format and the names in them (houses, designers, people with their roles, seasons, events, items, materials, techniques, styles). It is updated every day. The tools call it the library.

Use it whenever the user asks about fashion or beauty and videos would help: what to watch about a show, collection, designer or house, how something is made, the history of a style, what is new.
- search_videos: find videos on any subject, in any language (filters: tier, format, channel, dates, Shorts).
- get_name: everything the library knows about one name (house, designer, person, season such as FW24, item, technique, style): how many videos, leading formats, related names, top and newest videos.
- get_video: one video's labels, channel and related videos (takes an id or a YouTube link).
- get_channel and list_channels: who a channel is and why it is in the library.
- whats_new: notable recent uploads, by tier, shelf (runway, interviews, craft, history, beauty, red carpet) or name.
- learning_path: an ordered watch list to learn a topic (history, then craft, then films and interviews, then criticism).
- library_guide: the 26 tiers, the formats and what a label holds, to choose filters well.

Cite every video you mention with its FashionTube link (the "url" field); you may add its YouTube link. The library holds chosen channels, not all of YouTube: an empty result means the library has nothing on it, not that it does not exist; say so and answer from your own knowledge. Results carry no view or like counts, so never describe a video as popular. Labels say what a video is about; current facts (who designs a house now, dates, prices) need another source.`

export const FORMATS = [
  'runway', 'review', 'interview', 'documentary', 'history', 'lecture', 'tutorial', 'backstage', 'red_carpet', 'street_style',
  'news', 'podcast', 'fashion_film', 'campaign', 'lookbook', 'event', 'haul', 'tryon', 'grwm', 'vlog', 'compilation',
]
export const SHELVES = ['runway', 'interviews', 'craft', 'history', 'beauty', 'red_carpet']
export const BANDS_IN = ['featured', 'included', 'candidate']
const TIER_RE = /^[A-Z]$/
export const MAX_RESULTS = 20

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const limit = (def: number, max: number, what = 'videos') => ({ type: 'integer', minimum: 1, maximum: max, default: def, description: `How many ${what} (1–${max}).` })
const tierProp = { type: 'string', description: 'Only channels of these tiers: letters A–Z, comma-separated, e.g. "P" (runway) or "A,B" (criticism, history). See library_guide.' }

export const TOOLS: ToolDef[] = [
  {
    name: 'search_videos',
    title: 'Search videos',
    description:
      'Search the library by keywords and meaning, in any language. Returns the best matching videos with title, channel, date, duration, format, tier, labels (the names in it), why it matched, and FashionTube and YouTube links. Add filters only when the user asks for them.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200, description: "What to find, in the user's words: 'Margiela tabi history', 'how to sew a French seam', 'Saint Laurent FW23 show'." },
        tier: tierProp,
        format: { type: 'string', enum: FORMATS, description: 'Only this kind of video.' },
        channel: { type: 'string', description: 'Only this channel: @handle, channel id or name.' },
        since: { type: 'string', description: 'Published on or after: YYYY-MM-DD, or 7d, 4w, 6m, 1y.' },
        until: { type: 'string', description: 'Published on or before: YYYY-MM-DD.' },
        kind: { type: 'string', enum: ['long', 'short', 'any'], default: 'long', description: 'Long videos (default), Shorts, or both.' },
        limit: limit(10, MAX_RESULTS),
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { title: 'Search videos', ...READ_ONLY },
  },
  {
    name: 'get_video',
    title: 'Get one video',
    description: "One video: its labels (format, categories, names with their roles: houses, designers, people, season, items …), channel, a short description excerpt, and related videos. Takes an 11-character video id or a YouTube or FashionTube link.",
    inputSchema: {
      type: 'object',
      properties: { video: { type: 'string', description: 'Video id (11 characters) or a youtube.com / youtu.be / fashiontube.org link.' } },
      required: ['video'],
      additionalProperties: false,
    },
    annotations: { title: 'Get one video', ...READ_ONLY },
  },
  {
    name: 'get_name',
    title: 'Look up a name',
    description:
      'Everything the library knows about one name: a house (Chanel), designer (Raf Simons), person, season (FW24), event, item, material, technique or style (quiet luxury). Returns its type, how many videos, leading formats, related names, top videos and newest videos, plus other names the words could mean. When the words are not one name, found is false and other_matches lists the names inside them.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 100, description: 'The name as written (Raf Simons, 香奈儿, FW24) or a FashionTube slug (raf-simons).' },
        limit: limit(8, 12, 'top videos'),
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: { title: 'Look up a name', ...READ_ONLY },
  },
  {
    name: 'get_channel',
    title: 'Get a channel',
    description: "A channel in the library: its tier, band (featured, included or candidate), vetting score, kind, language, the reason it is in the library, and its most recent videos.",
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', minLength: 1, maxLength: 120, description: '@handle, channel id (UC…), a YouTube channel link or the channel name.' },
        limit: limit(6, 12, 'recent videos'),
      },
      required: ['channel'],
      additionalProperties: false,
    },
    annotations: { title: 'Get a channel', ...READ_ONLY },
  },
  {
    name: 'list_channels',
    title: 'List channels',
    description: 'Channels of one tier, or channels whose name contains some words, best vetted first. Give tier or query (or both).',
    inputSchema: {
      type: 'object',
      properties: {
        tier: { type: 'string', description: 'One tier letter A–Z (see library_guide).' },
        query: { type: 'string', maxLength: 80, description: "Words in the channel's name or handle." },
        band: { type: 'string', enum: BANDS_IN, description: 'Only featured, included or candidate channels.' },
        limit: limit(12, MAX_RESULTS, 'channels'),
      },
      additionalProperties: false,
    },
    annotations: { title: 'List channels', ...READ_ONLY },
  },
  {
    name: 'whats_new',
    title: "What's new",
    description:
      'Notable recent uploads, newest first: by default from the featured channels; or from one tier, one home-page shelf, one name, or Shorts. Use at most one of tier, shelf and name.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 1, maximum: 30, default: 7, description: 'How far back (1–30 days).' },
        tier: { type: 'string', description: 'One tier letter A–Z.' },
        shelf: { type: 'string', enum: SHELVES, description: 'runway shows, interviews, craft (tutorials), history (history and documentaries), beauty, red_carpet.' },
        name: { type: 'string', maxLength: 100, description: 'A house, designer, person, season … (as for get_name).' },
        kind: { type: 'string', enum: ['long', 'short'], default: 'long', description: 'Long videos (default) or Shorts.' },
        limit: limit(10, MAX_RESULTS),
      },
      additionalProperties: false,
    },
    annotations: { title: "What's new", ...READ_ONLY },
  },
  {
    name: 'learning_path',
    title: 'Learning path',
    description: 'An ordered list of 3–8 videos to learn a topic: history first, then craft, then films and interviews, then criticism, each with its stage. Says so when the library is thin on the topic.',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string', minLength: 1, maxLength: 160, description: 'What to learn: "Savile Row tailoring", "the Chanel jacket", "Rei Kawakubo".' } },
      required: ['topic'],
      additionalProperties: false,
    },
    annotations: { title: 'Learning path', ...READ_ONLY },
  },
  {
    name: 'library_guide',
    title: 'Library guide',
    description: 'How the library is organized: the 26 tiers (with channel and video counts), the video formats, the home shelves, channel bands, the kinds of names in a label and their roles, link patterns and limits. Call it once to choose filters well.',
    inputSchema: { type: 'object', additionalProperties: false },
    annotations: { title: 'Library guide', ...READ_ONLY },
  },
]

export const TOOL_NAMES = TOOLS.map((t) => t.name)

// ---------------------------------------------------------------- argument checks

export type SearchArgs = { query: string; tiers: string[]; format?: string; channel?: string; since?: number; until?: string; kind: 'long' | 'short' | 'any'; limit: number }
export type VideoArgs = { id: string }
export type NameArgs = { name: string; limit: number }
export type ChannelArgs = { channel: string; limit: number }
export type ListChannelsArgs = { tier?: string; query?: string; band?: number; limit: number }
export type NewArgs = { days: number; tier?: string; shelf?: string; name?: string; kind: 'long' | 'short'; limit: number }
export type PathArgs = { topic: string }
export type Args = SearchArgs | VideoArgs | NameArgs | ChannelArgs | ListChannelsArgs | NewArgs | PathArgs | Record<string, never>

export type Checked<T> = { ok: true; args: T } | { ok: false; message: string }
class Bad extends Error {}
const bad = (m: string): never => {
  throw new Bad(m)
}

type Raw = Record<string, unknown>
const present = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')

function text(raw: Raw, key: string, o: { max: number; required?: boolean }): string | undefined {
  const v = raw[key]
  if (!present(v)) return o.required ? bad(`"${key}" is required.`) : undefined
  if (typeof v !== 'string' && typeof v !== 'number') return bad(`"${key}" must be a string.`)
  const s = String(v).normalize('NFKC').replace(/\s+/g, ' ').trim()
  return s.length > o.max ? s.slice(0, o.max).trim() : s
}

/** An integer, clamped to [min, max]; "10" is read as 10. */
function int(raw: Raw, key: string, def: number, min: number, max: number): number {
  const v = raw[key]
  if (!present(v)) return def
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN
  if (!Number.isFinite(n)) return bad(`"${key}" must be a whole number from ${min} to ${max}.`)
  return Math.min(max, Math.max(min, Math.round(n)))
}

function oneOf<T extends string>(raw: Raw, key: string, allowed: readonly T[], def?: T): T | undefined {
  const v = raw[key]
  if (!present(v)) return def
  const s = String(v).trim().toLowerCase().replace(/[\s-]+/g, '_')
  const hit = allowed.find((a) => a === s)
  return hit ?? bad(`"${key}" must be one of: ${allowed.join(', ')}.`)
}

/** "P", "p,k", "A B", ["A","B"] -> ["P"], ["A","B"] (≤ 6). */
export function tiersOf(v: unknown): string[] {
  if (!present(v)) return []
  const raw = Array.isArray(v) ? v.join(',') : typeof v === 'string' ? v : bad('"tier" must be letters A–Z, e.g. "P" or "A,B".')
  const parts = raw.toUpperCase().replace(/TIER/g, ' ').split(/[\s,;/|+]+/).filter(Boolean)
  if (!parts.length || parts.some((t) => !TIER_RE.test(t))) return bad('"tier" must be letters A–Z, e.g. "P" or "A,B" (see library_guide).')
  return [...new Set(parts)].slice(0, 6)
}

/** An 11-character video id from an id or a youtube.com / youtu.be / fashiontube.org link, else null. */
export function videoIdOf(s: string): string | null {
  const t = s.trim()
  if (/^[A-Za-z0-9_-]{11}$/.test(t)) return t
  const m = /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/|\/v\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/.exec(t)
  return m ? m[1] : null
}

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/
/** A date written YYYY-MM-DD is a day that exists (2024-13-45 and 2024-02-30 are refused, not read as some other day);
 *  anything else (the spans 7d, 4w …) is left to the parser. */
const realDay = (s: string) => {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s.trim())
  if (!m) return true
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const t = new Date(Date.UTC(y, mo - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d
}

/** Check and normalize one tool's arguments. `now` for relative dates (tests pass a fixed clock). */
export function checkArgs(tool: string, raw: Raw, now = Date.now()): Checked<Args> {
  try {
    switch (tool) {
      case 'search_videos': {
        const query = text(raw, 'query', { max: 200, required: true })!
        const sinceRaw = text(raw, 'since', { max: 20 })
        const since = sinceRaw ? ((realDay(sinceRaw) ? sinceNum(sinceRaw, now) : null) ?? bad('"since" must be YYYY-MM-DD (a day that exists) or a span like 7d, 4w, 6m, 1y.')) : undefined
        const until = text(raw, 'until', { max: 10 })
        if (until && !(ISO_DAY.test(until) && realDay(until))) bad('"until" must be YYYY-MM-DD (a day that exists).')
        const args: SearchArgs = {
          query,
          tiers: tiersOf(raw.tier ?? raw.tiers),
          format: oneOf(raw, 'format', FORMATS),
          channel: text(raw, 'channel', { max: 120 }),
          since,
          until,
          kind: oneOf(raw, 'kind', ['long', 'short', 'any'] as const, 'long')!,
          limit: int(raw, 'limit', 10, 1, MAX_RESULTS),
        }
        return { ok: true, args: args }
      }
      case 'get_video': {
        const v = text(raw, 'video', { max: 300 }) ?? text(raw, 'id', { max: 300 }) ?? text(raw, 'url', { max: 300 }) ?? bad('"video" is required: an 11-character id or a YouTube link.')
        const id = videoIdOf(v) ?? bad('"video" must be an 11-character YouTube video id or a youtube.com / youtu.be / fashiontube.org link.')
        return { ok: true, args: { id } }
      }
      case 'get_name':
        return { ok: true, args: { name: text(raw, 'name', { max: 100, required: true })!, limit: int(raw, 'limit', 8, 1, 12) } }
      case 'get_channel':
        return { ok: true, args: { channel: text(raw, 'channel', { max: 120 }) ?? text(raw, 'handle', { max: 120 }) ?? bad('"channel" is required: @handle, channel id, link or name.'), limit: int(raw, 'limit', 6, 1, 12) } }
      case 'list_channels': {
        const tiers = tiersOf(raw.tier)
        if (tiers.length > 1) bad('"tier" takes one letter here.')
        const query = text(raw, 'query', { max: 80 })
        if (!tiers.length && !query) bad('Give "tier" (one letter A–Z) or "query" (words in the channel name).')
        const band = oneOf(raw, 'band', BANDS_IN)
        return { ok: true, args: { tier: tiers[0], query, band: band ? BANDS_IN.indexOf(band) : undefined, limit: int(raw, 'limit', 12, 1, MAX_RESULTS) } }
      }
      case 'whats_new': {
        const tiers = tiersOf(raw.tier)
        if (tiers.length > 1) bad('"tier" takes one letter here.')
        const shelf = oneOf(raw, 'shelf', SHELVES)
        const name = text(raw, 'name', { max: 100 })
        if ([tiers[0], shelf, name].filter(Boolean).length > 1) bad('Use at most one of "tier", "shelf" and "name".')
        const kind = oneOf(raw, 'kind', ['long', 'short'] as const, 'long')!
        if (kind === 'short' && (shelf || name)) bad('"kind": "short" goes with "tier" or alone, not with "shelf" or "name".')
        return { ok: true, args: { days: int(raw, 'days', 7, 1, 30), tier: tiers[0], shelf, name, kind, limit: int(raw, 'limit', 10, 1, MAX_RESULTS) } }
      }
      case 'learning_path':
        return { ok: true, args: { topic: text(raw, 'topic', { max: 160 }) ?? text(raw, 'query', { max: 160 }) ?? bad('"topic" is required.') } }
      case 'library_guide':
        return { ok: true, args: {} }
    }
    return { ok: false, message: `Unknown tool: ${tool}` }
  } catch (err) {
    if (err instanceof Bad) return { ok: false, message: err.message }
    throw err
  }
}
