// What a video "means" for vector search: the text we embed and the metadata we filter on.
// No imports and only erasable TypeScript, so node runs the tests directly (src/ai/agent.test.mjs).

/** English short names of the 26 tiers (same as i18n tier.short.*; docs/STANDARD.md has the full definitions). */
export const TIER_NAMES: Record<string, string> = {
  A: 'Criticism',
  B: 'Fashion history',
  C: 'Craft & pattern',
  D: 'Magazines',
  E: 'Indie magazines',
  F: 'Menswear media',
  G: 'Street & sneakers',
  H: 'Japan & local',
  I: 'Beauty brands',
  J: 'Industry',
  K: 'Luxury houses',
  L: 'Street & sport brands',
  M: 'High street',
  N: 'Watches & accessories',
  O: 'Lingerie & swim',
  P: 'Runway',
  Q: 'Museums & archives',
  R: 'Schools',
  S: 'Documentaries',
  T: 'Styling',
  U: 'Vintage',
  V: 'Workwear & denim',
  W: 'Tailoring',
  X: 'Celebrities & creators',
  Y: 'Beauty creators',
  Z: 'Sustainability',
}

export const DESC_CHARS = 300
export const MAX_EMBED_CHARS = 2000

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * Drops unpaired UTF-16 surrogates. slice() counts code units, so a cut through an emoji leaves half of it, and the
 * embedding model answers "3043: Internal server error" to a text that contains one (11-13: one such description
 * failed its whole batch of 32 on every run and held up the queue).
 */
export const wellFormed = (s: string) => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')

/**
 * Description boilerplate out, meaning in: URLs, e-mails, @handles and timestamp tables go; "#runway"
 * becomes "runway"; lines that are only calls to action / social links / credits-with-links are dropped.
 * Then the first `max` characters, cut at a word boundary when one is near.
 */
export function cleanDescription(desc: string | null | undefined, max = DESC_CHARS): string {
  if (!desc) return ''
  const lines = desc
    .normalize('NFKC')
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
        .replace(/\S+@\S+\.\w+/g, ' ')
        .replace(/(^|\s)@[\w.-]+/g, ' ')
        .replace(/#(\p{L}[\p{L}\p{N}_]*)/gu, '$1')
        .replace(/^\s*\(?\d{1,2}:\d{2}(?::\d{2})?\)?\s*[-–—:]?\s*/, ''),
    )
    .map(squash)
    .filter((l) => l.length > 1)
    // calls to action and link labels left over once the links are gone ("Follow us on Instagram:", "Shop now")
    .filter((l) => !/^(subscribe|follow|like|share|shop|buy|download|listen|watch more|stream|instagram|facebook|tiktok|twitter|x|threads|pinterest|website|site|newsletter|credits?|music|订阅|关注|购买)\b.{0,50}$/iu.test(l))
    .filter((l) => !(l.length < 40 && /[:：]$/.test(l)))
  let out = squash(lines.join(' '))
  if (out.length > max) {
    const cut = wellFormed(out.slice(0, max))
    const sp = cut.lastIndexOf(' ')
    out = sp > max * 0.7 ? cut.slice(0, sp) : cut
  }
  return out
}

export type EmbedSource = {
  title: string | null
  channel_name: string | null
  tier: string | null
  summary_en?: string | null
  summary_zh?: string | null
  /** names line from the label (v2 has no summaries): "Louis Vuitton; Nicolas Ghesquière; FW24 …" */
  facts?: string | null
  description?: string | null
}

/** title + channel name + tier name + summary (v1) or tagged names (v2) + first 300 chars of the description, one per line. */
export function buildEmbedText(v: EmbedSource): string {
  const parts: string[] = []
  const title = squash(v.title ?? '')
  if (title) parts.push(title)
  const ch = squash(v.channel_name ?? '')
  if (ch) parts.push(`Channel: ${ch}`)
  if (v.tier && TIER_NAMES[v.tier]) parts.push(`Tier: ${TIER_NAMES[v.tier]}`)
  const summary = squash(v.summary_en || v.summary_zh || '')
  if (summary) parts.push(summary)
  else if (v.facts) parts.push(`Tags: ${squash(v.facts)}`)
  const desc = cleanDescription(v.description)
  if (desc && !title.includes(desc)) parts.push(desc)
  return wellFormed(parts.join('\n').slice(0, MAX_EMBED_CHARS))
}

/** Hashtags that only say "this is a Short" or ask for reach. Nearly every Short carries some, so in the Shorts index
 *  they would only pull all vectors together. */
const SHORTS_NOISE = /#(?:shorts?|ytshorts?|youtubeshorts?|shortsvideo|shortvideo|shortsfeed|shortsviral|viralshorts|viralvideo|viral|trending|fyp|foryou|foryoupage|explore|explorepage|reels?)(?![\p{L}\p{N}_])/giu

/** A Short's title for embedding: the noise tags above dropped, other hashtags read as words ("#runway" -> "runway"). */
export const shortTitle = (title: string | null | undefined) => squash((title ?? '').replace(SHORTS_NOISE, ' ').replace(/#(\p{L}[\p{L}\p{N}_]*)/gu, '$1'))

/** Text embedded for a Short (Shorts index, VEC_SHORTS): buildEmbedText with the title cleaned by shortTitle and the
 *  noise tags out of the description too. Everything else (channel, tier, tagged names, 300 chars of description) is
 *  the same, so a Short and a long video about one show read alike. */
export function buildShortEmbedText(v: EmbedSource): string {
  return buildEmbedText({ ...v, title: shortTitle(v.title), description: v.description ? v.description.replace(SHORTS_NOISE, ' ') : v.description })
}

/** ISO date -> sortable number YYYYMMDD (what Vectorize metadata stores as published_at); 0 if unknown. */
export function pubNum(iso: string | null | undefined): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '')
  return m ? Number(m[1] + m[2] + m[3]) : 0
}

/** YYYYMMDD -> "YYYY-MM-DD" (for SQL comparisons on the ISO column). */
export const numToIso = (n: number) => {
  const s = String(n).padStart(8, '0')
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`
}

/**
 * The agent's "since": "2026-10-27", "7d", "2w", "3m", "1y", "week", "month", "year" (and the Chinese for this week / this month / this year).
 * Returns YYYYMMDD or null when it cannot be read. `now` in ms (tests pass a fixed clock).
 */
export function sinceNum(since: unknown, now = Date.now()): number | null {
  if (typeof since !== 'string' && typeof since !== 'number') return null
  const s = String(since).trim().toLowerCase()
  if (!s) return null
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  if (iso) return Number(iso[1] + iso[2].padStart(2, '0') + iso[3].padStart(2, '0'))
  if (/^\d{4}$/.test(s)) return Number(s + '0101')
  const DAY = 86_400_000
  const words: Record<string, number> = { week: 7, 'this week': 7, 本周: 7, 这周: 7, month: 30, 'this month': 30, 本月: 30, 这个月: 30, year: 365, 'this year': 365, 今年: 365, today: 1, 今天: 1 }
  let days = words[s] ?? null
  const rel = /^(\d{1,4})\s*(d|day|days|w|wk|week|weeks|m|mo|month|months|y|yr|year|years|天|周|个月|月|年)$/.exec(s)
  if (rel) {
    const n = Number(rel[1])
    const u = rel[2]
    days = /^(d|day|days|天)$/.test(u) ? n : /^(w|wk|week|weeks|周)$/.test(u) ? n * 7 : /^(m|mo|month|months|个月|月)$/.test(u) ? n * 30 : n * 365
  }
  if (days == null || days <= 0) return null
  const d = new Date(now - days * DAY)
  return Number(d.toISOString().slice(0, 10).replace(/-/g, ''))
}

/** Vectorize metadata for a video. Indexed properties (see README): channel_id, tier, published_at, lang. */
export function embedMeta(v: { channel_id: string; tier: string | null; published_at: string | null; channel_language?: string | null }) {
  const lang = (v.channel_language ?? '').toLowerCase().split(/[-_]/)[0]
  return {
    channel_id: v.channel_id,
    tier: v.tier ?? '',
    published_at: pubNum(v.published_at),
    lang: /^[a-z]{2,3}$/.test(lang) ? lang : lang === 'multi' ? 'multi' : 'und',
  }
}
