// The AI's entrances beyond the header's box (2026-11-30: more visitors enter the AI; the question is written for them
// at the moment they have one, and one tap answers it without leaving the page).
//   the companion   the watch page's strip "Ask about this video": 3-4 ready questions about THIS video, answered in place
//                   (the video keeps playing), and the field for a question of one's own (the old lower box, merged in)
//   the float       a round Ask button in the bottom-end corner of every page, opening a sheet (touch) or a popover
//                   (pointer) with three questions about where the visitor is
// Both are built here from what the page already has (the video's labels, the page's subject): no model call, no new D1
// read on page load; the strings are i18n keys (cq.* for the video, fq.* and the search chips' ask.* for the pages), in
// the 11 interface languages. Names of houses, designers, people, seasons and events go into every language as they are;
// common nouns (a technique, an item) only into English questions, so a Chinese question never carries an English
// "pattern drafting" in the middle.
// Routing: a question about what is said in the video (route "video") goes to POST /api/ask-video, which reads the
// transcript and answers with timestamps that seek the player; it is offered only when the video has subtitles. A
// question about the video's subject (route "expert") goes to the agent (POST /api/agent: library + web), whatever the
// transcript, and names its subject so the agent needs no page context.
// Caching (a cached answer is free: no daily count, no Turnstile, no model call): a ready video question is kept in KV per
// video, language and question (askVideoKey) for 30 days once the server has checked that it is one of that video's own
// questions (a forged or out-of-date question is answered as one's own and not kept); an agent question that has the
// form of a ready question (fixedForm) is kept 24 hours instead of the 3 hours of any single question (router.ts).
//   the page's own questions (12-04) the same three questions as the round button's sheet, in the page's own flow where
//                   the question arises: under the home page's line about the site (AI_HOME_ASK), in the head of a name, a
//                   channel or a channel-category page (AI_PAGE_ASK; on a name page it replaces the "Ask about" menu that
//                   led to /ask); a tap answers in place under them (public/page-ask.js), links to /ask without scripts
// Switches: AI_COMPANION and AI_FLOAT (wrangler.jsonc): "1" on (default), "preview" = only in a browser that opened a page
// with ?ai_preview=1 (public/app.js sets the cookie ai_preview; ?ai_preview=0 clears it), "0" off. AI_FLOAT_RING (12-01):
// the living ring around the round Ask button and the question that slides out of it (public/ask-ring.js), the same
// three values; "0" = the plain button. AI_PAGE_ASK and AI_HOME_ASK (12-04): the page's own questions, the same three.
import type { T } from '../i18n'
import { dictFor } from '../i18n'

// ---------------------------------------------------------------- switches

export type Gate = 'on' | 'preview' | 'off'
/** A switch's value: "preview" = the preview cookie only, "0" (also "off", "false") = off, anything else = on. */
export function gate(v: string | undefined | null): Gate {
  const s = String(v ?? '').trim().toLowerCase()
  if (s === 'preview') return 'preview'
  return s === '0' || s === 'off' || s === 'false' ? 'off' : 'on'
}
type SwitchEnv = { AI_COMPANION?: string; AI_FLOAT?: string; AI_FLOAT_RING?: string; AI_PAGE_ASK?: string; AI_HOME_ASK?: string }
export const companionGate = (env: SwitchEnv) => gate(env.AI_COMPANION)
export const floatGate = (env: SwitchEnv) => gate(env.AI_FLOAT)
export const ringGate = (env: SwitchEnv) => gate(env.AI_FLOAT_RING)
/** The page's own questions in a name, channel or channel-category page's head (12-04). */
export const pageAskGate = (env: SwitchEnv) => gate(env.AI_PAGE_ASK)
/** ... and under the home page's line about the site. */
export const homeAskGate = (env: SwitchEnv) => gate(env.AI_HOME_ASK)
/** The edge cache's key part for the switches (index.tsx): '' while all are on, so the keys stay as they are; else one
 *  letter each (o / p / x), so a copy made under one setting is never served under another. The ring's letter comes
 *  third and only while it is not on (the two-letter tags of the first two switches are unchanged); the page's own
 *  questions (page, home) add ".<letter><letter>" only while one of them is not on. */
export function gateTag(env: SwitchEnv): string {
  const c = companionGate(env)
  const f = floatGate(env)
  const r = ringGate(env)
  const p = pageAskGate(env)
  const h = homeAskGate(env)
  const l = (g: Gate) => (g === 'on' ? 'o' : g === 'preview' ? 'p' : 'x')
  const ring = r === 'on' ? '' : l(r)
  const rows = p === 'on' && h === 'on' ? '' : `.${l(p)}${l(h)}`
  if (c === 'on' && f === 'on' && !ring && !rows) return ''
  return `${l(c)}${l(f)}${ring}${rows}`
}
/** The cookie the preview sets (public/app.js). The server never reads it: pages are the same for everyone. */
export const PREVIEW_COOKIE = 'ai_preview'

// ---------------------------------------------------------------- the video's questions (companion)

export type Route = 'video' | 'expert'
export type Ready = { id: string; q: string; route: Route }
/** What the watch page already has about the video (db.VideoFull + db.videoEntities). */
export type VideoFacts = {
  video_id: string
  content_type: string | null
  sub_langs: string | null
  entities: { type: string; name: string; role?: string | null }[]
}

/** Questions shown at most (the strip is one row on phones). */
export const MAX_READY = 4
/** The first questions of the priority order always stay; the rest is chosen among the others per video. */
const KEEP_FIRST = 2

/** What kind of video a format is (ct.* in i18n). */
export type Family = 'show' | 'talk' | 'howto' | 'film' | 'review' | 'other'
const FAMILY: Partial<Record<string, Family>> = {
  runway: 'show', backstage: 'show', lookbook: 'show', campaign: 'show', fashion_film: 'show', event: 'show', red_carpet: 'show', street_style: 'show', compilation: 'show',
  interview: 'talk', podcast: 'talk', lecture: 'talk', news: 'talk', vlog: 'talk',
  tutorial: 'howto', grwm: 'howto', haul: 'howto', tryon: 'howto', 'try-on': 'howto',
  documentary: 'film', history: 'film',
  review: 'review',
}
export const familyOf = (fmt: string | null | undefined): Family => FAMILY[fmt ?? ''] ?? 'other'

/** People who ask the questions rather than answer them. */
const ASKER_ROLES = new Set(['host', 'journalist', 'editor'])

/** One ready question: its id (stable: the answer's cache key and the counters do not depend on the wording), the i18n
 *  key, the route, and the names it needs. `en` = English only (a common noun in it). */
type Tpl = { id: string; key: string; route: Route; slot?: 'house' | 'designer' | 'person' | 'season' | 'event' | 'era' | 'technique' | 'main'; season?: boolean; en?: boolean }

const T_ = {
  collection: { id: 'collection', key: 'cq.collection', route: 'expert', slot: 'house', season: true },
  prev: { id: 'prev', key: 'cq.prev', route: 'expert', slot: 'house', season: true },
  house_now: { id: 'house_now', key: 'ask.house_now', route: 'expert', slot: 'house' },
  house_known: { id: 'house_known', key: 'ask.house_known', route: 'expert', slot: 'house' },
  designer_sig: { id: 'designer_sig', key: 'ask.designer_signature', route: 'expert', slot: 'designer' },
  designer_start: { id: 'designer_start', key: 'ask.designer_start', route: 'expert', slot: 'designer' },
  person_who: { id: 'person_who', key: 'fq.person_who', route: 'expert', slot: 'person' },
  trends: { id: 'trends', key: 'fq.season_trends', route: 'expert', slot: 'season' },
  event: { id: 'event', key: 'fq.event_about', route: 'expert', slot: 'event' },
  era: { id: 'era', key: 'fq.era_defined', route: 'expert', slot: 'era' },
  learn: { id: 'learn', key: 'cq.learn', route: 'expert', slot: 'technique', en: true },
  more: { id: 'more', key: 'cq.more', route: 'expert', slot: 'main' },
  v_points: { id: 'v_points', key: 'cq.v_points', route: 'video' },
  v_person: { id: 'v_person', key: 'cq.v_person', route: 'video', slot: 'person' },
  v_steps: { id: 'v_steps', key: 'cq.v_steps', route: 'video' },
  v_tools: { id: 'v_tools', key: 'cq.v_tools', route: 'video' },
  v_verdict: { id: 'v_verdict', key: 'cq.v_verdict', route: 'video' },
  v_story: { id: 'v_story', key: 'cq.v_story', route: 'video' },
} satisfies Record<string, Tpl>

/** The order each kind of video offers its questions in (a question whose names the video lacks is skipped). */
const ORDER: Record<Family, Tpl[]> = {
  show: [T_.collection, T_.house_now, T_.designer_sig, T_.prev, T_.trends, T_.event, T_.person_who, T_.house_known, T_.more],
  talk: [T_.v_person, T_.v_points, T_.person_who, T_.designer_sig, T_.house_known, T_.event, T_.more],
  howto: [T_.v_steps, T_.v_tools, T_.learn, T_.house_known, T_.more],
  film: [T_.v_story, T_.v_points, T_.era, T_.designer_sig, T_.house_known, T_.person_who, T_.more],
  review: [T_.v_verdict, T_.v_points, T_.house_known, T_.more],
  other: [T_.v_points, T_.house_known, T_.designer_sig, T_.person_who, T_.trends, T_.event, T_.era, T_.more],
}

/** A stable small number from a video id (the choice among the questions after the first ones). */
function idHash(id: string): number {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return h >>> 0
}

/** The names a video's questions can use: one house (a video tagged with three or more houses is a round-up, so no house
 *  question speaks for it), its designer, the person it is about (not the host), its season, event, era, technique. */
export function videoNames(entities: VideoFacts['entities']) {
  const of = (type: string) => entities.filter((e) => e.type === type && e.name)
  const houses = of('house')
  const person = of('person').find((e) => !ASKER_ROLES.has(e.role ?? ''))
  return {
    house: houses.length && houses.length <= 2 ? houses[0].name : null,
    roundup: houses.length >= 3,
    designer: of('designer')[0]?.name ?? null,
    person: person?.name ?? null,
    season: of('season')[0]?.name ?? null,
    event: of('event')[0]?.name ?? null,
    era: of('era')[0]?.name ?? null,
    technique: of('technique')[0]?.name ?? null,
  }
}

/**
 * The ready questions of one video in the reader's language, deterministic per video: the first KEEP_FIRST of its kind's
 * order that it can serve, then the rest of those it can serve rotated by its id, up to MAX_READY. A "video" question
 * needs the transcript (subtitles); an "expert" question needs its names. No usable labels: none (the strip shows the
 * field only).
 */
export function videoQuestions(v: VideoFacts, t: T, lang: string): Ready[] {
  const n = videoNames(v.entities ?? [])
  const transcript = !!(v.sub_langs ?? '').split(',').filter(Boolean).length
  const fam = familyOf(v.content_type)
  const main = n.house ?? n.designer ?? n.person ?? n.event ?? n.season ?? null
  const slotName = (tpl: Tpl): string | null | undefined => {
    if (!tpl.slot) return undefined
    if (tpl.slot === 'main') return main
    if (tpl.slot === 'person') return tpl.route === 'video' ? (n.person ?? n.designer) : n.person
    return n[tpl.slot]
  }
  const out: Ready[] = []
  for (const tpl of ORDER[fam] as Tpl[]) {
    if (tpl.route === 'video' && !transcript) continue
    // the general "main points" needs a video that talks: a format we know, or names to go by
    if (tpl.id === 'v_points' && fam === 'other' && !v.content_type) continue
    if (tpl.en && lang !== 'en') continue
    // a round-up of many houses: its season's trends, not one house's collection
    if (tpl.id === 'trends' && fam === 'show' && !n.roundup && n.house) continue
    const name = slotName(tpl)
    if (tpl.slot && !name) continue
    if (tpl.season && !n.season) continue
    const vars: Record<string, string> = {}
    if (tpl.slot === 'house') vars.house = name as string
    if (tpl.season) vars.season = n.season as string
    if (tpl.slot && tpl.slot !== 'house') vars.name = name as string
    if (tpl.id === 'v_person') vars.person = name as string
    if (tpl.key.startsWith('ask.')) vars.name = name as string
    const q = t(tpl.key, vars).trim()
    if (!q || q === tpl.key || out.some((x) => x.q === q)) continue
    out.push({ id: tpl.id, q, route: tpl.route })
  }
  // an "expert" question alone with nothing but the generic "more" is not worth a strip: none (field only)
  if (out.length === 1 && out[0].id === 'more') return []
  if (out.length <= MAX_READY) return out
  const head = out.slice(0, KEEP_FIRST)
  const rest = out.slice(KEEP_FIRST)
  const start = idHash(v.video_id) % rest.length
  const rot = [...rest.slice(start), ...rest.slice(0, start)].slice(0, MAX_READY - KEEP_FIRST)
  // the chosen ones keep the kind's order (the strongest first)
  return [...head, ...rest.filter((x) => rot.includes(x))]
}

// ---------------------------------------------------------------- the page's questions (float)

export type PageKind = 'home' | 'entity' | 'channel' | 'tier' | 'search' | 'watch' | 'page'
export type PageAsk = { id: string; q: string }
/** What the sheet gets (a data block in the page, views/layout.tsx): the kind (for the counters), the subject (its
 *  heading) and the questions. */
export type FloatCtx = { kind: PageKind; subject?: string; qs: PageAsk[] }

/** i18n keys (each with {name}) of a name page's questions, by its type. */
const NAME_ASKS: Record<string, string[]> = {
  house: ['ask.house_known', 'ask.house_now', 'ask.house_seasons'],
  designer: ['ask.designer_start', 'ask.designer_signature', 'fq.designer_houses'],
  person: ['fq.person_who', 'fq.person_style', 'ask.new'],
  season: ['fq.season_trends', 'fq.season_shows', 'fq.season_best'],
  event: ['fq.event_about', 'fq.event_looks', 'ask.new'],
  era: ['fq.era_defined', 'fq.era_designers', 'fq.name_videos'],
  technique: ['ask.what', 'ask.teach', 'fq.name_videos'],
  style: ['ask.what', 'fq.name_origin', 'fq.name_videos'],
  material: ['ask.what', 'fq.name_origin', 'fq.name_videos'],
  item: ['ask.what', 'fq.name_origin', 'fq.name_videos'],
  garment: ['ask.what', 'fq.name_origin', 'fq.name_videos'],
  region: ['ask.what', 'fq.name_origin', 'fq.name_videos'],
  other: ['ask.what', 'ask.start', 'ask.new'],
}
const keyId = (k: string) => k.replace(/^[a-z]+\./, '')
const fill = (t: T, keys: string[], vars: Record<string, string>): PageAsk[] => {
  const out: PageAsk[] = []
  for (const k of keys) {
    const q = t(k, vars).trim()
    if (q && q !== k && !out.some((x) => x.q === q)) out.push({ id: keyId(k), q })
  }
  return out
}

/** A name page (/e/…), also the search page when its query is a name: three questions by the name's type. */
export const nameAsks = (t: T, name: string, type: string | null | undefined): PageAsk[] => fill(t, NAME_ASKS[type ?? ''] ?? NAME_ASKS.other, { name })
/** A channel page (/c/…). */
export const channelAsks = (t: T, name: string): PageAsk[] => fill(t, ['fq.ch_about', 'fq.ch_start', 'fq.ch_new'], { name })
/** A channel category page (/t/…): `name` = the category's short name in the reader's language. */
export const tierAsks = (t: T, name: string): PageAsk[] => fill(t, ['fq.tier_about', 'fq.tier_start', 'fq.tier_new'], { name })

/** The season the shows are about now, as the labels write it: the spring-summer shows of next year from September
 *  (they are held then) to January, the autumn-winter ones of this year from February (New York to Paris) to August. */
export function seasonNow(now = new Date()): string {
  const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit' }).format(now).split('-').map(Number)
  const yy = (n: number) => String(n % 100).padStart(2, '0')
  if (m >= 9) return `SS${yy(y + 1)}`
  if (m === 1) return `SS${yy(y)}`
  return `FW${yy(y)}`
}
const dayIndex = (now: Date) => Math.floor((now.getTime() - 5 * 3_600_000) / 86_400_000)

/** The home page: the season of the moment, what fashion is talking about this week, and what is new at one of the houses
 *  the home page shows (a different one each ET day, among the first eight). Pages without a subject of their own get the
 *  first two and where to start with fashion history. */
export function homeAsks(t: T, houses: string[], now = new Date()): PageAsk[] {
  const season = seasonNow(now)
  const pool = houses.filter(Boolean).slice(0, 8)
  const house = pool.length ? pool[dayIndex(now) % pool.length] : null
  return [
    ...fill(t, ['fq.season_now', 'fq.hot_week'], { season }),
    ...(house ? fill(t, ['ask.new'], { name: house }) : fill(t, ['fq.start_history'], {})),
  ]
}
export const pageAsks = (t: T, now = new Date()): PageAsk[] => [...fill(t, ['fq.season_now', 'fq.hot_week'], { season: seasonNow(now) }), ...fill(t, ['fq.start_history'], {})]

/** The kinds of page whose question may slide out of the ring on arrival (public/ask-ring.js): pages with a subject, and
 *  the home page (once a session, the client's rule). Any other page ('page') has no subject: no label. */
const PEEK_KINDS = new Set<PageKind>(['home', 'entity', 'channel', 'tier', 'search', 'watch'])
/** On a name page (or a search for a name) the label takes the most timely of its questions when the page has it: who
 *  designs a house now ("Who designs Chanel now?"), a designer's signature; every other page its first question. */
const PEEK_FIRST = ['house_now', 'designer_signature']
/** Which of the page's questions the label shows (an index into qs), or -1 for none. */
export function peekIndex(kind: PageKind, qs: PageAsk[]): number {
  if (!PEEK_KINDS.has(kind) || !qs.length) return -1
  if (kind === 'entity' || kind === 'search') {
    for (const id of PEEK_FIRST) {
      const i = qs.findIndex((x) => x.id === id)
      if (i >= 0) return i
    }
  }
  return 0
}

// ---------------------------------------------------------------- cache keys and the ready forms

/** A ready video question's answer in KV: per video, language and question (the question's own text, checked against the
 *  video's questions before anything is stored). 30 days: an answer about a video does not age. */
export const ASK_VIDEO_TTL = 30 * 86_400
export async function askVideoKey(videoId: string, lang: string, question: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normForm(question)))
  const hex = [...new Uint8Array(d)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('')
  return `av:v1:${videoId}:${lang}:${hex}`
}
/** An agent answer to a question of a ready form: 24 hours (any other single question: 3 hours, router.ts). */
export const FIXED_AGENT_TTL = 24 * 3600

const normForm = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim()
/** The i18n keys of every ready question an agent answers (the page questions and the video's expert questions). */
const FIXED_KEYS = [
  ...new Set([
    ...Object.values(NAME_ASKS).flat(),
    'fq.ch_about', 'fq.ch_start', 'fq.ch_new', 'fq.tier_about', 'fq.tier_start', 'fq.tier_new',
    'fq.season_now', 'fq.hot_week', 'fq.start_history',
    ...Object.values(T_).filter((x: Tpl) => x.route === 'expert').map((x) => x.key),
  ]),
]
const formCache = new Map<string, RegExp[]>()
/** The templates of one language as patterns ({name} etc. = 1-80 characters), made once per isolate (plain values). */
function forms(lang: string): RegExp[] {
  let list = formCache.get(lang)
  if (list) return list
  const d = dictFor(lang as never)
  list = FIXED_KEYS.map((k) => d[k])
    .filter((s): s is string => typeof s === 'string' && s.includes('{'))
    .map((s) => new RegExp(`^${normForm(s).split(/\{[a-z]+\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.{1,80})')}$`, 'u'))
  formCache.set(lang, list)
  return list
}
/** Has this question the form of one of the ready questions of the language? (A question typed by hand that happens to
 *  read the same is the same question.) Fixed-text questions count too. */
export function fixedForm(question: string, lang: string): boolean {
  const q = normForm(question)
  if (!q || q.length > 200) return false
  const d = dictFor(lang as never)
  if (FIXED_KEYS.some((k) => d[k] && !d[k].includes('{') && normForm(d[k]) === q)) return true
  return forms(lang).some((re) => re.test(q))
}

// ---------------------------------------------------------------- counters (lib/behavior.ts)

/** The anonymous daily totals per entrance (bh_click_day, src "ai", k = one of these; target ''). Companion: shown (the
 *  strip came into view once), a ready question tapped, a question of one's own sent. Float: opened, a ready question
 *  tapped, a question of one's own sent, per kind of page; the ring's label (12-01): shown (fs), tapped (fl). The page's
 *  own questions (12-04; also the search page's Ask chips, counted since): shown (ps: the row came into view once a page
 *  view), a question tapped (pq), per kind of page. */
export const ENTRY_KEYS: readonly string[] = [
  'cs', 'cq', 'co',
  ...(['home', 'entity', 'channel', 'tier', 'search', 'watch', 'page'] as const).flatMap((k) => [`fo:${k}`, `fq:${k}`, `ft:${k}`, `fs:${k}`, `fl:${k}`, `ps:${k}`, `pq:${k}`]),
]
