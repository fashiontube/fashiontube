import type { Child } from 'hono/jsx'
import type { Lang, T } from '../i18n'
import type { Channel, Entity, TierStat, VideoCard, VideoEntity } from '../lib/db'
import type { NameCard } from '../lib/home-names'
import { avatarSrc, codeName, compact, duration, MAX_PAGE, relTime, thumb, thumbHi, thumbSet, thumbShort, THUMB_SIZES, type ThumbSizes, TIERS } from '../lib/format'

export type V = { lang: Lang; t: T }

export const channelHref = (handle: string | null | undefined, id: string) =>
  handle ? `/c/@${encodeURIComponent(handle.replace(/^@/, ''))}` : `/c/${encodeURIComponent(id)}`

/** Tiers in fashion-first order (runway and houses first): the chips row uses it. */
export const TIER_ORDER = 'PKYABCDFGSUWTQNIEHJLMORVXZ'.split('')
/** A → Z: the rail, the browse page and the browse tiles (so every tier is easy to find). */
export const TIERS_AZ = TIERS

// ------------------------------------------------------------------ icons (24 grid, 1.8 stroke, SF-like)

const Svg = ({ children, size = 24, cls = '' }: { children: Child; size?: number; cls?: string }) => (
  <svg class={`icon ${cls}`} viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    {children}
  </svg>
)
export const Icon = {
  menu: () => <Svg><path d="M4 7h16M4 12h16M4 17h16" /></Svg>,
  home: () => <Svg><path d="M4 10.6 12 4l8 6.6V19a1.5 1.5 0 0 1-1.5 1.5H15v-5.5H9v5.5H5.5A1.5 1.5 0 0 1 4 19Z" /></Svg>,
  runway: () => (
    <Svg>
      <path d="M12 8.2c0-1 .6-1.3 1.3-1.8A1.9 1.9 0 1 0 10.2 5" />
      <path d="M12 8.2 3.4 14.6a1.2 1.2 0 0 0 .7 2.1h15.8a1.2 1.2 0 0 0 .7-2.1Z" />
    </Svg>
  ),
  foryou: () => (
    <Svg>
      <path d="M11 3.5 12.9 8.6 18 10.5l-5.1 1.9L11 17.5l-1.9-5.1L4 10.5l5.1-1.9Z" />
      <path d="M18 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7Z" />
    </Svg>
  ),
  later: () => (
    <Svg>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </Svg>
  ),
  history: () => (
    <Svg>
      <path d="M4 12a8 8 0 1 0 2.4-5.7" />
      <path d="M4 4.5v4h4" />
      <path d="M12 8v4.3l2.8 1.7" />
    </Svg>
  ),
  search: ({ size = 24 }: { size?: number } = {}) => (
    <Svg size={size}>
      <circle cx="10.8" cy="10.8" r="6.3" />
      <path d="m15.6 15.6 4.6 4.6" />
    </Svg>
  ),
  more: () => (
    <Svg>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M8 12h.01M12 12h.01M16 12h.01" stroke-width="2.4" />
    </Svg>
  ),
  info: () => (
    <Svg>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5M12 8h.01" />
    </Svg>
  ),
  account: () => (
    <Svg>
      <circle cx="12" cy="8.5" r="3.6" />
      <path d="M5 19.5c1.3-3.3 4-5.1 7-5.1s5.7 1.8 7 5.1" />
    </Svg>
  ),
  help: () => (
    <Svg>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.7 9.6a2.4 2.4 0 1 1 3.3 2.2c-.6.3-1 .8-1 1.5v.3M12 16.6h.01" />
    </Svg>
  ),
  grid: () => (
    <Svg>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
    </Svg>
  ),
  globe: ({ size = 24 }: { size?: number } = {}) => (
    <Svg size={size}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.4 2.3 3.4 5.2 3.4 8.5s-1 6.2-3.4 8.5c-2.4-2.3-3.4-5.2-3.4-8.5s1-6.2 3.4-8.5Z" />
    </Svg>
  ),
  chevLeft: () => <Svg size={20} cls="icon--dir"><path d="M14.5 6 8.5 12l6 6" /></Svg>,
  chevRight: () => <Svg size={20} cls="icon--dir"><path d="m9.5 6 6 6-6 6" /></Svg>,
  close: () => <Svg size={20}><path d="M6.5 6.5l11 11M17.5 6.5l-11 11" /></Svg>,
  sliders: () => (
    <Svg size={20}>
      <path d="M4 7h9M18 7h2M4 17h3M11 17h9" />
      <circle cx="15.5" cy="7" r="2.2" />
      <circle cx="8.8" cy="17" r="2.2" />
    </Svg>
  ),
  external: () => (
    <Svg size={18}>
      <path d="M14 5h5v5M19 5l-8 8" />
      <path d="M18 14v4a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 18V7.5A1.5 1.5 0 0 1 6.5 6H10" />
    </Svg>
  ),
  check: () => <Svg size={20}><path d="m5.5 12.5 4 4 9-9.5" /></Svg>,
  /** Language: a Han character and an "A" (the translate glyph) */
  translate: () => (
    <Svg>
      <path d="M7.5 3v2.4M3.5 5.5h8M10.2 8.4c-.9 3.4-3 6-6.6 7.6M4.9 8.4c1.1 3.3 3.3 5.9 6.7 7.5" />
      <path d="m12.8 20.6 4.4-9.6 4.4 9.6M14.4 17.2h5.6" />
    </Svg>
  ),
  /** AI / Ask: one large four-point star and two small ones */
  sparkle: ({ size = 20 }: { size?: number } = {}) => (
    <Svg size={size}>
      <path d="M10 4.5c.5 3.6 2 5.1 5.5 5.6-3.5.5-5 2-5.5 5.6-.5-3.6-2-5.1-5.5-5.6 3.5-.5 5-2 5.5-5.6Z" />
      <path d="M17.5 3.5c.2 1.3.8 1.9 2 2-1.2.2-1.8.8-2 2-.2-1.2-.8-1.8-2-2 1.2-.1 1.8-.7 2-2ZM17 14.5c.2 1.4.9 2.1 2.3 2.3-1.4.2-2.1.9-2.3 2.3-.2-1.4-.9-2.1-2.3-2.3 1.4-.2 2.1-.9 2.3-2.3Z" />
    </Svg>
  ),
  /** Shorts: a vertical frame with a play mark (generic, not YouTube's logo) */
  shorts: ({ size = 24 }: { size?: number } = {}) => (
    <Svg size={size}>
      <rect x="6.5" y="3" width="11" height="18" rx="3" />
      <path d="M10.6 9.4v5.2l4.1-2.6Z" />
    </Svg>
  ),
  chevUp: () => <Svg><path d="m6 14.5 6-6 6 6" /></Svg>,
  chevDown: () => <Svg><path d="m6 9.5 6 6 6-6" /></Svg>,
  play: ({ size = 28 }: { size?: number } = {}) => (
    <Svg size={size}>
      <path d="M8 5.5v13l10.5-6.5Z" fill="currentColor" />
    </Svg>
  ),
  soundOn: ({ size = 20 }: { size?: number } = {}) => (
    <Svg size={size}>
      <path d="M4.5 9.5h3l4.5-4v13l-4.5-4h-3Z" />
      <path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" />
    </Svg>
  ),
  soundOff: ({ size = 20 }: { size?: number } = {}) => (
    <Svg size={size}>
      <path d="M4.5 9.5h3l4.5-4v13l-4.5-4h-3Z" />
      <path d="m16 9.5 5 5M21 9.5l-5 5" />
    </Svg>
  ),
  /** Guides: a route from a start point to an end point (the nav item and the guide call to action) */
  guides: ({ size = 24 }: { size?: number } = {}) => (
    <Svg size={size}>
      <circle cx="6" cy="18" r="2.3" />
      <circle cx="18" cy="6" r="2.3" />
      <path d="M8.3 18H15a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h6.7" />
    </Svg>
  ),
  /** guide shapes: a watch path, a season board, a syllabus (also drawn by public/lab.js) */
  path: ({ size = 18 }: { size?: number } = {}) => (
    <Svg size={size}>
      <circle cx="6" cy="6" r="2.2" />
      <circle cx="18" cy="12" r="2.2" />
      <circle cx="6" cy="18" r="2.2" />
      <path d="M8.2 6.6 15.8 11M15.8 13 8.2 17.4" />
    </Svg>
  ),
  board: ({ size = 18 }: { size?: number } = {}) => (
    <Svg size={size}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M3.5 9.5h17M3.5 14.5h17M9.5 9.5v10M15 9.5v10" />
    </Svg>
  ),
  syllabus: ({ size = 18 }: { size?: number } = {}) => (
    <Svg size={size}>
      <rect x="4" y="5" width="16" height="15" rx="2.5" />
      <path d="M4 9.5h16M8.5 3.5v3M15.5 3.5v3M8 13.5l1.6 1.6L12.5 12" />
    </Svg>
  ),
  /** a list of videos (an explicit watch list) */
  list: ({ size = 18 }: { size?: number } = {}) => (
    <Svg size={size}>
      <path d="M9 6.5h11M9 12h11M9 17.5h11" />
      <path d="M4 5v3l2.4-1.5ZM4 10.5v3l2.4-1.5ZM4 16v3l2.4-1.5Z" />
    </Svg>
  ),
  /** live: a dot with broadcast arcs */
  live: () => (
    <Svg>
      <circle cx="12" cy="12" r="2.2" />
      <path d="M8.2 8.2a5.4 5.4 0 0 0 0 7.6M15.8 8.2a5.4 5.4 0 0 1 0 7.6M5.3 5.3a9.5 9.5 0 0 0 0 13.4M18.7 5.3a9.5 9.5 0 0 1 0 13.4" />
    </Svg>
  ),
}

// ------------------------------------------------------------------ watch later

export const LaterButton = ({ id, t, label = false }: { id: string; t: T; label?: boolean }) => (
  <button
    class={label ? 'later-btn later-btn--label' : 'later-btn'}
    type="button"
    data-later={id}
    aria-pressed="false"
    aria-label={t('video.later_add')}
    title={t('video.later_add')}
    data-label-add={t('video.later_add')}
    data-label-remove={t('video.later_remove')}
  >
    <span class="later-btn__icon later-btn__icon--off">
      <Icon.later />
    </span>
    <span class="later-btn__icon later-btn__icon--on">
      <Icon.check />
    </span>
    {label && <span class="later-btn__text">{t('video.later_add')}</span>}
  </button>
)

// ------------------------------------------------------------------ avatar

export const Avatar = ({ name, src, size = 40 }: { name: string | null; src?: string | null; size?: number }) =>
  src ? (
    <img class="avatar" src={avatarSrc(src, size)} alt="" width={size} height={size} loading="lazy" decoding="async" referrerpolicy="no-referrer" style={`--avatar-size:${size}px`} />
  ) : (
    <span class="avatar avatar--letter" style={`--avatar-size:${size}px`} aria-hidden="true">
      {(name ?? '?').trim().charAt(0).toUpperCase()}
    </span>
  )

// ------------------------------------------------------------------ video card (YouTube anatomy)

/** Bottom-right thumbnail badge: duration, or LIVE / UPCOMING for streams (YouTube's convention). */
const ThumbBadge = ({ v, t }: { v: VideoCard; t: T }) => {
  if (v.live_status === 'live')
    return (
      <span class="card__dur card__dur--live">
        <span class="card__live-dot" aria-hidden="true"></span>
        {t('live.badge')}
      </span>
    )
  if (v.live_status === 'upcoming') return <span class="card__dur card__dur--upcoming">{t('live.badge_upcoming')}</span>
  if (v.is_short)
    return (
      <span class="card__dur card__dur--short">
        <Icon.shorts size={14} />
        {t('shorts.badge')}
      </span>
    )
  const dur = duration(v.duration_sec)
  return dur ? <span class="card__dur">{dur}</span> : null
}

/** "when" line: upcoming = countdown to the scheduled start (public/app.js rewrites it in the viewer's time zone),
 *  stream replays = "Streamed 3 days ago", everything else = relative upload time. */
const WhenLine = ({ v, lang, t }: V & { v: VideoCard }) => {
  if (v.live_status === 'upcoming') {
    const at = v.scheduled_start ?? v.published_at
    return (
      <time class="countdown" data-countdown datetime={at ?? undefined}>
        {at && Date.parse(at) > Date.now() ? t('live.starts', { when: relTime(at, lang) }) : t('live.starting')}
      </time>
    )
  }
  if (v.live_status === 'archive') return <span>{t('live.streamed', { when: relTime(v.published_at, lang) })}</span>
  return <span>{relTime(v.published_at, lang)}</span>
}

/** Format label for cards (v2 fmt in videos.content_type); none for 'other' or when it repeats the tier name
 *  ("Runway · Runway"). */
const fmtLabel = (v: VideoCard, t: T) => {
  if (!v.content_type || v.content_type === 'other') return null
  const s = t(`ct.${v.content_type}`)
  if (s.startsWith('ct.')) return null
  return v.tier && s === t(`tier.short.${v.tier}`) ? null : s
}

/** Where a card opens: Shorts play in the vertical player (/shorts/:id), everything else on the watch page. */
export const videoHref = (v: Pick<VideoCard, 'video_id' | 'is_short'>) => (v.is_short ? `/shorts/${v.video_id}` : `/v/${v.video_id}`)

/** How a card's picture loads. 'first': the page's first picture, usually its largest paint: at once and before the
 *  other pictures (fetchpriority high). 'eager': the rest of the first row: at once, normal priority. Anything else
 *  waits until it is near the screen (lazy). */
export type ThumbLoad = 'first' | 'eager' | undefined
/** Cards of a lead grid that load at once: a desktop row (3 across at 1440 px) or the first two or three on a phone. */
export const EAGER_CARDS = 3
/** The loading attributes of the i-th picture of a grid. `lead`: true = the page's first grid (its first picture
 *  first); 'row' = a first row in view while something else is the page's main picture (related videos beside the
 *  player). */
export type Lead = boolean | 'row' | undefined
export const thumbLoad = (lead: Lead, i: number): ThumbLoad => (!lead || i >= EAGER_CARDS ? undefined : i === 0 && lead === true ? 'first' : 'eager')

/** sizes: the container the card sits in (format.ts THUMB_SIZES; default the plain grid). */
export const VideoCardView = ({ v, lang, t, load, sizes = 'grid' }: V & { v: VideoCard; load?: ThumbLoad; sizes?: ThumbSizes }) => {
  const href = videoHref(v)
  const fmt = fmtLabel(v, t)
  const ch = channelHref(v.channel_handle, v.channel_id)
  return (
    <article class={v.is_short ? 'card card--short' : 'card'} data-nav-item data-video-id={v.video_id} data-channel-id={v.channel_id} data-live={v.live_status && v.live_status !== 'none' ? v.live_status : undefined}>
      <a class="card__thumb" href={href} tabindex={-1} aria-hidden="true">
        <img src={thumbHi(v.video_id)} srcset={thumbSet(v.video_id)} sizes={THUMB_SIZES[sizes]} alt="" loading={load ? 'eager' : 'lazy'} fetchpriority={load === 'first' ? 'high' : undefined} decoding="async" width="1280" height="720" />
        <ThumbBadge v={v} t={t} />
      </a>
      <div class="card__body">
        <a class="card__avatar" href={ch} tabindex={-1} aria-hidden="true">
          <Avatar name={v.channel_name} src={v.channel_thumbnail} size={36} />
        </a>
        <div class="card__text">
          <h3 class="card__title" dir="auto">
            <a class="card__link" href={href}>
              {v.title}
            </a>
          </h3>
          <div class="card__meta">
            <a class="card__channel" href={ch} dir="auto">
              {v.channel_name}
            </a>
            <span class="card__sub">
              {v.tier && <span>{t(`tier.short.${v.tier}`)}</span>}
              {fmt && <span>{fmt}</span>}
              <WhenLine v={v} lang={lang} t={t} />
            </span>
          </div>
        </div>
        <LaterButton id={v.video_id} t={t} />
      </div>
    </article>
  )
}

/** The `sizes` of a grid's pictures (format.ts THUMB_SIZES): the variant decides how wide a card is drawn. */
export const gridSizes = (g: { compact?: boolean; list?: boolean }): ThumbSizes => (g.compact ? 'compact' : g.list ? 'list' : 'grid')

/** shelf: a home section (6 cards; CSS shows 4 on phones). lead: the page's first grid: its first row loads at once,
 *  its first picture first (thumbLoad). */
export const VideoGrid = ({ videos, lang, t, compact: isCompact, list, shelf, lead }: V & { videos: VideoCard[]; compact?: boolean; list?: boolean; shelf?: boolean; lead?: Lead }) => (
  <div class={isCompact ? 'video-grid video-grid--compact' : list ? 'video-grid video-grid--list' : shelf ? 'video-grid video-grid--shelf' : 'video-grid'} data-nav-list>
    {videos.map((v, i) => (
      <VideoCardView v={v} lang={lang} t={t} load={thumbLoad(lead, i)} sizes={gridSizes({ compact: isCompact, list })} />
    ))}
  </div>
)

/** One horizontal row of larger cards (the home Runway shelf). */
export const Shelf = ({ videos, lang, t }: V & { videos: VideoCard[] }) => (
  <div class="scroller scroller--shelf" data-scroll>
    <ScrollArrow dir={-1} t={t} />
    <div class="shelf" data-nav-list data-scroll-track>
      {videos.map((v) => (
        <VideoCardView v={v} lang={lang} t={t} />
      ))}
    </div>
    <ScrollArrow dir={1} t={t} />
  </div>
)

// ------------------------------------------------------------------ Shorts (vertical cards, 9:16)

/** One vertical card: 9:16 thumbnail (oar2, the Short's own upright frame), title, channel · age. Opens the Shorts player;
 *  `feed` = query string for it (the channel feed: c=UC…). */
export const ShortCard = ({ v, lang, t, feed }: V & { v: VideoCard; feed?: string }) => {
  const href = `/shorts/${v.video_id}${feed ? `?${feed}` : ''}`
  return (
    <article class="short-card" data-nav-item data-video-id={v.video_id} data-channel-id={v.channel_id}>
      <a class="short-card__thumb" href={href} tabindex={-1} aria-hidden="true">
        <img src={thumbShort(v.video_id)} alt="" loading="lazy" decoding="async" width="720" height="1280" />
      </a>
      <h3 class="short-card__title" dir="auto">
        <a class="short-card__link" href={href}>
          {v.title}
        </a>
      </h3>
      <p class="short-card__meta">
        <a class="short-card__channel" href={channelHref(v.channel_handle, v.channel_id)} dir="auto">
          {v.channel_name}
        </a>
        <span class="short-card__when">{relTime(v.published_at, lang)}</span>
      </p>
    </article>
  )
}

/** A horizontal row of Shorts cards (home, channel page, search). bh = anonymous click statistics container. */
export const ShortsRow = ({ videos, lang, t, feed, bh }: V & { videos: VideoCard[]; feed?: string; bh?: { src: string; key: string } }) => (
  <div class="scroller scroller--shorts" data-scroll>
    <ScrollArrow dir={-1} t={t} />
    <div class="shorts-row" data-nav-list data-scroll-track data-bh-src={bh?.src} data-bh-key={bh?.key} data-bh-offset={bh ? 0 : undefined}>
      {videos.map((v) => (
        <ShortCard v={v} lang={lang} t={t} feed={feed} />
      ))}
    </div>
    <ScrollArrow dir={1} t={t} />
  </div>
)

/** A wrapping grid of Shorts cards (channel Shorts tab). */
export const ShortsGrid = ({ videos, lang, t, feed }: V & { videos: VideoCard[]; feed?: string }) => (
  <div class="shorts-grid" data-nav-list>
    {videos.map((v) => (
      <ShortCard v={v} lang={lang} t={t} feed={feed} />
    ))}
  </div>
)

/** Prev/next buttons for a horizontal scroller (hover devices only; touch scrolls natively). */
export const ScrollArrow = ({ dir, t }: { dir: 1 | -1; t: T }) => (
  <button class={`scroller__arrow scroller__arrow--${dir < 0 ? 'prev' : 'next'}`} type="button" data-scroll-step={dir} aria-label={t(dir < 0 ? 'nav.scroll_prev' : 'nav.scroll_next')} tabindex={-1}>
    {dir < 0 ? <Icon.chevLeft /> : <Icon.chevRight />}
  </button>
)

// ------------------------------------------------------------------ chips row (YouTube filter chips -> our tiers)

export const ChipsBar = ({ active, t }: { active: string; t: T }) => (
  <nav class="scroller chips-bar" aria-label={t('nav.browse')} data-scroll>
    <ScrollArrow dir={-1} t={t} />
    <div class="chips-bar__track" data-scroll-track>
      <a class={active === 'all' ? 'chip is-active' : 'chip'} href="/" aria-current={active === 'all' ? 'page' : undefined}>
        {t('nav.all')}
      </a>
      <a class={active === 'live' ? 'chip chip--live is-active' : 'chip chip--live'} href="/live" aria-current={active === 'live' ? 'page' : undefined}>
        <span class="chip__live-dot" aria-hidden="true"></span>
        {t('nav.live')}
      </a>
      {TIER_ORDER.map((x) => (
        <a class={active === x ? 'chip is-active' : 'chip'} href={`/t/${x}`} aria-current={active === x ? 'page' : undefined}>
          {t(`tier.short.${x}`)}
        </a>
      ))}
    </div>
    <ScrollArrow dir={1} t={t} />
  </nav>
)

/** Browse tiles: one cover image per tier (newest video), label underneath. All 26, A → Z. */
export const TierTiles = ({ covers, counts, t }: { covers: Record<string, string>; counts?: Record<string, number>; t: T }) => (
  <div class="tiles">
    {TIERS_AZ.map((x) => (
      <a class="tile" href={`/t/${x}`}>
        <span class="tile__img">{covers[x] && <img src={thumbHi(covers[x])} srcset={thumbSet(covers[x])} sizes={THUMB_SIZES.tiles} alt="" loading="lazy" decoding="async" width="1280" height="720" />}</span>
        <span class="tile__text">
          <span class="tile__name">
            <span class="tile__letter">{x}</span>
            {t(`tier.short.${x}`)}
          </span>
          {counts?.[x] != null && <span class="tile__count">{t('tier.n_channels', { n: counts[x] })}</span>}
        </span>
      </a>
    ))}
  </div>
)

/** Names of these types are stored in lower case ("quiet luxury", "trench coat"); a tile starts them with a capital. */
const LOWER_TYPES = new Set(['style', 'era', 'item', 'material', 'technique'])
export const tileName = (e: Pick<NameCard, 'type' | 'name'>) => (LOWER_TYPES.has(e.type) ? e.name.charAt(0).toUpperCase() + e.name.slice(1) : e.name)

/** One name tile: the browse tiles' anatomy (a cover from one of the name's videos, the name, "14,254 videos"). `kind`:
 *  the count line says what the name is (the home topics shelf mixes seasons, styles and eras). A tile without a cover
 *  (the index pages, lib/name-index.ts) keeps the picture's place with the name's first letter. */
export const NameTile = ({ e, lang, t, kind = false, sizes = 'row', eager = false }: V & { e: NameCard; kind?: boolean; sizes?: ThumbSizes; eager?: boolean }) => (
  <a class="tile tile--name" href={`/e/${encodeURIComponent(e.slug)}`}>
    {e.cover ? (
      <span class="tile__img">
        <img src={thumbHi(e.cover)} srcset={thumbSet(e.cover)} sizes={THUMB_SIZES[sizes]} alt="" loading={eager ? 'eager' : 'lazy'} decoding="async" width="1280" height="720" />
      </span>
    ) : (
      <span class="tile__img tile__img--none" aria-hidden="true">
        {Array.from(tileName(e))[0]}
      </span>
    )}
    <span class="tile__text">
      <span class="tile__name" dir="auto">
        {tileName(e)}
      </span>
      <span class="tile__count">
        {kind && `${t(`entity.${e.type}`)} · `}
        {t('entity.videos', { n: e.count.toLocaleString(lang) })}
      </span>
    </span>
  </a>
)

/** A home name shelf (lib/home-names.ts): name tiles in one row that scrolls sideways, like the Shorts row. `kind`: the
 *  topics shelf mixes seasons, styles and eras, so its tiles say which. */
export const NameTiles = ({ names, lang, t, kind = false }: V & { names: NameCard[]; kind?: boolean }) => (
  <div class="scroller scroller--tiles" data-scroll>
    <ScrollArrow dir={-1} t={t} />
    <div class="tiles tiles--row" data-scroll-track>
      {names.map((e) => (
        <NameTile e={e} lang={lang} t={t} kind={kind} />
      ))}
    </div>
    <ScrollArrow dir={1} t={t} />
  </div>
)

/** A name index page's tiles (lib/name-index.ts): the browse tiles' grid. The first row's pictures load at once. */
export const NameGrid = ({ names, lang, t }: V & { names: NameCard[] }) => (
  <div class="tiles tiles--names" data-nav-list>
    {names.map((e, i) => (
      <NameTile e={e} lang={lang} t={t} sizes="tiles" eager={i < 6} />
    ))}
  </div>
)

/** /browse: every tier as a row (letter badge, name, channels · videos), A → Z. */
export const TierList = ({ stats, lang, t }: V & { stats: Record<string, TierStat> }) => (
  <ul class="tier-list" data-nav-list>
    {TIERS_AZ.map((x) => {
      const s = stats[x]
      return (
        <li data-nav-item>
          <a class="tier-row" href={`/t/${x}`}>
            <span class="tier-row__letter" aria-hidden="true">
              {x}
            </span>
            <span class="tier-row__text">
              <span class="tier-row__name">{t(`tier.short.${x}`)}</span>
              <span class="tier-row__full">{t(`tier.${x}`)}</span>
            </span>
            <span class="tier-row__counts">
              <span>{t('tier.n_channels', { n: (s?.channels ?? 0).toLocaleString(lang) })}</span>
              <span>{t('browse.n_videos', { n: compact(s?.videos ?? 0, lang) })}</span>
            </span>
            <Icon.chevRight />
          </a>
        </li>
      )
    })}
  </ul>
)

// ------------------------------------------------------------------ channels

export const ChannelRow = ({ ch, lang, t }: V & { ch: Channel }) => (
  <article class="channel-row" data-nav-item>
    <Avatar name={ch.name} src={ch.api_thumbnail} size={48} />
    <div class="channel-row__body">
      <a class="channel-row__name" href={channelHref(ch.handle, ch.channel_id)} dir="auto">
        {ch.name}
      </a>
      <div class="channel-row__meta">
        <span class={`band band--${ch.band_rank}`}>{t(`band.${ch.band_rank}`)}</span>
        {ch.kind && <span>{t(`kind.${ch.kind}`)}</span>}
        {ch.subscribers != null && <span>{t('channel.subscribers', { n: compact(ch.subscribers, lang) })}</span>}
        {ch.site_videos > 0 && <span>{t('channel.indexed', { n: compact(ch.site_videos, lang) })}</span>}
        {codeName(ch.language, lang) && <span>{codeName(ch.language, lang)}</span>}
      </div>
    </div>
  </article>
)

export const EntityChips = ({ entities, t, showType = true }: { entities: Entity[]; t: T; showType?: boolean }) => (
  <div class="chips">
    {entities.map((e) => (
      <a class="chip chip--entity" href={`/e/${encodeURIComponent(e.slug)}`}>
        {showType && <span class="chip__type">{t(`entity.${e.type}`)}</span>}
        <span class="chip__name">{e.name}</span>
        {!showType && <span class="chip__count">{e.count}</span>}
      </a>
    ))}
  </div>
)

// ------------------------------------------------------------------ "In this video" (v2 labels)

/** Watch-page groups, in display order (after format and category). Types from export_d1.py ENTITY_KEYS_V2. */
export const TAG_GROUPS: { key: string; types: string[] }[] = [
  { key: 'season', types: ['season', 'event'] },
  { key: 'place', types: ['venue', 'city'] },
  { key: 'houses', types: ['house', 'collab'] },
  { key: 'designers', types: ['designer'] },
  { key: 'people', types: ['person'] },
  { key: 'credits', types: ['credit', 'music'] },
  { key: 'products', types: ['product', 'item', 'garment'] },
  { key: 'craft', types: ['material', 'technique'] },
  { key: 'styles', types: ['style', 'era', 'region'] },
  { key: 'more', types: ['ref', 'retailer', 'topic'] },
]
/** Types whose chips say what the name is (credits mix music, venue, city …). */
const TYPE_ON_CHIP = new Set(['music', 'venue', 'city', 'event', 'collab', 'ref', 'retailer'])

const roleLabel = (t: T, role: string | null) => {
  if (!role || role === 'other') return null
  const s = t(`role.${role}`)
  return s.startsWith('role.') ? role.replace(/_/g, ' ') : s
}

/** A label chip that links nowhere (format, category). */
const StaticChip = ({ label }: { label: string }) => (
  <span class="chip chip--static">
    <span class="chip__name">{label}</span>
  </span>
)

/** Watch page: chips that link to entity pages, grouped (format · category · season · houses · designers · people ·
 *  credits · products · materials & techniques · styles & eras · more). data-bh-* = anonymous click stats (beacon.js). */
export const VideoTags = ({ fmt, cats, entities, videoId, t }: { fmt: string | null; cats: string[]; entities: VideoEntity[]; videoId: string; t: T }) => {
  const label = (prefix: string, k: string) => {
    const s = t(`${prefix}.${k}`)
    return s.startsWith(`${prefix}.`) ? null : s
  }
  const rows: { key: string; chips: Child[] }[] = []
  const f = fmt && fmt !== 'other' ? label('ct', fmt) : null
  if (f) rows.push({ key: 'format', chips: [<StaticChip label={f} />] })
  const c = cats.map((x) => label('cat', x)).filter((x): x is string => !!x)
  if (c.length) rows.push({ key: 'category', chips: c.map((x) => <StaticChip label={x} />) })
  const seen = new Set<string>()
  for (const g of TAG_GROUPS) {
    const list = entities.filter((e) => g.types.includes(e.type) && !seen.has(e.slug))
    list.sort((a, b) => g.types.indexOf(a.type) - g.types.indexOf(b.type))
    if (!list.length) continue
    list.forEach((e) => seen.add(e.slug))
    rows.push({
      key: g.key,
      chips: list.map((e) => {
        const sub = roleLabel(t, e.role) ?? (TYPE_ON_CHIP.has(e.type) && g.types.length > 1 ? t(`entity.${e.type}`) : null)
        return (
          <a class="chip chip--entity" href={`/e/${encodeURIComponent(e.slug)}`} data-bh-src="chip" data-bh-key={e.slug} data-bh-target={videoId}>
            <span class="chip__name">{e.name}</span>
            {sub && <span class="chip__type">{sub}</span>}
          </a>
        )
      }),
    })
  }
  if (!rows.length) return null
  return (
    <section class="tags" aria-labelledby="tags-title">
      <h2 class="tags__title" id="tags-title">
        {t('video.entities')}
      </h2>
      <dl class="tags__groups">
        {rows.map((r) => (
          <div class="tags__group">
            <dt class="tags__label">{t(`video.g.${r.key}`)}</dt>
            <dd class="chips tags__chips">{r.chips}</dd>
          </div>
        ))}
      </dl>
      <p class="tags__note">{t('video.tags_note')}</p>
    </section>
  )
}

export const Section = ({ title, href, more, lede, children, id }: { title: Child; href?: string; more?: string; lede?: string; children?: Child; id?: string }) => (
  <section class="section" id={id}>
    <div class="section__head">
      <div>
        <h2 class="section__title">{title}</h2>
        {lede && <p class="section__lede">{lede}</p>}
      </div>
      {href && more && (
        <a class="section__more" href={href}>
          {more}
        </a>
      )}
    </div>
    {children}
  </section>
)

/** iOS-style large title block. kicker = small caps line above, meta = line below. */
export const PageHead = ({ title, kicker, meta, children }: { title: Child; kicker?: Child; meta?: Child; children?: Child }) => (
  <div class="page-head">
    {kicker && <p class="page-head__kicker">{kicker}</p>}
    <h1 class="page-head__title">{title}</h1>
    {meta && <p class="page-head__meta">{meta}</p>}
    {children}
  </div>
)

/** Put JSX (links) where a translated string has {name} placeholders; unknown names stay as text. */
export const rich = (s: string, parts: Record<string, Child>): Child[] =>
  s.split(/(\{[a-z_]+\})/).map((seg) => {
    const m = /^\{([a-z_]+)\}$/.exec(seg)
    return m && m[1] in parts ? parts[m[1]] : seg
  })

/** Segmented control (links). The navigation's name is its choices ("Relevance / Newest"), so every one on a page is
 *  told apart without a string of its own. */
export const Segmented = ({ items }: { items: { href: string; label: string; active: boolean }[] }) => (
  <nav class="segmented" aria-label={items.map((it) => it.label).join(' / ')}>
    {items.map((it) => (
      <a class={it.active ? 'segmented__item is-active' : 'segmented__item'} href={it.href} aria-current={it.active ? 'page' : undefined}>
        {it.label}
      </a>
    ))}
  </nav>
)

/** Links to the page before and after; `next` only when the page was full and is not the deepest page (`max`,
 *  lib/format.ts MAX_PAGE). `order`: "date" (newest first: Newer / Older) or "rank" (relevance, a name's Top view, a
 *  tier's channels: Previous / Next). */
export const Pager = ({ base, page, hasNext: full, t, max = MAX_PAGE, order = 'date' }: { base: string; page: number; hasNext: boolean; t: T; max?: number; order?: 'date' | 'rank' }) => {
  const hasNext = full && page < max
  if (page <= 1 && !hasNext) return null
  const href = (p: number) => {
    const u = new URL(base, 'http://x')
    if (p <= 1) u.searchParams.delete('page')
    else u.searchParams.set('page', String(p))
    return u.pathname + u.search
  }
  const [prev, next] = order === 'rank' ? [t('pager.prev_page'), t('pager.next_page')] : [t('pager.prev'), t('pager.next')]
  return (
    <nav class="pager" aria-label={`${prev} / ${next}`}>
      {page > 1 ? (
        <a class="btn" rel="prev" href={href(page - 1)}>
          <Icon.chevLeft /> {prev}
        </a>
      ) : (
        <span />
      )}
      {hasNext && (
        <a class="btn" rel="next" href={href(page + 1)}>
          {next} <Icon.chevRight />
        </a>
      )}
    </nav>
  )
}

export const Empty = ({ children }: { children: Child }) => <p class="empty">{children}</p>

// ------------------------------------------------------------------ AI entry: "Ask" chips, guide shapes and cards

/** The AI sparkle, stroked with the warm-to-violet gradient (#ai-grad, defined once per page in layout.tsx). */
export const AiSpark = ({ size = 16 }: { size?: number }) => (
  <svg class="ai-spark" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" fill="none" stroke="url(#ai-grad)" stroke-width="1.9" stroke-linejoin="round">
    <path d="M10 4.5c.5 3.6 2 5.1 5.5 5.6-3.5.5-5 2-5.5 5.6-.5-3.6-2-5.1-5.5-5.6 3.5-.5 5-2 5.5-5.6Z" />
    <path d="M17.5 3.5c.2 1.3.8 1.9 2 2-1.2.2-1.8.8-2 2-.2-1.2-.8-1.8-2-2 1.2-.1 1.8-.7 2-2Z" />
  </svg>
)

/** "Ask" chips: questions for the AI built from the query or the page's name. Each is a link to /ask?q= (works without
 *  JavaScript); on /search, public/search.js opens the answer in place instead (data-ask). */
export const AskRow = ({ asks, t, inline = false }: { asks: string[]; t: T; inline?: boolean }) =>
  asks.length ? (
    <div class="ask-row" role="group" aria-label={t('search.ask_label')}>
      <span class="ask-row__label">
        <AiSpark size={16} />
        {t('search.ask_label')}
      </span>
      <div class="ask-row__chips">
        {asks.map((a) => (
          <a class="ask-chip" href={`/ask?q=${encodeURIComponent(a)}`} data-ask={inline ? a : undefined}>
            {a}
          </a>
        ))}
      </div>
    </div>
  ) : null

/** The page's own questions in its flow (2026-12-04; src/ai/entry.ts, AI_PAGE_ASK / AI_HOME_ASK): the same three
 *  questions as the round Ask button's sheet, drawn as the search page's Ask chips under a label that names the
 *  subject. Each is a link to /ask?q= (works without JavaScript); public/page-ask.js answers it in place, in a panel
 *  under the row (the companion's: the question, a close button, the answer). Under "preview" the row is in the markup
 *  but hidden, and app.js shows it to a browser with the preview cookie. kind = the counters' kind of page. */
export const PageAskRow = ({ kind, label, qs, gate, t }: { kind: string; label: string; qs: { id: string; q: string }[]; gate: 'on' | 'preview'; t: T }) =>
  qs.length ? (
    <section class="page-ask" data-page-ask={kind} data-ai-gate={gate} data-close={t('nav.close')} hidden={gate === 'preview'} aria-labelledby="page-ask-label">
      <div class="ask-row">
        <h2 class="ask-row__label" id="page-ask-label">
          <AiSpark size={16} />
          {label}
        </h2>
        <div class="ask-row__chips page-ask__qs">
          {qs.map((x) => (
            <a class="ask-chip page-ask__q" href={`/ask?q=${encodeURIComponent(x.q)}`} data-q={x.q} data-qid={x.id}>
              {x.q}
            </a>
          ))}
        </div>
      </div>
    </section>
  ) : null

export type GuideShape = 'path' | 'board' | 'syllabus' | 'list'
export const ShapeIcon = ({ shape, size = 16 }: { shape: GuideShape; size?: number }) =>
  shape === 'board' ? <Icon.board size={size} /> : shape === 'syllabus' ? <Icon.syllabus size={size} /> : shape === 'list' ? <Icon.list size={size} /> : <Icon.path size={size} />

/** A ready guide (home "Start here"): its first video's image, the shape, the question, videos · time. The question is
 *  a UI string (lab.ex.*), so it takes the page's direction (dir="auto" put Arabic questions that start with a Latin
 *  name left to right). */
export type GuideCardData = { href: string; q: string; shape: GuideShape; n: number; sec: number; thumb: string | null }
export const GuideCard = ({ g, t }: { g: GuideCardData; t: T }) => {
  const mins = Math.max(1, Math.round(g.sec / 60))
  const time = mins >= 60 ? t('lab.dur_hm', { h: Math.floor(mins / 60), m: mins % 60 }) : t('lab.dur_m', { m: mins })
  return (
    <a class="guide-card" href={g.href}>
      <span class="guide-card__media">{g.thumb && <img src={g.thumb} alt="" loading="lazy" decoding="async" width="480" height="360" />}</span>
      <span class="guide-card__text">
        <span class="guide-card__kind">
          <ShapeIcon shape={g.shape} size={14} />
          {t(`lab.shape.${g.shape}`)}
        </span>
        <span class="guide-card__q">
          {g.q}
        </span>
        <span class="guide-card__meta">{[t('lab.videos_n', { n: g.n }), g.sec > 0 ? time : ''].filter(Boolean).join(' · ')}</span>
      </span>
    </a>
  )
}
