// What search engines and link previews read about a page: its canonical address, its share image, and its structured
// data (schema.org JSON-LD). Pure functions; layout.tsx puts them in the head, index.tsx fills them per page.
import { jsonForScript, thumb } from './format'

// ---------------------------------------------------------------- canonical address

/** Query parameters that change what a page shows, per path, in the order the canonical address lists them; each
 *  with the test a value must pass to be kept (a default value, or one the page ignores, is dropped). Everything else
 *  (?lang=, which the cookie and Accept-Language decide too, ?c= on a Short, tracking parameters) is left out. */
type Keep = [name: string, ok: (v: string) => boolean]
const nonEmpty = (v: string) => v.trim().length > 0
const page = (v: string) => /^\d{1,4}$/.test(v) && Number(v) > 1
const CANON_PARAMS: [RegExp, Keep[]][] = [
  [
    /^\/search$/,
    [
      ['q', nonEmpty],
      ['tier', (v) => /^[A-Za-z]$/.test(v)],
      ['channel', nonEmpty],
      ['sort', (v) => v === 'new'],
      ['date', (v) => ['week', 'month', 'year'].includes(v)],
      ['len', (v) => ['under4', '4-20', 'over20'].includes(v)],
      ['page', page],
    ],
  ],
  [/^\/t\/[A-Z]$/, [['view', (v) => v === 'channels'], ['page', page]]],
  [/^\/s\/[a-z_]+$/, [['page', page]]],
  [/^\/c\/[^/]+$/, [['tab', (v) => v === 'shorts'], ['page', page]]],
  [
    /^\/e\/[^/]+$/,
    [
      ['type', (v) => /^[a-z_]{2,20}$/.test(v)],
      ['fmt', (v) => /^[a-z_-]{2,20}$/.test(v)],
      ['sort', (v) => v === 'new'],
      ['page', page],
    ],
  ],
  [/^\/guides\/play$/, [['q', nonEmpty], ['ids', nonEmpty], ['t', nonEmpty]]],
  // the name index pages (lib/name-index.ts): the route passes its chip and its page as it reads them (a page past a
  // kind's last names the last), so the canonical never names a page or a chip the page does not show
  [/^\/names\/(?:houses|designers|seasons)$/, [['kind', (v) => /^[a-z]{2,20}$/.test(v)], ['page', page]]],
]

/** origin + path + only the parameters that change the content (a single value each, in a fixed order). */
export function canonicalUrl(origin: string, here: string): string {
  const u = new URL(here || '/', 'https://x')
  const keep = CANON_PARAMS.find(([re]) => re.test(u.pathname))?.[1] ?? []
  const out = new URLSearchParams()
  for (const [name, ok] of keep) {
    let v = u.searchParams.get(name)
    if (v == null || !ok(v)) continue
    if (name === 'tier') v = v.toUpperCase()
    if (name === 'q' || name === 'channel') v = v.trim()
    out.set(name, v)
  }
  const qs = out.toString()
  return origin + u.pathname + (qs ? `?${qs}` : '')
}

/** A video's one address: a Short's is its Shorts page (/v/<id> of a Short plays the same video in a 9:16 player, and
 *  every link to a Short goes to /shorts/<id>), any other video's /v/<id>. */
export const videoCanonical = (origin: string, id: string, isShort: number | boolean | null | undefined) =>
  `${origin}${isShort ? '/shorts/' : '/v/'}${id}`

/** A channel page's one address: /c/@handle (what every link uses) when the channel has a handle, also when the page was
 *  opened by its channel id (/c/UC…, the same page); with the page's own parameters (canonicalUrl). */
export function channelCanonical(origin: string, here: string, handle: string | null | undefined): string {
  const c = new URL(canonicalUrl(origin, here))
  if (handle) c.pathname = `/c/@${encodeURIComponent(handle.replace(/^@/, ''))}`
  return origin + c.pathname + c.search
}

// ---------------------------------------------------------------- share image

export type ShareImage = { url: string; width: number; height: number; alt?: string }

/** YouTube's thumbnail files by name, and their sizes. */
const YT_SIZES: Record<string, [number, number]> = { maxresdefault: [1280, 720], sddefault: [640, 480], hqdefault: [480, 360], mqdefault: [320, 180] }
const YT_THUMB = /^https:\/\/i\.ytimg\.com\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\/([a-z]+)\.(?:jpg|webp)(?:\?[A-Za-z0-9=&_.-]*)?$/

/** A video's link-preview image: the stored thumbnail (the API's best size, e.g. maxresdefault) when it is one of
 *  YouTube's own files for this video, whose size is known; otherwise hqdefault, which every video has. */
export function videoShareImage(id: string, stored: string | null | undefined, alt?: string): ShareImage {
  const m = stored ? YT_THUMB.exec(stored) : null
  const size = m && m[1] === id ? YT_SIZES[m[2]] : undefined
  if (stored && size) return { url: stored, width: size[0], height: size[1], alt }
  return { url: thumb(id), width: 480, height: 360, alt }
}

/** A channel page's link-preview image: the channel's own picture from YouTube's image host, at 800 px (the stored copy's
 *  size; the `-c` in its options keeps it square); none for any other address (the page keeps the share card). */
export function channelShareImage(stored: string | null | undefined, alt?: string): ShareImage | undefined {
  const m = stored ? /^(https:\/\/yt3\.(?:ggpht|googleusercontent)\.com\/[^=\s"<>]+=s)\d+((?:-[a-z0-9]+)*)$/.exec(stored) : null
  return m ? { url: `${m[1]}800${m[2]}`, width: 800, height: 800, alt } : undefined
}

/** The watch page's poster before playback (pages.tsx WatchPage, public/watch.js): the link-preview image first (the
 *  API's best size, maxresdefault for most videos), then the smaller files of the same video to fall back to when a
 *  bigger one is missing (YouTube answers a missing size with a 120×90 grey placeholder and HTTP 404), down to
 *  hqdefault, which every video has. */
export function videoPosterImages(id: string, stored: string | null | undefined): ShareImage[] {
  const best = videoShareImage(id, stored)
  // YouTube's WebP copy of the same picture first (about 40 % smaller: the poster is the page's LCP image), then the
  // JPEG it was made from (the link-preview image), when the best file is one of YouTube's own
  const m = YT_THUMB.exec(best.url)
  const webp = m && !best.url.includes('/vi_webp/') ? { url: `https://i.ytimg.com/vi_webp/${encodeURIComponent(id)}/${m[2]}.webp`, width: best.width, height: best.height } : null
  const out = webp ? [webp, best] : [best]
  for (const name of ['sddefault', 'hqdefault']) {
    const [w, h] = YT_SIZES[name]
    if (w < best.width) out.push({ url: `https://i.ytimg.com/vi/${encodeURIComponent(id)}/${name}.jpg`, width: w, height: h })
  }
  return out
}

// ---------------------------------------------------------------- structured data (schema.org JSON-LD)

/** ISO 8601 duration ("PT1H9M28S") from seconds; undefined when unknown. */
export function isoDuration(sec: number | null | undefined): string | undefined {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return undefined
  const s = Math.round(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return `PT${h ? `${h}H` : ''}${m ? `${m}M` : ''}${r || (!h && !m) ? `${r}S` : ''}`
}

/** The JSON-LD block's text: one graph, escaped for the HTML it sits in (no "</script", "<!--" or U+2028 survives:
 *  jsonForScript writes every "<" as a JSON unicode escape). A data block is not run as script, so the CSP needs nothing
 *  for it. */
export function jsonLdText(nodes: object[]): string {
  return jsonForScript({ '@context': 'https://schema.org', '@graph': nodes })
}

export type VideoLdInput = {
  url: string // the page's canonical address
  id: string
  title: string | null
  description?: string
  published: string | null
  durationSec: number | null
  thumbnails: string[]
  channel: { name: string | null; url: string }
}

export function videoLd(v: VideoLdInput): object {
  const name = v.title ?? v.id
  return {
    '@type': 'VideoObject',
    '@id': `${v.url}#video`,
    url: v.url,
    name,
    description: v.description || name,
    thumbnailUrl: [...new Set(v.thumbnails)],
    ...(v.published ? { uploadDate: v.published } : {}),
    ...(isoDuration(v.durationSec) ? { duration: isoDuration(v.durationSec) } : {}),
    embedUrl: `https://www.youtube.com/embed/${v.id}`,
    ...(v.channel.name ? { author: { '@type': 'Organization', name: v.channel.name, url: v.channel.url } } : {}),
  }
}

export function breadcrumbLd(items: { name: string; url: string }[]): object {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((it, i) => ({ '@type': 'ListItem', position: i + 1, name: it.name, item: it.url })),
  }
}

/** A Short's page (/shorts/<id>): the VideoObject and breadcrumbs a watch page carries, from the Short's card (no
 *  description is stored on a card: the title stands in, as videoLd does). */
export function shortLd(
  origin: string,
  s: { video_id: string; title: string | null; published_at: string | null; duration_sec: number | null; thumbnail?: string | null; channel_name: string | null; channel_handle: string | null; channel_id: string },
): object[] {
  const url = videoCanonical(origin, s.video_id, true)
  const share = videoShareImage(s.video_id, s.thumbnail, s.title ?? undefined)
  const handle = s.channel_handle?.replace(/^@/, '')
  const channelUrl = origin + (handle ? `/c/@${encodeURIComponent(handle)}` : `/c/${encodeURIComponent(s.channel_id)}`)
  return [
    videoLd({ url, id: s.video_id, title: s.title, published: s.published_at, durationSec: s.duration_sec, thumbnails: [share.url, thumb(s.video_id)], channel: { name: s.channel_name, url: channelUrl } }),
    breadcrumbLd([{ name: 'FashionTube', url: `${origin}/` }, ...(s.channel_name ? [{ name: s.channel_name, url: channelUrl }] : []), { name: s.title ?? s.video_id, url }]),
  ]
}

/** A channel page (/c/@handle): the collection of the channel's videos here, part of the site, with the channel's
 *  picture and its YouTube address, and breadcrumbs. From the channel row the page reads anyway. */
export function channelLd(origin: string, url: string, ch: { name: string; description?: string; image?: string; youtube: string }): object[] {
  return [
    {
      '@type': 'CollectionPage',
      '@id': `${url}#page`,
      url,
      name: ch.name,
      ...(ch.description ? { description: ch.description } : {}),
      ...(ch.image ? { image: ch.image } : {}),
      relatedLink: ch.youtube,
      isPartOf: { '@id': `${origin}/#website` },
    },
    breadcrumbLd([{ name: 'FashionTube', url: `${origin}/` }, { name: ch.name, url }]),
  ]
}

/** A name's page (/e/<slug>): the collection of videos about it, and what it is about: a house as a Brand, a designer or
 *  a person as a Person, anything else (seasons, events, styles …) as a plain Thing; and breadcrumbs. */
export function entityLd(origin: string, url: string, e: { name: string; type: string; description?: string }): object[] {
  const about = e.type === 'house' ? 'Brand' : e.type === 'designer' || e.type === 'person' ? 'Person' : 'Thing'
  return [
    {
      '@type': 'CollectionPage',
      '@id': `${url}#page`,
      url,
      name: e.name,
      ...(e.description ? { description: e.description } : {}),
      about: { '@type': about, name: e.name },
      isPartOf: { '@id': `${origin}/#website` },
    },
    breadcrumbLd([{ name: 'FashionTube', url: `${origin}/` }, { name: e.name, url }]),
  ]
}

/** A name index page (/names/houses …): the collection of names on this page as an ItemList (each name's page, with its
 *  position in the whole list, so page 2 goes on from page 1), part of the site, and breadcrumbs (home, the index, and
 *  the chip when it is not the index's first). */
export function nameIndexLd(
  origin: string,
  url: string,
  p: { name: string; description?: string; total: number; first: number; items: { name: string; url: string }[]; trail: { name: string; url: string }[] },
): object[] {
  return [
    {
      '@type': 'CollectionPage',
      '@id': `${url}#page`,
      url,
      name: p.name,
      ...(p.description ? { description: p.description } : {}),
      isPartOf: { '@id': `${origin}/#website` },
      mainEntity: {
        '@type': 'ItemList',
        numberOfItems: p.total,
        itemListElement: p.items.map((it, i) => ({ '@type': 'ListItem', position: p.first + i, name: it.name, url: it.url })),
      },
    },
    breadcrumbLd([{ name: 'FashionTube', url: `${origin}/` }, ...p.trail]),
  ]
}

/** The home page: the site with its search (a search box in results), and the organisation behind it. */
export function homeLd(origin: string, description: string, email?: string): object[] {
  return [
    {
      '@type': 'WebSite',
      '@id': `${origin}/#website`,
      url: `${origin}/`,
      name: 'FashionTube',
      description,
      publisher: { '@id': `${origin}/#organization` },
      potentialAction: {
        '@type': 'SearchAction',
        target: { '@type': 'EntryPoint', urlTemplate: `${origin}/search?q={search_term_string}` },
        'query-input': 'required name=search_term_string',
      },
    },
    {
      '@type': 'Organization',
      '@id': `${origin}/#organization`,
      name: 'FashionTube',
      url: `${origin}/`,
      logo: `${origin}/brand/icon-512.png`,
      ...(email ? { email } : {}),
    },
  ]
}
