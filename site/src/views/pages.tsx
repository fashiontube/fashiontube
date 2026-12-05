import { raw } from 'hono/html'
import type { Child } from 'hono/jsx'
import { isChinese, LANGS, ytHl } from '../i18n'
import { CONTACT_EMAIL, OPERATOR_NAME } from '../lib/contact'
import type { Channel, Entity, ShortCard as ShortRow, TierStat, VideoCard, VideoEntity, VideoFull } from '../lib/db'
import { CHANNEL_MAX_PAGE, codeName, compact, jsonForScript, previewText, shortDate, thumb, thumbShort } from '../lib/format'
import { videoPosterImages } from '../lib/seo'
import type { Ready } from '../ai/entry'
import {
  AiSpark,
  Avatar,
  ChannelRow,
  channelHref,
  ChipsBar,
  Empty,
  EntityChips,
  GuideCard,
  type GuideCardData,
  Icon,
  LaterButton,
  NameGrid,
  NameTiles,
  PageAskRow,
  PageHead,
  Pager,
  rich,
  ScrollArrow,
  Section,
  Segmented,
  ShortsGrid,
  ShortsRow,
  TAG_GROUPS,
  TierList,
  TierTiles,
  type V,
  VideoGrid,
  VideoTags,
} from './components'
import { KeyList, MoreRows } from './layout'
import { type HomeNames, NAMES_MIN } from '../lib/home-names'
import { INDEX, type IndexCard, type IndexKey, indexHref, INDEX_KEYS, INDEX_KINDS } from '../lib/name-index'

// ------------------------------------------------------------------ home

/** The page's own questions in its flow (index.tsx askRow; ai/entry.ts): the switch's gate and the questions. */
export type PageAskData = { gate: 'on' | 'preview'; qs: { id: string; q: string }[] }

/** The name shelves in page order: picture tiles from `names`, else the pills of the stored lists (a value from before);
 *  "More" opens the shelf's index page (lib/name-index.ts). */
const NAME_SHELVES = [
  { key: 'houses', title: 'home.top_houses', index: 'houses' },
  { key: 'designers', title: 'home.top_designers', index: 'designers' },
  { key: 'topics', title: 'home.top_topics', index: 'seasons' },
] as const

/** A curated home shelf (index.tsx builds them from db.HOME_SECTIONS; key = i18n home.sec.<key>). */
export type HomeShelf = { key: string; href: string; videos: VideoCard[]; lede?: boolean }

export const HomePage = (
  p: V & {
    shelves: HomeShelf[] // Live first when anything is live/upcoming, then Runway … Beauty
    shorts: VideoCard[] // the Shorts row, after the first curated shelf (db.shortsRankedStmt)
    latest: VideoCard[] // Latest from all channels (last)
    covers: Record<string, string>
    tierCounts: Record<string, number>
    houses: Entity[]
    designers: Entity[]
    topics: Entity[]
    /** the name shelves (lib/home-names.ts); missing in values stored before 2026-11-29: the pills above stand in */
    names?: HomeNames
    nChannels: number
    /** "Start here": ready guides whose results are cached (index.tsx; no model call at render) */
    guides?: GuideCardData[]
    /** the Ask button's three questions under the line about the site (AI_HOME_ASK; ai/entry.ts homeAsks) */
    pageAsk?: PageAskData
  },
) => {
  const { t, lang } = p
  const any = p.latest.length > 0 || p.shorts.length > 0 || p.shelves.some((s) => s.videos.length)
  const shelves = p.shelves.filter((s) => s.videos.length)
  // the Shorts row sits after the first curated shelf (after Live + Runway when something is live)
  const shortsAt = Math.min(shelves.length, shelves[0]?.key === 'live' ? 2 : 1)
  const shortsRow = p.shorts.length > 0 && (
    <Section title={t('home.sec.shorts')} href="/shorts" more={t('home.more')} id="sec-shorts">
      <ShortsRow videos={p.shorts} lang={lang} t={t} bh={{ src: 'shorts', key: 'home' }} />
    </Section>
  )
  return (
    <div class="home">
      <h1 class="visually-hidden">FashionTube</h1>
      <ChipsBar active="all" t={t} />
      <p class="home__intro">
        <a href="/about">{t('site.description')}</a>
      </p>
      {p.pageAsk && <PageAskRow kind="home" label={t('fq.kicker')} qs={p.pageAsk.qs} gate={p.pageAsk.gate} t={t} />}
      {p.guides && p.guides.length >= 3 && (
        <section class="section start-here" id="start-here" aria-labelledby="start-here-title">
          <div class="section__head">
            <div>
              <h2 class="section__title" id="start-here-title">
                {t('home.start_here')}
              </h2>
              <p class="section__lede">{t('home.start_here_lede')}</p>
            </div>
            <a class="section__more" href="/guides">
              {t('home.all_guides')}
            </a>
          </div>
          <div class="scroller scroller--guides" data-scroll>
            <ScrollArrow dir={-1} t={t} />
            <ul class="guide-row" data-scroll-track>
              {p.guides.map((g) => (
                <li>
                  <GuideCard g={g} t={t} />
                </li>
              ))}
            </ul>
            <ScrollArrow dir={1} t={t} />
          </div>
        </section>
      )}
      {any ? (
        <>
          {shelves.map((s, i) => (
            <>
              {i === shortsAt && shortsRow}
              <Section title={t(`home.sec.${s.key}`)} lede={s.lede ? t(`home.sec.${s.key}_lede`) : undefined} href={s.href} more={t('home.more')} id={`sec-${s.key}`}>
                <VideoGrid videos={s.videos} lang={lang} t={t} shelf lead={i === 0} />
              </Section>
            </>
          ))}
          {shortsAt >= shelves.length && shortsRow}
          {p.latest.length > 0 && (
            <Section title={t('home.sec.latest')} id="sec-latest">
              <VideoGrid videos={p.latest} lang={lang} t={t} />
            </Section>
          )}
        </>
      ) : (
        <Empty>{t('home.empty')}</Empty>
      )}
      {NAME_SHELVES.map(({ key, title, index }) => {
        const tiles = p.names?.[key] ?? []
        if (tiles.length >= NAMES_MIN)
          return (
            <Section title={t(title)} href={indexHref(index)} more={t('home.more')} id={`names-${key}`}>
              <NameTiles names={tiles} lang={lang} t={t} kind={key === 'topics'} />
            </Section>
          )
        return (
          p[key].length > 0 && (
            <Section title={t(title)} href={indexHref(index)} more={t('home.more')}>
              <EntityChips entities={p[key]} t={t} showType={key === 'topics'} />
            </Section>
          )
        )
      })}
      <Section title={t('home.browse')} lede={t('site.tagline', { n: p.nChannels.toLocaleString(lang) })} href="/browse" more={t('nav.browse_az')} id="tiers">
        <TierTiles covers={p.covers} counts={p.tierCounts} t={t} />
      </Section>
    </div>
  )
}

// ------------------------------------------------------------------ browse (A–Z; the phone "More" tab)

export const BrowsePage = (
  p: V & {
    stats: Record<string, TierStat>
    accounts?: boolean
  },
) => {
  const { t, lang } = p
  return (
    <div class="browse-page">
      <PageHead title={t('browse.title')} meta={t('browse.lede')} />
      {/* the name index pages (lib/name-index.ts), the home name shelves' "More": on every screen and first, as
          the rail has no place for them */}
      <Section title={t('browse.names')} id="browse-names">
        <ul class="sheet-list more-rows names-rows">
          {INDEX_KEYS.map((index) => (
            <li>
              <a class="sheet-list__row names-rows__row" href={indexHref(index)}>
                <span>{t(INDEX_TITLE[index])}</span>
                <Icon.chevRight />
              </a>
            </li>
          ))}
        </ul>
      </Section>
      <div class="browse-page__more">
        <h2 class="section__title browse-page__heading">{t('browse.more')}</h2>
        <MoreRows
          t={t}
          lang={lang}
          accounts={p.accounts}
        />
      </div>
      <Section title={t('browse.tiers')}>
        <TierList stats={p.stats} lang={lang} t={t} />
      </Section>
    </div>
  )
}

// ------------------------------------------------------------------ live

export const LivePage = (p: V & { live: VideoCard[]; upcoming: VideoCard[]; archive: VideoCard[] }) => {
  const { t, lang } = p
  return (
    <div class="live-page">
      <ChipsBar active="live" t={t} />
      <PageHead title={t('live.title')} meta={t('live.lede')} />
      <Section title={t('live.now')} id="live-now">
        {p.live.length ? <VideoGrid videos={p.live} lang={lang} t={t} /> : <Empty>{t('live.empty_now')}</Empty>}
      </Section>
      <Section title={t('live.upcoming')} id="live-upcoming">
        {p.upcoming.length ? <VideoGrid videos={p.upcoming} lang={lang} t={t} /> : <Empty>{t('live.empty_upcoming')}</Empty>}
      </Section>
      <Section title={t('live.archive')} id="live-archive">
        {p.archive.length ? <VideoGrid videos={p.archive} lang={lang} t={t} /> : <Empty>{t('live.empty_archive')}</Empty>}
      </Section>
    </div>
  )
}

// ------------------------------------------------------------------ tier

export const TierPage = (p: V & { tier: string; view: 'videos' | 'channels'; videos: VideoCard[]; channels: Channel[]; nChannels: number; page: number; limit: number; pageAsk?: PageAskData }) => {
  const { t, lang, tier } = p
  const base = `/t/${tier}${p.view === 'channels' ? '?view=channels' : ''}`
  return (
    <div class="tier-page">
      <ChipsBar active={tier} t={t} />
      <PageHead kicker={t('tier.label', { tier })} title={t(`tier.short.${tier}`)} meta={`${t(`tier.${tier}`)} · ${t('tier.n_channels', { n: p.nChannels })}`}>
        <Segmented
          items={[
            { href: `/t/${tier}`, label: t('tier.videos'), active: p.view === 'videos' },
            { href: `/t/${tier}?view=channels`, label: t('tier.channels'), active: p.view === 'channels' },
          ]}
        />
      </PageHead>
      {p.pageAsk && <PageAskRow kind="tier" label={t('entity.ask_about', { name: t(`tier.short.${tier}`) })} qs={p.pageAsk.qs} gate={p.pageAsk.gate} t={t} />}
      {/* the list's heading, for the outline (the cards' titles are h3) */}
      <h2 class="visually-hidden">{p.view === 'videos' ? t('tier.videos') : t('tier.channels')}</h2>
      {p.view === 'videos' ? (
        p.videos.length ? <VideoGrid videos={p.videos} lang={lang} t={t} lead /> : <Empty>{t('home.empty')}</Empty>
      ) : (
        <div class="channel-list" data-nav-list>
          {p.channels.map((ch) => (
            <ChannelRow ch={ch} lang={lang} t={t} />
          ))}
        </div>
      )}
      <Pager base={base} page={p.page} hasNext={(p.view === 'videos' ? p.videos.length : p.channels.length) === p.limit} t={t} order={p.view === 'videos' ? 'date' : 'rank'} />
    </div>
  )
}

// ------------------------------------------------------------------ channel

/** The channel page's meta description, from what the page shows: name, videos here, subscribers, then the editor's
 *  line where it is in the page's language (en, zh, zh-Hant), else the tier's description. */
export function channelDescription(ch: Channel, t: V['t'], lang: V['lang']): string | undefined {
  const why = lang === 'zh' ? ch.why : lang === 'zh-Hant' ? (ch.why_hant ?? ch.why) : lang === 'en' ? ch.why_en : null
  const facts = [
    ch.name,
    ch.site_videos > 0 ? t('entity.videos', { n: ch.site_videos.toLocaleString(lang) }) : null,
    ch.subscribers != null ? t('channel.subscribers', { n: compact(ch.subscribers, lang) }) : null,
  ].filter(Boolean)
  const more = why || (ch.tier ? t(`tier.${ch.tier}`) : '')
  return previewText(`${facts.join(' · ')}${more ? `${isChinese(lang) ? '。' : '. '}${more}` : ''}`, 170)
}

export const ChannelPage = (p: V & { ch: Channel; tab: 'videos' | 'shorts'; videos: VideoCard[]; shorts: VideoCard[]; page: number; limit: number; pageAsk?: PageAskData }) => {
  const { t, lang, ch } = p
  const base = channelHref(ch.handle, ch.channel_id)
  const feed = `c=${encodeURIComponent(ch.channel_id)}` // the Shorts player continues with this channel's Shorts
  const SHORTS_AFTER = 3 // the Shorts row sits after the first row of long videos (3 across on desktop)
  const yt = ch.handle ? `https://www.youtube.com/${ch.handle}` : `https://www.youtube.com/channel/${ch.channel_id}`
  // the editor's one line: Simplified or Traditional on the Chinese UIs, English everywhere else
  const whyLine = lang === 'zh' ? ch.why : lang === 'zh-Hant' ? (ch.why_hant ?? ch.why) : ch.why_en
  const stats = [
    ch.handle,
    ch.subscribers != null ? t('channel.subscribers', { n: compact(ch.subscribers, lang) }) : null,
    // the videos the library holds (the link preview and /api/v1 say the same), not YouTube's total for the channel
    ch.site_videos > 0 ? t('channel.videos', { n: compact(ch.site_videos, lang) }) : null,
  ].filter(Boolean)
  return (
    <div class="channel-page">
      <div class="channel-head">
        <Avatar name={ch.name} src={ch.api_thumbnail} size={96} />
        <div class="channel-head__body">
          <h1 class="channel-head__name page-head__title">{ch.name}</h1>
          <p class="channel-head__stats">{stats.join(' · ')}</p>
          <div class="channel-head__meta">
            {ch.tier && (
              <a class="pill pill--small" href={`/t/${ch.tier}`} title={t(`tier.${ch.tier}`)}>
                <span class="pill__letter">{ch.tier}</span>
                {t(`tier.short.${ch.tier}`)}
              </a>
            )}
            <span class={`band band--${ch.band_rank}`}>{t(`band.${ch.band_rank}`)}</span>
            {ch.kind && <span>{t(`kind.${ch.kind}`)}</span>}
            {/* language and region as names in the reader's language ("multi" and unknown codes say nothing) */}
            {(codeName(ch.language, lang) || codeName(ch.region, lang, 'region')) && (
              <span>{[codeName(ch.language, lang), codeName(ch.region, lang, 'region')].filter(Boolean).join(' · ')}</span>
            )}
          </div>
          {whyLine && (
            <p class="channel-head__why">
              <span class="muted">{t('channel.why')}{isChinese(lang) ? '：' : ': '}</span>
              {isChinese(lang) ? whyLine : <span lang="en" dir="ltr">{whyLine}</span>}
            </p>
          )}
          <div class="channel-head__actions">
            <a class="btn btn--primary" href={yt} target="_blank" rel="noopener">
              {t('channel.on_youtube')}
              <Icon.external />
            </a>
          </div>
          {p.pageAsk && <PageAskRow kind="channel" label={t('entity.ask_about', { name: ch.name ?? ch.handle ?? '' })} qs={p.pageAsk.qs} gate={p.pageAsk.gate} t={t} />}
        </div>
      </div>
      {p.tab === 'shorts' || p.shorts.length > 0 ? (
        <>
          <Segmented
            items={[
              { href: base, label: t('search.videos'), active: p.tab === 'videos' },
              { href: `${base}?tab=shorts`, label: t('nav.shorts'), active: p.tab === 'shorts' },
            ]}
          />
          {/* the list's heading, for the outline (the switch above shows it) */}
          <h2 class="visually-hidden">{p.tab === 'shorts' ? t('nav.shorts') : t('search.videos')}</h2>
        </>
      ) : (
        <h2 class="section__title channel-page__tab">{t('search.videos')}</h2>
      )}
      {p.tab === 'shorts' ? (
        <>
          <div class="channel-page__shorts">
            {p.shorts.length ? <ShortsGrid videos={p.shorts} lang={lang} t={t} feed={feed} /> : <Empty>{t('shorts.channel_empty')}</Empty>}
          </div>
          <Pager base={`${base}?tab=shorts`} page={p.page} hasNext={p.shorts.length === p.limit} t={t} max={CHANNEL_MAX_PAGE} />
        </>
      ) : (
        <>
          {/* page 1 with Shorts: the newest row of long videos first, then the channel's Shorts, then the rest;
              without Shorts one grid (two grids would leave a hole in the first row on wide screens) */}
          {p.videos.length > 0 && <VideoGrid videos={p.page === 1 && p.shorts.length > 0 ? p.videos.slice(0, SHORTS_AFTER) : p.videos} lang={lang} t={t} lead />}
          {p.page === 1 && p.shorts.length > 0 && (
            <Section title={t('nav.shorts')} href={`${base}?tab=shorts`} more={t('shorts.see_all')} id="channel-shorts">
              <ShortsRow videos={p.shorts} lang={lang} t={t} feed={feed} />
            </Section>
          )}
          {p.page === 1 && p.shorts.length > 0 && p.videos.length > SHORTS_AFTER && <VideoGrid videos={p.videos.slice(SHORTS_AFTER)} lang={lang} t={t} />}
          {!p.videos.length && <Empty>{t('channel.empty')}</Empty>}
          <Pager base={base} page={p.page} hasNext={p.videos.length === p.limit} t={t} max={CHANNEL_MAX_PAGE} />
        </>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ watch

/** PLAYER_POSTER (wrangler.jsonc): on unless "0". Off = the watch page loads YouTube's player at once, as before 11-27. */
export const posterOn = (env: { PLAYER_POSTER?: string }) => (env.PLAYER_POSTER ?? '1').trim() !== '0'

/** The YouTube player's frame, as the page has always made it (the poster's <noscript> and the switch's old page);
 *  with the poster, public/watch.js makes the frame of the <noscript> when the visitor presses play. */
const PLAYER_ALLOW = 'accelerometer; autoplay; clipboard-write; encrypted-media; fullscreen; gyroscope; picture-in-picture; web-share'

/** The watch page's companion (ai/entry.ts): the video's ready questions and the field for one's own, one strip. Drawn in
 *  two places, of which the layout shows one (app.css): under the title block where the page is one column (phones,
 *  tablets, the foldable open), at the top of the side column where the side stands beside the player (from 1180 px),
 *  so the answer opens beside the video that keeps playing. public/ai.js puts the answer panel in the one on screen.
 *  gate "preview": hidden until public/app.js finds the preview cookie (the page is edge-cached, the same for everyone). */
export type CompanionData = { gate: 'on' | 'preview'; qs: Ready[] }
const Companion = ({ t, c, slot }: Pick<V, 't'> & { c: CompanionData; slot: 'main' | 'side' }) => (
  <section class={`companion companion--${slot}`} data-companion={slot} data-ai-gate={c.gate} data-close={t('nav.close')} hidden={c.gate === 'preview'} aria-labelledby={`cq-title-${slot}`}>
    <h2 class="companion__title" id={`cq-title-${slot}`}>
      <AiSpark size={16} />
      {t('cq.title')}
    </h2>
    {c.qs.length > 0 && (
      <ul class="companion__qs ask-row__chips">
        {c.qs.map((x) => (
          <li>
            <button class="ask-chip companion__q" type="button" data-q={x.q} data-qid={x.id} data-route={x.route} aria-expanded="false">
              {x.q}
            </button>
          </li>
        ))}
      </ul>
    )}
    <form class="companion__ask" data-companion-form>
      <label class="visually-hidden" for={`cq-in-${slot}`}>
        {t('cq.own_label')}
      </label>
      <input id={`cq-in-${slot}`} class="companion__input" type="text" name="q" maxlength={500} placeholder={t('cq.own_ph')} autocomplete="off" enterkeyhint="send" required />
      <button class="companion__send ask-btn" type="submit">
        <span class="ask-btn__sheen" aria-hidden="true"></span>
        {t('cq.send')}
      </button>
    </form>
  </section>
)

export const WatchPage = (p: V & { v: VideoFull; entities: VideoEntity[]; related: VideoCard[]; origin: string; poster?: boolean; companion?: CompanionData }) => {
  const { t, lang, v } = p
  const subLangs = (v.sub_langs ?? '').split(',').filter(Boolean)
  const orig = subLangs[0] ?? null
  const params = new URLSearchParams({ enablejsapi: '1', origin: p.origin, rel: '0', cc_lang_pref: lang, hl: ytHl(lang), playsinline: '1' })
  const embed = `https://www.youtube.com/embed/${v.video_id}?${params}`
  // the poster: the video's own picture, the biggest file it has first (watch.js falls back to the next when one is missing)
  const posters = p.poster ? videoPosterImages(v.video_id, v.thumbnail) : []
  // v1 labels only (v2 has no summaries); stored in en and Simplified zh, so zh-Hant shows the Simplified one
  const summary = isChinese(lang) ? v.summary_zh : v.summary_en
  // taste profile (state.js): the most-used names; track: watch-time stats only where YouTube says "not made for
  // kids" (Developer Policies III.E.4: no tracking on Made For Kids videos; unknown status = no tracking)
  const top = [...p.entities].sort((a, b) => b.count - a.count).slice(0, 12)
  // posters (with the poster only): its smaller files, for when YouTube does not have the bigger one (watch.js)
  const data = { id: v.video_id, channel_id: v.channel_id, entities: top.map((e) => e.slug), sub_langs: subLangs, orig, lang, track: v.mfk === 0, live: v.live_status === 'live' || v.live_status === 'upcoming', upcoming: v.live_status === 'upcoming', short: !!v.is_short, ...(p.poster ? { posters: posters.slice(1).map((x) => x.url) } : {}) }
  const ch = channelHref(v.channel_handle, v.channel_id)
  const cats = (v.cats ?? '').split(',').filter(Boolean)
  const meta = [
    shortDate(v.published_at, lang),
    // no "0 views": a count of 0 (and any count before a premiere) says nothing
    v.view_count && v.view_count > 0 && v.live_status !== 'upcoming' ? t('video.views', { n: compact(v.view_count, lang) }) : null,
  ].filter(Boolean)
  // the peek row of the closed info box: the format, then who and what is in the video, then the categories (five at most)
  const known = (k: string) => (t(k).startsWith(k.split('.')[0] + '.') ? null : t(k))
  const peek = [
    v.content_type && v.content_type !== 'other' ? known(`ct.${v.content_type}`) : null,
    ...TAG_GROUPS.flatMap((g) => p.entities.filter((e) => g.types.includes(e.type)).map((e) => e.name)),
    ...cats.map((x) => known(`cat.${x}`)),
  ]
    .filter((x): x is string => !!x)
    .filter((x, i, a) => a.indexOf(x) === i)
    .slice(0, 5)
  return (
    <div class={v.is_short ? 'watch watch--short' : 'watch'}>
      <div class="watch__main">
        <div class="watch__stage">
          {p.poster ? (
            /* Before playback: the video's own picture and one play button of ours, nothing else; YouTube's player is
               made when the visitor presses it, or anything that needs it (public/watch.js), and from then on nothing of
               ours is drawn over it. The whole picture plays. The button shows once watch.js runs (it is what makes the
               player); without scripts the frame in <noscript> is the player, as before. The picture is the page's
               largest (LCP) image: the biggest file, fetched first (the head preloads it). */
            <div class={v.is_short ? 'player player--short' : 'player'} data-poster>
              <img class="player__poster" src={posters[0].url} alt="" fetchpriority="high" decoding="async" width={posters[0].width} height={posters[0].height} />
              <button class="player__play" type="button" aria-label={t('shorts.play')} hidden>
                <Icon.play size={30} />
              </button>
              <noscript>
                <iframe class="player__frame" src={embed} title={t('video.player_title')} allow={PLAYER_ALLOW} referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>
              </noscript>
            </div>
          ) : (
            <div class={v.is_short ? 'player player--short' : 'player'}>
              {/* the video's picture in the player's box, under the frame: there at once (the frame paints late and is not
                  counted as content), covered by YouTube's player when it paints; the frame itself loads as before */}
              <img class="player__poster" src={thumb(v.video_id)} alt="" fetchpriority="high" decoding="async" width="480" height="360" />
              <iframe
                id="yt-player"
                class="player__frame"
                src={embed}
                title={t('video.player_title')}
                allow={PLAYER_ALLOW}
                referrerpolicy="strict-origin-when-cross-origin"
                allowfullscreen
              ></iframe>
            </div>
          )}
          {/* The subtitle strip, only for a video with subtitles (11-29: a strip saying there were none, under every such
              player, read as broken). Its language picker translates the subtitles (ai.js), so without them nothing is
              lost; the element stays in the page, hidden, like the transcript below. */}
          <section class="sub-strip glass glass--strip" id="sub-strip" data-state={subLangs.length ? 'idle' : 'none'} data-video-id={v.video_id} aria-label={t('video.transcript')} hidden={!subLangs.length}>
            <div class="sub-strip__text" aria-live="off">
              <p class="sub-strip__orig" id="sub-orig" lang={orig ?? undefined}>
                {t('video.sub_hint')}
              </p>
              <p class="sub-strip__tr" id="sub-tr" lang={lang}></p>
            </div>
            <label class="sub-strip__lang" title={t('video.sub_lang')}>
              <span class="visually-hidden">{t('video.sub_lang')}</span>
              <Icon.globe size={16} />
              <select id="sub-lang" name="sub-lang">
                {LANGS.map((l) => (
                  <option value={l.code} selected={l.code === lang}>
                    {l.label}
                  </option>
                ))}
              </select>
            </label>
          </section>
        </div>

        <h1 class="watch__title" dir="auto">{v.title}</h1>
        <div class="channel-line">
          <a class="channel-line__channel" href={ch}>
            <Avatar name={v.channel_name} src={v.channel_thumbnail} size={40} />
            <span class="channel-line__text">
              <span class="channel-line__name" dir="auto">{v.channel_name}</span>
              {v.tier && <span class="channel-line__sub">{t(`tier.short.${v.tier}`)}</span>}
            </span>
          </a>
          <span class="channel-line__actions">
            {!!v.is_short && (
              <a class="btn" href={`/shorts/${v.video_id}`}>
                <Icon.shorts size={18} />
                {t('shorts.open_player')}
              </a>
            )}
            <LaterButton id={v.video_id} t={t} label />
            <a class="btn" href={`https://www.youtube.com/watch?v=${v.video_id}`} target="_blank" rel="noopener">
              <Icon.external />
              {t('video.on_youtube')}
            </a>
          </span>
        </div>
        {p.companion && <Companion t={t} c={p.companion} slot="main" />}

        {/* 11-29 (the info took most of a phone screen): one line of facts, a peek row of the tags and two lines of
            the description; the grouped tags, the summary and the full description open with "More", as on YouTube. */}
        <section class="about-box" aria-label={t('video.description')}>
          <p class="about-box__meta">{meta.join(' · ')}</p>
          {(summary || peek.length > 0 || v.description) && (
            <details class="about-more">
              <summary>
                {peek.length > 0 && (
                  <span class="about-peek" aria-hidden="true">
                    {peek.map((x) => (
                      <span class="about-peek__chip" dir="auto">{x}</span>
                    ))}
                  </span>
                )}
                {v.description && <span class="description__preview" dir="auto">{v.description.slice(0, 320)}</span>}
                <span class="description__more">{t('video.more')}</span>
              </summary>
              {summary && (
                <div class="summary">
                  <h2 class="summary__title">{t('video.summary')}</h2>
                  <p class="summary__text">{summary}</p>
                </div>
              )}
              <VideoTags fmt={v.content_type} cats={cats} entities={p.entities} videoId={v.video_id} t={t} />
              {v.description && (
                <div class="description__body" dir="auto">
                  {v.description}
                </div>
              )}
            </details>
          )}
        </section>
        {/* data-auto-summary="off": no AI summary is generated on page load (v2 labels have no summaries;
            on-demand summaries are a later feature). The panel keeps "Ask about this video". Not hidden: its box holds
            the height ai.js fills (app.css .ai-panel), so nothing below moves when it does; without scripts it is not
            shown. With the companion it is gone (the companion has the field), except under the preview switch, where
            it stays for everyone without the preview cookie (data-ai-fallback: public/app.js hides it for the rest). */}
        {(!p.companion || p.companion.gate === 'preview') && <section id="ai-panel" class="ai-panel" data-auto-summary="off" data-ai-fallback={p.companion ? '' : undefined}></section>}

        <section class="transcript" id="transcript" hidden={!subLangs.length}>
          <div class="transcript__toolbar">
            <h2 class="transcript__title">{t('video.transcript')}</h2>
            <label class="toggle">
              <input type="checkbox" id="follow-toggle" checked />
              <span>{t('video.follow')}</span>
            </label>
          </div>
          <ol class="transcript__list" id="transcript-list">
            <li class="transcript__loading">{t('video.loading')}</li>
          </ol>
        </section>
      </div>

      <aside class="watch__side">
        {p.companion && <Companion t={t} c={p.companion} slot="side" />}
        {p.related.length > 0 && (
          <Section title={t('video.related')}>
            <div data-bh-src="related" data-bh-key={p.v.video_id}>
              {/* beside the player on wide screens: the first row at once, after the poster (the page's main picture) */}
              <VideoGrid videos={p.related} lang={lang} t={t} compact lead="row" />
            </div>
          </Section>
        )}
      </aside>
      <script id="watch-data" type="application/json">
        {raw(jsonForScript(data))}
      </script>
    </div>
  )
}

// ------------------------------------------------------------------ shelf (/s/:key, the home shelves' "More")

export const ShelfPage = (p: V & { shelf: string; videos: VideoCard[]; page: number; limit: number }) => {
  const { t, lang } = p
  return (
    <div class="shelf-page">
      <ChipsBar active="all" t={t} />
      <PageHead title={t(`home.sec.${p.shelf}`)} meta={t('shelf.meta')} />
      {/* the videos' heading, for the outline (the cards' titles are h3) */}
      <h2 class="visually-hidden">{t('search.videos')}</h2>
      {p.videos.length ? <VideoGrid videos={p.videos} lang={lang} t={t} lead /> : <Empty>{t('home.empty')}</Empty>}
      <Pager base={`/s/${p.shelf}`} page={p.page} hasNext={p.videos.length === p.limit} t={t} />
    </div>
  )
}

// ------------------------------------------------------------------ name index pages (/names/<index>, the name shelves' "More")

/** Each index page's title: the home shelf's own heading. */
export const INDEX_TITLE: Record<IndexKey, string> = { houses: 'home.top_houses', designers: 'home.top_designers', seasons: 'home.top_topics' }

export type NameIndexView = {
  index: IndexKey
  /** the chip shown: the page's first kind when there is no ?kind= */
  kind: string
  /** names per kind; null while nothing is stored yet (the page shows what it has: `cards` or `pills`, no chips) */
  counts: Record<string, number> | null
  /** this page's tiles */
  cards: IndexCard[]
  page: number
  pages: number
  /** the fashion list: where the clothing brands begin in the whole list (-1: no such heading) */
  labelsFrom: number
  /** nothing stored and no tiles on the home page either: the home page's name pills, as a plain list */
  pills?: Entity[]
}

/** A name index page: the shelf's title and order, a chip per kind (its count), the tiles in the browse grid, pages. The
 *  fashion list draws a heading where the other clothing brands begin (and at the top of a page that goes on with them);
 *  the houses before them need none, the chip names them. */
export const NameIndexPage = (p: V & NameIndexView) => {
  const { t, lang } = p
  const title = t(INDEX_TITLE[p.index])
  const kinds = INDEX_KINDS[p.index].filter((k) => k === p.kind || (p.counts?.[k] ?? 0) > 0)
  const first = (p.page - 1) * INDEX.page
  // the page's tiles in runs: the fashion list's houses, then its clothing brands under their heading; else one run
  const at = p.labelsFrom > 0 ? Math.min(Math.max(p.labelsFrom - first, 0), p.cards.length) : -1
  const runs =
    at < 0
      ? [{ heading: null, cards: p.cards }]
      : [
          { heading: null, cards: p.cards.slice(0, at) },
          { heading: t('names.group.label'), cards: p.cards.slice(at) },
        ].filter((r) => r.cards.length)
  return (
    <div class="names-page">
      <PageHead title={title} meta={t(`names.lede.${p.index}`)} />
      {p.counts && kinds.length > 1 && (
        <nav class="scroller sr-bar names-kinds" aria-label={title} data-scroll>
          <ScrollArrow dir={-1} t={t} />
          <div class="sr-bar__track" data-scroll-track>
            {kinds.map((k) => (
              <a class={k === p.kind ? 'chip is-active' : 'chip'} href={indexHref(p.index, k)} aria-current={k === p.kind ? 'page' : undefined}>
                {t(`names.kind.${k}`)}
                <span class="chip__count">{(p.counts?.[k] ?? 0).toLocaleString(lang)}</span>
              </a>
            ))}
          </div>
          <ScrollArrow dir={1} t={t} />
        </nav>
      )}
      {p.cards.length ? (
        runs.map((r) =>
          r.heading ? (
            <Section title={r.heading}>
              <NameGrid names={r.cards} lang={lang} t={t} />
            </Section>
          ) : (
            <>
              {/* the list's heading, for the outline (the tiles carry no heading of their own) */}
              <h2 class="visually-hidden">{t(`names.kind.${p.kind}`)}</h2>
              <NameGrid names={r.cards} lang={lang} t={t} />
            </>
          ),
        )
      ) : p.pills?.length ? (
        <EntityChips entities={p.pills} t={t} showType={p.index === 'seasons'} />
      ) : (
        <Empty>{t('names.empty')}</Empty>
      )}
      <Pager base={indexHref(p.index, p.kind)} page={p.page} hasNext={p.page < p.pages} max={p.pages} t={t} order="rank" />
    </div>
  )
}

// ------------------------------------------------------------------ Shorts player (/shorts, /shorts/:id)

/** Where the feed continues (public/shorts.js asks /api/shorts for more): the ranked feed by page, or one channel's
 *  Shorts older than `before`. */
export type ShortsFeed = { mode: 'ranked'; next: number } | { mode: 'channel'; channel: string; before: string | null }
export type ShortsItem = { v: ShortRow; chips: VideoEntity[] }

/** One full-height item. The poster (hqdefault, cropped to 9:16) and play link stand in until shorts.js puts the YouTube
 *  player in .short__player; nothing is ever drawn over the live player (YouTube API terms). Text sits beside it on
 *  wide screens and under it on phones. data-track: watch statistics only when YouTube says "not made for kids". */
/** `heading`: this Short's title is the page's h1 (the page of one Short); the others' are h2. */
export const ShortItem = ({ v, chips, lang, t, eager, first, heading }: V & ShortsItem & { eager?: boolean; first?: boolean; heading?: boolean }) => {
  const ch = channelHref(v.channel_handle, v.channel_id)
  const fmt = v.content_type && v.content_type !== 'other' ? t(`ct.${v.content_type}`) : null
  return (
    <article class="short" data-short-id={v.video_id} data-channel-id={v.channel_id} data-track={v.mfk === 0 ? '1' : '0'} data-entities={chips.map((e) => e.slug).join(',')} aria-label={v.title ?? v.video_id}>
      <div class="short__body">
        <div class="short__stage">
          <div class="short__frame">
            <img class="short__poster" src={thumbShort(v.video_id)} alt="" loading={eager ? 'eager' : 'lazy'} fetchpriority={first ? 'high' : undefined} decoding="async" width="480" height="360" />
            <div class="short__player"></div>
            <a class="short__play" href={`/v/${v.video_id}`} aria-label={t('shorts.play')}>
              <Icon.play size={30} />
            </a>
          </div>
        </div>
        <div class="short__info">
          <div class="short__channel-row">
            <a class="icon-btn short__back" href="/" data-shorts-back aria-label={t('shorts.back')}>
              <Icon.chevLeft />
            </a>
            <a class="short__channel" href={ch}>
              <Avatar name={v.channel_name} src={v.channel_thumbnail} size={32} />
              <span class="short__channel-name" dir="auto">{v.channel_name}</span>
            </a>
            <button class="icon-btn short__sound" type="button" data-shorts-sound aria-pressed="false" aria-label={t('shorts.sound_on')} title={t('shorts.sound_on')} hidden>
              <span class="short__sound-off">
                <Icon.soundOff />
              </span>
              <span class="short__sound-on">
                <Icon.soundOn />
              </span>
            </button>
          </div>
          {heading ? (
            <h1 class="short__title" dir="auto">
              {v.title}
            </h1>
          ) : (
            <h2 class="short__title" dir="auto">
              {v.title}
            </h2>
          )}
          {(fmt || chips.length > 0) && (
            <div class="short__chips">
              {fmt && !fmt.startsWith('ct.') && (
                <span class="chip chip--static">
                  <span class="chip__name">{fmt}</span>
                </span>
              )}
              {chips.map((e) => (
                <a class="chip chip--entity" href={`/e/${encodeURIComponent(e.slug)}`} data-bh-src="chip" data-bh-key={e.slug} data-bh-target={v.video_id}>
                  <span class="chip__name">{e.name}</span>
                </a>
              ))}
            </div>
          )}
          <div class="short__actions">
            <a class="btn btn--small" href={`/v/${v.video_id}`}>
              {t('shorts.open_full')}
            </a>
            <LaterButton id={v.video_id} t={t} label />
            <span class="short__when">{shortDate(v.published_at, lang)}</span>
          </div>
        </div>
      </div>
    </article>
  )
}

/** `single`: the page of one Short (/shorts/:id): its title is the h1 instead of "Shorts". */
export const ShortsPage = (p: V & { items: ShortsItem[]; feed: ShortsFeed; single?: boolean }) => {
  const { t, lang, feed } = p
  const own = !!p.single && p.items.length > 0 && !!p.items[0].v.title
  return (
    <div class="shorts-page">
      {!own && <h1 class="visually-hidden">{t('shorts.title')}</h1>}
      {p.items.length ? (
        <div
          class="shorts-feed"
          id="shorts-feed"
          data-mode={feed.mode}
          data-next={feed.mode === 'ranked' ? feed.next : undefined}
          data-channel={feed.mode === 'channel' ? feed.channel : undefined}
          data-before={feed.mode === 'channel' ? (feed.before ?? '') : undefined}
        >
          {p.items.map((it, i) => (
            <ShortItem {...it} lang={lang} t={t} eager={i < 2} first={i === 0} heading={own && i === 0} />
          ))}
          <p class="shorts-feed__end" id="shorts-end" hidden>
            {t('shorts.end')}{' '}
            <a href="/">{t('nav.home')}</a>
          </p>
        </div>
      ) : (
        <div class="shorts-page__empty">
          <PageHead title={t('shorts.title')} meta={t('shorts.empty')} />
        </div>
      )}
      {p.items.length > 0 && (
        <nav class="shorts-nav" aria-label={t('shorts.title')}>
          <button class="shorts-nav__btn" type="button" data-shorts-step="-1" aria-label={t('shorts.prev')} title={t('shorts.prev')}>
            <Icon.chevUp />
          </button>
          <button class="shorts-nav__btn" type="button" data-shorts-step="1" aria-label={t('shorts.next')} title={t('shorts.next')}>
            <Icon.chevDown />
          </button>
        </nav>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ local (foryou / later / history)

export const LocalPage = (p: V & { kind: 'foryou' | 'later' | 'history' }) => {
  const { t, kind } = p
  return (
    <div class="local-page" data-local={kind}>
      <PageHead title={t(`local.${kind}.title`)} meta={kind === 'foryou' ? t('local.foryou.intro') : t('local.stored_note')} />
      <div class="local-toolbar">
        <button class="btn btn--small" type="button" data-export>
          {t('local.export')}
        </button>
        {/* a button (local.js opens the hidden file input): a <label> round it could not be reached with the keyboard */}
        <button class="btn btn--small" type="button" data-import-btn>
          {t('local.import')}
        </button>
        <input type="file" accept="application/json,.json" data-import hidden />
        {kind !== 'foryou' && (
          <button class="btn btn--small btn--quiet" type="button" data-clear={kind}>
            {t('local.clear')}
          </button>
        )}
        <span class="local-toolbar__status" id="local-status" role="status"></span>
      </div>
      <p class="empty" id="local-empty" hidden>
        {kind === 'later' ? (
          <>
            {/* the "press l" hint for keyboards; touch screens get the sentence without the key (CSS) */}
            <span class="empty__keys">{t('local.later.empty')}</span>
            <span class="empty__touch">{t('local.later.empty_touch')}</span>
          </>
        ) : (
          t(`local.${kind}.empty`)
        )}
      </p>
      {/* the videos' heading, for the outline (the cards' titles are h3) */}
      <h2 class="visually-hidden">{t('search.videos')}</h2>
      <div class="video-grid" id="local-list" data-nav-list aria-busy="true"></div>
    </div>
  )
}

// ------------------------------------------------------------------ about / 404

/** "1.24 million" (in Chinese: 124 ten-thousands): the About intro's video count in the reader's language, from the live meta row. */
export const bigNumber = (n: number, lang: string) => {
  try {
    return new Intl.NumberFormat(lang, { notation: 'compact', compactDisplay: 'long', maximumSignificantDigits: 3 }).format(n)
  } catch {
    return n.toLocaleString(lang)
  }
}

/** The intro's numbers when the meta table is empty (a fresh local database). */
export const INTRO_FALLBACK = { videos: 1_200_000, channels: 3_900 }

const ABOUT_SECTIONS: Sec[] = [
  { key: 'about.use', ps: ['p'] },
  { key: 'about.channels', ps: ['p'] },
  { key: 'about.play', ps: ['p'] },
  { key: 'about.free', ps: ['p'] },
  { key: 'about.local', ps: ['p'] },
]

/** Where About and Terms name the access for AI agents, the wording while AGENT_ACCESS is off: the same text without it
 *  (`<key>.noagents`), so the switch restores every page as it was. agents: the switch (access/switch.ts). */
const noAgents = (agents: boolean | undefined, key: string) => (agents === false ? `${key}.noagents` : key)
/** The sections with the paragraphs that name the access swapped for their wording without it (agents off). */
const withoutAgents = (list: Sec[], agents: boolean | undefined, keys: string[]) =>
  agents === false ? list.map((s) => ({ ...s, ps: s.ps.map((k) => (keys.includes(`${s.key}.${k}`) ? `${k}.noagents` : k)) })) : list

/** `agents` false: AGENT_ACCESS is off, the page does not offer the access (noAgents). */
export const AboutPage = (
  p: V & {
    meta: Record<string, string>
    agents?: boolean
  },
) => {
  const { t, lang, meta } = p
  const videos = Number(meta.videos_total ?? meta.videos ?? 0) || INTRO_FALLBACK.videos
  const channels = Number(meta.channels ?? 0) || INTRO_FALLBACK.channels
  const links = {
    ask: <a href="/ask">{t('nav.ask')}</a>,
    agents: <a href="/agents">fashiontube.org/agents</a>,
    privacy: <a href="/privacy">{t('terms.privacy_link')}</a>,
  }
  let sections = withoutAgents(ABOUT_SECTIONS, p.agents, ['about.use.p', 'about.free.p'])
  return (
    <div class="about">
      <PageHead title={t('about.title')} />
      <div class="prose">
        <p>{t(noAgents(p.agents, 'about.intro'), { videos: bigNumber(videos, lang), channels: channels.toLocaleString(lang) })}</p>
        <Sections t={t} list={sections} links={links} />
        <ContactSection t={t} />
        <p>{t('footer.disclaimer')}</p>
        <p class="legal-links">
          <a href="/privacy">{t('nav.privacy')}</a>
          <span aria-hidden="true"> · </span>
          <a href="/terms">{t('nav.terms')}</a>
        </p>
        {meta.exported_at && (
          <p class="muted">
            {t('about.stats', {
              channels: Number(meta.channels ?? 0).toLocaleString(lang),
              // kept by the daily update (ingest.ts touchIndexMeta); the export's own rows are the fallback
              videos: Number(meta.videos_total ?? meta.videos ?? 0).toLocaleString(lang),
              when: shortDate(meta.updated_at ?? meta.exported_at, lang),
            })}
          </p>
        )}
        <h2>{t('about.shortcuts')}</h2>
        <KeyList
          t={t}
          rows={[
            [['j', 'k'], 'keys.jk'],
            [['Enter'], 'keys.enter'],
            [['/'], 'keys.slash'],
            [['l'], 'keys.l'],
            [['Space'], 'keys.space'],
            [['?'], 'keys.help'],
          ]}
        />
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ legal (/privacy, /terms)

/** Date shown at the top of both legal pages; bump it whenever their text changes. */
export const LEGAL_UPDATED = '2026-12-05' // the Terms without the agent access while it is paused

const LEGAL_LINKS = {
  ytTerms: 'https://www.youtube.com/t/terms',
  googlePrivacy: 'https://policies.google.com/privacy',
  cfPrivacy: 'https://www.cloudflare.com/privacypolicy/',
  turnstilePrivacy: 'https://www.cloudflare.com/turnstile-privacy-policy/',
}


const ExtLink = ({ href, children }: { href: string; children?: Child }) => (
  <a href={href} rel="noopener noreferrer">
    {children}
  </a>
)


const LegalSection = ({ title, children }: { title: string; children?: Child }) => (
  <section>
    <h2>{title}</h2>
    {children}
  </section>
)

/** One titled section of About / Privacy / Terms: i18n `<key>.h` and the paragraphs `<key>.<p>`. `mail` names one more
 *  paragraph (or several) that needs the contact address ({email}); left out while CONTACT_EMAIL is empty. */
type Sec = { key: string; ps: string[]; mail?: string | string[] }

const mailLink = (email: string) => <a href={`mailto:${email}`}>{email}</a>

/** The sections in order; `{name}` placeholders become the matching link (an {email} only exists when the address is set).
 *  `after`: more content right after one paragraph, by its full key. */
const Sections = ({ t, list, links, after = {} }: { t: V['t']; list: Sec[]; links: Record<string, Child>; after?: Record<string, Child> }) => {
  const parts: Record<string, Child> = CONTACT_EMAIL ? { ...links, email: mailLink(CONTACT_EMAIL) } : links
  return (
    <>
      {list.map((s) => (
        <LegalSection title={t(`${s.key}.h`)}>
          {[...s.ps, ...(s.mail && CONTACT_EMAIL ? [s.mail].flat() : [])].map((k) => (
            <>
              <p>{rich(t(`${s.key}.${k}`), parts)}</p>
              {after[`${s.key}.${k}`]}
            </>
          ))}
        </LegalSection>
      ))}
    </>
  )
}


/** "Contact": who runs FashionTube (`operator`: the legal pages; OPERATOR_NAME), then "write to us at …" once the
 *  mailbox exists. Each line only when its constant is set, the section only when one of them is. */
const ContactSection = ({ t, operator = false }: { t: V['t']; operator?: boolean }) => {
  const who = operator && OPERATOR_NAME ? t('legal.operator', { operator: OPERATOR_NAME }) : ''
  if (!who && !CONTACT_EMAIL) return null
  return (
    <LegalSection title={t('legal.contact.h')}>
      {who && <p>{who}</p>}
      {CONTACT_EMAIL && <p>{rich(t('legal.contact.p'), { email: mailLink(CONTACT_EMAIL) })}</p>}
    </LegalSection>
  )
}

/** What the code does today (site/src: public/*.js browser storage, lib/behavior.ts, ai/guard.ts, access/limits.ts,
 *  lib/rate.ts per-minute counters, ai/provider.ts + web.ts, ai/router.ts caches, lib/edge-key.ts edge-cached answers,
 *  account/* for accounts, sign-in mail and synced lists). Change the text when the code changes, and LEGAL_UPDATED with it. */
const PRIVACY_SECTIONS: Sec[] = [
  { key: 'privacy.local', ps: ['p1', 'p2', 'p3', 'p4'] },
  { key: 'privacy.sent', ps: ['p1', 'p2'] },
  { key: 'privacy.account', ps: ['p1', 'p2', 'p3', 'p4'] },
  { key: 'privacy.ai', ps: ['p1', 'p2', 'p3', 'p4'] },
  { key: 'privacy.limits', ps: ['p1', 'p2', 'p3', 'p4'] },
  { key: 'privacy.stats', ps: ['p1', 'p2', 'p3'] },
  { key: 'privacy.agents', ps: ['p'] },
  { key: 'privacy.yt', ps: ['p1', 'p2'] },
  { key: 'privacy.others', ps: ['p'] },
  { key: 'privacy.host', ps: ['p', 'rum'] },
  { key: 'privacy.none', ps: ['p'] },
  { key: 'privacy.kids', ps: ['p'] },
  { key: 'privacy.eu', ps: ['p', 'basis', 'ai', 'complain'], mail: 'ask' },
  { key: 'privacy.clear', ps: ['p'] },
  { key: 'privacy.change', ps: ['p'] },
]

export const PrivacyPage = (
  p: V & {
  },
) => {
  const { t } = p
  const links = {
    yt_terms: <ExtLink href={LEGAL_LINKS.ytTerms}>{t('privacy.yt.terms')}</ExtLink>,
    g_privacy: <ExtLink href={LEGAL_LINKS.googlePrivacy}>{t('privacy.yt.privacy')}</ExtLink>,
    cf_privacy: <ExtLink href={LEGAL_LINKS.cfPrivacy}>{t('privacy.host.cf')}</ExtLink>,
    ts_privacy: <ExtLink href={LEGAL_LINKS.turnstilePrivacy}>{t('privacy.limits.ts')}</ExtLink>,
  }
  let sections = PRIVACY_SECTIONS
  let updated = LEGAL_UPDATED
  const after: Record<string, Child> = {}
  return (
    <div class="legal">
      <PageHead title={t('privacy.title')} meta={t('legal.updated', { date: updated })} />
      <div class="prose">
        <p>{t('privacy.intro')}</p>
        <Sections t={t} list={sections} links={links} after={after} />
        <ContactSection t={t} operator />
        <p class="muted">{t('privacy.marks')}</p>
        <p class="legal-links">{rich(t('legal.see_also'), { a: <a href="/terms">{t('nav.terms')}</a>, b: <a href="/about">{t('nav.about')}</a> })}</p>
      </div>
    </div>
  )
}

const TERMS_SECTIONS: Sec[] = [
  { key: 'terms.service', ps: ['p'] },
  { key: 'terms.youtube', ps: ['p'] },
  { key: 'terms.accounts', ps: ['p'] },
  { key: 'terms.ai', ps: ['p'] },
  { key: 'terms.fair', ps: ['p'] },
  { key: 'terms.api', ps: ['p'] },
  { key: 'terms.owners', ps: ['p'], mail: ['remove', 'copyright'] },
  { key: 'terms.asis', ps: ['p'] },
  { key: 'terms.change', ps: ['p'] },
  { key: 'terms.law', ps: ['p'] },
]

export const TermsPage = (
  p: V & {
    agents?: boolean
  },
) => {
  const { t } = p
  const links = {
    yt_terms: <ExtLink href={LEGAL_LINKS.ytTerms}>{t('privacy.yt.terms')}</ExtLink>,
    privacy: <a href="/privacy">{t('terms.privacy_link')}</a>,
    agents: <a href="/agents">fashiontube.org/agents</a>,
  }
  // agents off (AGENT_ACCESS): the intro without the access, and its section says it is paused (the rule against copying
  // the library in bulk stays, for the website)
  const AGENT_PS = ['terms.api.p']
  let sections = withoutAgents(TERMS_SECTIONS, p.agents, AGENT_PS)
  let updated = LEGAL_UPDATED
  const after: Record<string, Child> = {}
  return (
    <div class="legal">
      <PageHead title={t('terms.title')} meta={t('legal.updated', { date: updated })} />
      <div class="prose">
        <p>{t(noAgents(p.agents, 'terms.intro'))}</p>
        <Sections t={t} list={sections} links={links} after={after} />
        <ContactSection t={t} operator />
        <p>{rich(t('terms.privacy'), links)}</p>
        <p class="muted">{t('privacy.marks')}</p>
        <p class="legal-links">{rich(t('legal.see_also'), { a: <a href="/privacy">{t('nav.privacy')}</a>, b: <a href="/about">{t('nav.about')}</a> })}</p>
      </div>
    </div>
  )
}


export const NotFoundPage = ({ t }: V) => (
  <div class="notfound">
    <PageHead title={t('notfound.title')} meta={t('notfound.body')} />
    <p>
      <a class="btn" href="/">
        <Icon.chevLeft /> FashionTube
      </a>
    </p>
  </div>
)

/** The busy page (503: D1 refused the work, or the site's new searches of the minute are used up) and the limit page
 *  (429: this visitor's own minute is used up), in the 404 page's parts: what happened in one sentence, then "Try
 *  again" (`again`: this same address) and the way home. index.tsx waitPage renders them without reading D1 or KV. */
export const WaitPage = ({ t, kind, again }: Pick<V, 't'> & { kind: 'busy' | 'limit'; again: string }) => (
  <div class="notfound">
    <PageHead title={t(`wait.${kind}.title`)} meta={t(`wait.${kind}.body`)} />
    {/* the watch page's row of pill buttons (one line, the same height, wrapping when narrow) */}
    <p class="channel-line__actions">
      <a class="btn btn--primary" href={again} rel="nofollow">
        {t('wait.retry')}
      </a>
      <a class="btn" href="/">
        <Icon.chevLeft /> FashionTube
      </a>
    </p>
  </div>
)
