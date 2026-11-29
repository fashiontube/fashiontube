// /search: a composed results page. Sections in this order, each only when it has content:
//   answer      a question: the AI answer, mounted by public/search.js (window.FTAnswer from /ai.js) after the results
//               are painted; keywords: 2–3 "Ask" chips (links to /ask, opened in place by search.js); fewer than 3
//               videos: the first chip is drawn as the main offer (never opened without a tap)
//   entity      the library entity the whole query names: type, videos, leading formats, related names, its page
//   videos      the first rows, then the Shorts row, then the rest (src/search/logic.arrangeResults ordered them)
//   channels · related topics · "Turn this into a guide" · late semantic results ("More matches", search.js); a page
//               with no result and late ones on their way keeps its "Nothing in the library" line hidden until
//               search.js knows none came
// Phones read it in that order in one column; from 1200 px the entity card, channels, topics and the guide link
// stand in a side column (app.css .sr).
// Sort and filters (search/logic.ts SearchMode, ?sort= ?date= ?len=), plain links, so they work without JavaScript:
// Relevance | Newest at the end of the search bar's row, then one row of upload-date and length chips (a tap on the
// active one removes it).
import { type Channel, type Entity, SEARCH_FILTER_CAP, type VideoCard } from '../lib/db'
import { TIERS } from '../lib/format'
import type { RelatedEntity } from '../search/data'
import { hasFilter, SEARCH_DATES, SEARCH_LENS, type SearchLen, type SearchMode, searchHref } from '../search/logic'
import { AiSpark, AskRow, ChannelRow, Empty, EntityChips, Icon, PageHead, Pager, ScrollArrow, Section, Segmented, ShortsRow, TierTiles, type V, VideoGrid } from './components'

export type SearchView = {
  q: string
  tier?: string
  handle?: string
  page: number
  limit: number
  base: string
  /** sort and filters (the default: relevance, any time, any length) */
  mode: SearchMode
  /** set when the mode knows whether a next page exists (otherwise: a full page has one) */
  hasNext?: boolean
  /** a filtered search ranked only its best matches and page 1 is not full: say so */
  partial?: boolean
  videos: VideoCard[]
  shorts: VideoCard[]
  channels: Channel[]
  entity: Entity | null
  about: { formats: [string, number][]; related: RelatedEntity[] } | null
  topics: RelatedEntity[]
  /** the query reads as a question: the answer is mounted at once */
  question: boolean
  /** "Ask" chips (questions in the UI language) for a keyword query */
  asks: string[]
  /** fewer than 3 videos: the first chip is drawn as the main offer (it still waits for a tap) */
  thin: boolean
  /** the vector branch timed out: search.js asks /api/search/semantic for "More matches" */
  late: boolean
  covers: Record<string, string>
  tierCounts: Record<string, number>
}

/** Format label, or null for 'other' / unknown keys. */
const fmtName = (t: V['t'], fmt: string) => {
  const s = t(`ct.${fmt}`)
  return s.startsWith('ct.') || fmt === 'other' ? null : s
}
/** A UI string with the viewer's query in it, the query isolated (<bdi>): a Latin query ending in "?" stays whole
 *  inside an Arabic sentence. */
const WithQ = ({ t, k, q, vars }: { t: V['t']; k: string; q: string; vars?: Record<string, string | number> }) => {
  const [before, ...after] = t(k, { ...vars, q: '\u0000' }).split('\u0000')
  return (
    <>
      {before}
      <bdi>{q}</bdi>
      {after.join('')}
    </>
  )
}
const typeName = (t: V['t'], type: string) => {
  const s = t(`entity.${type}`)
  return s.startsWith('entity.') ? type : s
}

const Answer = ({ q, question, asks, thin, t }: Pick<SearchView, 'q' | 'question' | 'asks' | 'thin'> & Pick<V, 't'>) => {
  const ask = `/ask?q=${encodeURIComponent(q)}`
  if (question)
    return (
      <section class="sr-answer" id="search-answer" data-mode="auto" data-q={q} aria-label={t('search.answer')}>
        <div class="sr-answer__panel" data-answer-panel>
          <div class="answer-wait" aria-hidden="true">
            <span class="answer-wait__kicker">
              <AiSpark size={16} />
              {t('search.answer')}
            </span>
            <i></i>
            <i></i>
            <i></i>
          </div>
        </div>
        <p class="sr-answer__line" data-answer-line hidden>
          <span data-answer-msg>{t('search.answer_off')}</span>{' '}
          <a href={ask}>{t('search.ask_open')}</a>
        </p>
      </section>
    )
  if (!asks.length) return null
  return (
    <section class="sr-answer" id="search-answer" data-mode={thin ? 'thin' : 'chips'} data-q={q} aria-label={t('search.answer')}>
      <AskRow asks={asks} t={t} inline />
      <div class="sr-answer__panel" data-answer-panel hidden></div>
      <p class="sr-answer__line" data-answer-line hidden>
        <span data-answer-msg>{t('search.answer_off')}</span>{' '}
        <a href={ask} data-answer-open>
          {t('search.ask_open')}
        </a>
      </p>
    </section>
  )
}

const EntityCard = ({ e, about, lang, t }: V & { e: Entity; about: SearchView['about'] }) => {
  const href = `/e/${encodeURIComponent(e.slug)}`
  const formats = (about?.formats ?? []).map(([f]) => fmtName(t, f)).filter((x): x is string => !!x).slice(0, 3)
  return (
    <section class="ent-card" aria-labelledby="ent-card-title">
      <p class="ent-card__kicker">{typeName(t, e.type)}</p>
      <h2 class="ent-card__name" id="ent-card-title" dir="auto">
        <a href={href}>{e.name}</a>
      </h2>
      <p class="ent-card__meta">
        <span>{t('entity.videos', { n: e.count.toLocaleString(lang) })}</span>
        {formats.length > 0 && <span>{t('search.mostly', { list: formats.join(' · ') })}</span>}
      </p>
      {about && about.related.length > 0 && (
        <div class="ent-card__related">
          <h3 class="ent-card__label">{t('search.related_names')}</h3>
          <div class="chips chips--small">
            {about.related.map((r) => (
              <a class="chip chip--entity" href={`/e/${encodeURIComponent(r.slug)}`} data-bh-src="chip" data-bh-key={r.slug}>
                <span class="chip__name">{r.name}</span>
              </a>
            ))}
          </div>
        </div>
      )}
      <a class="btn btn--small ent-card__open" href={href}>
        {t('search.entity_open', { name: e.name })}
        <Icon.chevRight />
      </a>
    </section>
  )
}

const LEN_KEY: Record<Exclude<SearchLen, 'any'>, string> = { under4: 'search.len_under4', '4-20': 'search.len_4_20', over20: 'search.len_over20' }

/** A link to this search with one thing changed (page 1). */
const modeLink = (p: SearchView, n: Partial<SearchMode>) => searchHref({ q: p.q, tier: p.tier, handle: p.handle }, { ...p.mode, ...n })

/** Relevance | Newest, at the end of the search bar's row (beside the tier and channel fields; on phones beside
 *  "Filters"). */
const SortSwitch = ({ p }: { p: V & SearchView }) => (
  <div class="sr-sort">
    <Segmented
      items={[
        { href: modeLink(p, { sort: 'relevance' }), label: p.t('search.sort_relevance'), active: p.mode.sort === 'relevance' },
        { href: modeLink(p, { sort: 'new' }), label: p.t('search.sort_new'), active: p.mode.sort === 'new' },
      ]}
    />
  </div>
)

/** Upload date and length chips in one row (scrolling when it does not fit; a tap on the active chip removes it). */
const FilterChips = ({ p }: { p: V & SearchView }) => {
  const { t, mode: m } = p
  const Chip = ({ on, to, label }: { on: boolean; to: Partial<SearchMode>; label: string }) => (
    <a class={on ? 'chip is-active' : 'chip'} href={modeLink(p, to)} aria-current={on ? 'true' : undefined} aria-label={on ? t('search.filter_remove', { name: label }) : undefined}>
      {label}
      {on && <Icon.close />}
    </a>
  )
  return (
    <nav class="scroller sr-bar" aria-label={t('search.refine')} data-scroll>
      <ScrollArrow dir={-1} t={t} />
      <div class="sr-bar__track" data-scroll-track>
        {SEARCH_DATES.map((d) => (
          <Chip on={m.date === d} to={{ date: m.date === d ? 'any' : d }} label={t(`search.date_${d}`)} />
        ))}
        <span class="ent-formats__sep" aria-hidden="true"></span>
        {SEARCH_LENS.map((l) => (
          <Chip on={m.len === l} to={{ len: m.len === l ? 'any' : l }} label={t(LEN_KEY[l])} />
        ))}
      </div>
      <ScrollArrow dir={1} t={t} />
    </nav>
  )
}

/** The sort and filters as hidden fields: the tier / channel forms keep them. */
const ModeFields = ({ m }: { m: SearchMode }) => (
  <>
    {m.sort !== 'relevance' && <input type="hidden" name="sort" value={m.sort} />}
    {m.date !== 'any' && <input type="hidden" name="date" value={m.date} />}
    {m.len !== 'any' && <input type="hidden" name="len" value={m.len} />}
  </>
)

const GuideCta = ({ q, t }: { q: string; t: V['t'] }) => (
  <a class="guide-cta" href={`/guides/play?q=${encodeURIComponent(q)}`}>
    <span class="guide-cta__icon">
      <Icon.guides size={22} />
    </span>
    <span class="guide-cta__text">
      <span class="guide-cta__title">{t('search.guide_title')}</span>
      <span class="guide-cta__lede">
        <WithQ t={t} k="search.guide_lede" q={q} />
      </span>
    </span>
    <Icon.chevRight />
  </a>
)

export const SearchPage = (p: V & SearchView) => {
  const { t, lang, q } = p
  // Shorts are a row after the first long results (long videos lead; page 1 only)
  const SHORTS_AFTER = 3
  const offset = (p.page - 1) * p.limit
  const first = p.page === 1 ? p.videos.slice(0, SHORTS_AFTER) : p.videos
  const rest = p.page === 1 ? p.videos.slice(SHORTS_AFTER) : []
  const nFilters = (p.tier ? 1 : 0) + (p.handle ? 1 : 0)
  const TierSelect = ({ id }: { id: string }) => (
    <select class="input" id={id} name="tier" aria-label={t('search.all_tiers')}>
      <option value="">{t('search.all_tiers')}</option>
      {TIERS.map((x) => (
        <option value={x} selected={x === p.tier}>
          {x} · {t(`tier.short.${x}`)}
        </option>
      ))}
    </select>
  )
  // two columns on wide screens only when there is more than the guide link to put beside the results
  const side = p.page === 1 && !!(p.entity || p.channels.length > 0 || p.topics.length > 0)
  return (
    <div class="search-page">
      <PageHead title={q ? <WithQ t={t} k="search.results_for" q={q} /> : t('search.title')} />
      {/* the header field is the search box on every page; this form only carries q + the filters */}
      <form class="search-bar" action="/search" method="get" role="search" aria-label={t('search.refine')}>
        <input type="hidden" name="q" value={q} />
        <ModeFields m={p.mode} />
        <span class="search-bar__filters">
          <TierSelect id="search-tier" />
          <input class="input" type="text" name="channel" value={p.handle ?? ''} placeholder="@handle" aria-label={t('search.channel')} autocomplete="off" autocapitalize="off" spellcheck={false} dir="ltr" />
          <button class="btn" type="submit">
            {t('nav.search')}
          </button>
        </span>
        <button class={nFilters ? 'btn search-bar__sheet-btn is-on' : 'btn search-bar__sheet-btn'} type="button" data-sheet-open="filter-sheet" aria-haspopup="dialog">
          <Icon.sliders />
          {t('search.filters')}
          {nFilters > 0 && <span class="count-badge">{nFilters}</span>}
        </button>
        {q && <SortSwitch p={p} />}
      </form>
      <dialog id="filter-sheet" class="sheet glass glass--sheet" aria-labelledby="filter-sheet-title">
        <div class="sheet__head">
          <span class="sheet__grabber" aria-hidden="true"></span>
          <h2 class="sheet__title" id="filter-sheet-title">
            {t('search.filters')}
          </h2>
          <form method="dialog">
            <button class="icon-btn sheet__close" type="submit" aria-label={t('nav.close')}>
              <Icon.close />
            </button>
          </form>
        </div>
        <form class="sheet-form" action="/search" method="get">
          <input type="hidden" name="q" value={q} />
          <ModeFields m={p.mode} />
          <label class="sheet-form__label" for="sheet-tier">
            {t('search.all_tiers')}
          </label>
          <TierSelect id="sheet-tier" />
          <label class="sheet-form__label" for="sheet-channel">
            {t('search.channel')}
          </label>
          <input class="input" id="sheet-channel" type="text" name="channel" value={p.handle ?? ''} placeholder="@handle" autocomplete="off" autocapitalize="off" spellcheck={false} dir="ltr" />
          <div class="sheet-form__actions">
            <a class="btn" href={q ? `/search?q=${encodeURIComponent(q)}` : '/search'}>
              {t('search.reset')}
            </a>
            <button class="btn btn--primary" type="submit">
              {t('search.apply')}
            </button>
          </div>
        </form>
      </dialog>
      {q && <FilterChips p={p} />}
      {!q && (
        <Section title={t('search.browse')} lede={t('search.prompt')} href="/browse" more={t('nav.browse_az')}>
          <TierTiles covers={p.covers} counts={p.tierCounts} t={t} />
        </Section>
      )}
      {q && (
        <div class={side ? 'sr sr--side' : 'sr'}>
          <div class="sr-main">
            {p.page === 1 && <Answer q={q} question={p.question} asks={p.asks} thin={p.thin} t={t} />}
            {/* an empty page with a date or length filter says it in its own empty state below; one with a tier only here */}
            {p.partial && (p.videos.length > 0 || !hasFilter(p.mode)) && <p class="sr-note">{t('search.filter_partial', { n: SEARCH_FILTER_CAP.toLocaleString(lang) })}</p>}
            {first.length > 0 && (
              <section class="sr-videos sr-videos--first" aria-labelledby="sr-videos-title">
                {/* the results' heading, for the outline (the cards' titles are h3) */}
                <h2 class="visually-hidden" id="sr-videos-title">
                  {t('search.videos')}
                </h2>
                <div data-bh-src="search" data-bh-key={q} data-bh-offset={offset}>
                  <VideoGrid videos={first} lang={lang} t={t} list lead />
                </div>
              </section>
            )}
            {p.shorts.length > 0 && (
              <section class="search-shorts sr-shorts" aria-labelledby="search-shorts-title">
                <h2 class="section__title search-shorts__title" id="search-shorts-title">
                  <Icon.shorts size={22} />
                  {t('nav.shorts')}
                </h2>
                <ShortsRow videos={p.shorts} lang={lang} t={t} bh={{ src: 'search', key: q }} />
              </section>
            )}
            {rest.length > 0 && (
              <section class="sr-videos sr-videos--rest">
                {/* a heading, not a label: two regions both named "Videos" could not be told apart */}
                <h2 class="visually-hidden">{t('search.videos')}</h2>
                <div data-bh-src="search" data-bh-key={q} data-bh-offset={offset + SHORTS_AFTER}>
                  <VideoGrid videos={rest} lang={lang} t={t} list />
                </div>
              </section>
            )}
            {!p.videos.length && hasFilter(p.mode) ? (
              <div class="sr-empty sr-empty--filter">
                <Empty>
                  <WithQ t={t} k="search.filter_empty" q={q} />
                  {p.partial && <> {t('search.filter_partial', { n: SEARCH_FILTER_CAP.toLocaleString(lang) })}</>}
                </Empty>
                <a class="btn sr-empty__clear" href={searchHref({ q, tier: p.tier, handle: p.handle }, { ...p.mode, date: 'any', len: 'any' })}>
                  {t('search.filter_clear')}
                </a>
              </div>
            ) : (
              !p.videos.length &&
              !p.shorts.length && (
                // with late results on their way (p.late) the line waits for them: search.js shows it only when none
                // came, so "Nothing in the library" never stands above "More matches"
                <div class="sr-empty" hidden={p.late} data-late-empty={p.late ? '' : undefined}>
                  <Empty>
                    <WithQ t={t} k="search.empty" q={q} />
                  </Empty>
                </div>
              )
            )}
            {p.late && (
              <section class="sr-late" id="search-late" data-q={q} data-tier={p.tier ?? ''} data-handle={p.handle ?? ''} aria-labelledby="search-late-title" hidden>
                <h2 class="section__title" id="search-late-title">
                  {t('search.more_matches')}
                </h2>
                <p class="section__lede">{t('search.more_matches_lede')}</p>
                <div data-bh-src="search" data-bh-key={q} data-bh-offset={offset + p.videos.length} data-late-list></div>
              </section>
            )}
            <div class="sr-pager">
              <Pager base={p.base} page={p.page} hasNext={p.hasNext ?? p.videos.length === p.limit} t={t} order={p.mode.sort === 'new' ? 'date' : 'rank'} />
            </div>
          </div>
          {p.page === 1 && (
            <div class="sr-side">
              {p.entity && <EntityCard e={p.entity} about={p.about} lang={lang} t={t} />}
              {p.channels.length > 0 && (
                <section class="sr-channels" aria-labelledby="sr-channels-title">
                  <h2 class="sr-side__title" id="sr-channels-title">
                    {t('search.channels')}
                  </h2>
                  <div class="channel-list channel-list--inline">
                    {p.channels.slice(0, 5).map((ch) => (
                      <ChannelRow ch={ch} lang={lang} t={t} />
                    ))}
                  </div>
                </section>
              )}
              {p.topics.length > 0 && (
                <section class="sr-topics" aria-labelledby="sr-topics-title">
                  <h2 class="sr-side__title" id="sr-topics-title">
                    {t('search.topics')}
                  </h2>
                  <EntityChips entities={p.topics} t={t} />
                </section>
              )}
              {p.videos.length > 0 && <GuideCta q={q} t={t} />}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
