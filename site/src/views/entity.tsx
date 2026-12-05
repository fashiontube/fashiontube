// /e/:slug: one page per name (house, designer, person, style, technique, season …).
//   header    kicker (the name's types), name, videos; one action row: the guides for it (houses and designers:
//             "Where to start" and "Season board"; other names: "Where to start"); "Ask about <name>" with the page's
//             three questions as Ask chips, answered in place (AI_PAGE_ASK, components.tsx PageAskRow; off: a menu of
//             the questions that link to /ask, as before 2026-12-04); one "Related" row (co-occurring designers, houses,
//             people, seasons; src/search/data.entityPage)
//   controls  one row: All, the name's types (a designer who is also a house), the formats its videos have; Top | Newest
//             at its end
//   videos    first row, then a Shorts row, then the rest. Top = round-robin over formats (runway, review,
//             documentary, interview …), about it first, clips under 60 s last; Newest = newest first
//             (src/search/logic.orderEntityCands).
import type { Entity } from '../lib/db'
import { previewText } from '../lib/format'
import type { EntityPageData, RelatedEntity } from '../search/data'
import type { EntitySort } from '../search/logic'
import { AiSpark, Empty, Icon, PageAskRow, Pager, ScrollArrow, Section, Segmented, ShortsRow, type V, VideoGrid } from './components'

/** entities.facets (export_d1.py Ent.facets): {"t": {type: videos}, "r": {role: videos}}; null = one type, no roles. */
export function readFacets(e: Entity): { types: [string, number][]; roles: [string, number][] } {
  try {
    const f = e.facets ? (JSON.parse(e.facets) as { t?: Record<string, number>; r?: Record<string, number> }) : {}
    const types = Object.entries(f.t ?? {}).filter(([, n]) => typeof n === 'number' && n > 0)
    return { types: types.length ? types : [[e.type, e.count]], roles: Object.entries(f.r ?? {}).filter(([r]) => r !== 'other') }
  } catch {
    return { types: [[e.type, e.count]], roles: [] }
  }
}

/** "Ask about <name>": one control that opens the questions (links to /ask?q=), so the header keeps one action row.
 *  A <details> disclosure (works without JavaScript; app.js closes it on Escape or a click outside). */
const AskMenu = ({ asks, name, t, fallback }: { asks: string[]; name: string; t: V['t']; fallback?: boolean }) => (
  <details class="ask-menu" data-pop data-page-ask-fallback={fallback ? '' : undefined}>
    {/* the name for screen readers at every width: phones hide the long label and show "Ask" (aria-hidden) */}
    <summary class="btn ask-menu__btn" aria-label={t('entity.ask_about', { name })}>
      <AiSpark size={17} />
      <span class="ask-menu__long">{t('entity.ask_about', { name })}</span>
      <span class="ask-menu__short" aria-hidden="true">
        {t('search.ask_label')}
      </span>
    </summary>
    <ul class="ask-menu__panel">
      {asks.map((a) => (
        <li>
          <a class="ask-menu__item" href={`/ask?q=${encodeURIComponent(a)}`}>
            {a}
          </a>
        </li>
      ))}
    </ul>
  </details>
)

export type EntityGuides = { start?: string; board?: string }

/** The name page's meta description, from what the page shows: "House: Chanel · 8,123 videos · Karl Lagerfeld,
 *  Virginie Viard, …" (its real types, the count, the first related names). */
/** The types a name really has (a designer who is also a house), as the page offers them: stray tags (Prada as
 *  "reference" 11 times) are left out. ?type= is read only when it is one of these (index.tsx). */
export const pageTypes = (e: Entity) => readFacets(e).types.filter(([x, k], i) => i === 0 || x === e.type || (k >= 20 && k >= e.count * 0.03))

export function entityDescription(e: Entity, data: Pick<EntityPageData, 'related'>, t: V['t'], lang: V['lang']): string | undefined {
  const name = (x: string) => {
    const s = t(`entity.${x}`)
    return s.startsWith('entity.') ? x : s
  }
  const types = pageTypes(e)
  const kinds = types.map(([x]) => name(x)).slice(0, 3).join(' · ')
  const related = data.related.slice(0, 6).map((r) => r.name).join(', ')
  const text = [`${kinds ? `${kinds}: ` : ''}${e.name}`, t('entity.videos', { n: e.count.toLocaleString(lang) }), related].filter(Boolean).join(' · ')
  return previewText(text, 170)
}

export const EntityPage = (
  p: V & {
    e: Entity
    type?: string
    fmt?: string
    sort: EntitySort
    data: EntityPageData
    page: number
    limit: number
    asks: string[]
    guides: EntityGuides
    /** the page's own questions in its head (AI_PAGE_ASK on or in preview): they replace the menu */
    pageAsk?: { gate: 'on' | 'preview'; qs: { id: string; q: string }[] }
  },
) => {
  const { t, lang, e, data } = p
  const facets = readFacets(e)
  const types = pageTypes(e)
  const base = `/e/${encodeURIComponent(e.slug)}`
  const typeName = (x: string) => {
    const s = t(`entity.${x}`)
    return s.startsWith('entity.') ? x : s
  }
  // what the name itself is (its types); not the roles it is tagged with in videos ("model" under Chanel is a role
  // people play in its videos, not what Chanel is)
  const kicker = types.map(([x]) => typeName(x)).slice(0, 3).join(' · ')
  const n = p.type ? (types.find(([x]) => x === p.type)?.[1] ?? 0) : e.count
  const url = (o: { type?: string; fmt?: string; sort?: EntitySort }) => {
    const sp = new URLSearchParams()
    if (o.type) sp.set('type', o.type)
    if (o.fmt) sp.set('fmt', o.fmt)
    if (o.sort && o.sort !== 'top') sp.set('sort', o.sort)
    const s = sp.toString()
    return s ? `${base}?${s}` : base
  }
  const cur = { type: p.type, fmt: p.fmt, sort: p.sort }
  const fmtLabel = (f: string) => {
    const s = t(`ct.${f}`)
    return s.startsWith('ct.') ? f : s
  }
  const formats = data.formats.filter(([, k]) => k >= 2).slice(0, 8)
  const SHORTS_AFTER = 3
  const first = p.page === 1 && data.shorts.length ? data.videos.slice(0, SHORTS_AFTER) : data.videos
  const rest = p.page === 1 && data.shorts.length ? data.videos.slice(SHORTS_AFTER) : []
  const RelChip = ({ r }: { r: RelatedEntity }) => (
    <a class="chip chip--entity" href={`/e/${encodeURIComponent(r.slug)}`} data-bh-src="chip" data-bh-key={r.slug}>
      <span class="chip__name">{r.name}</span>
    </a>
  )
  const related = data.related.slice(0, 10)
  const typeChips = types.length > 1 ? types.slice(0, 4) : []
  return (
    <div class="entity-page">
      <header class="ent-head page-head">
        {kicker && <p class="page-head__kicker">{kicker}</p>}
        <h1 class="page-head__title" dir="auto">
          {e.name}
        </h1>
        <p class="page-head__meta">{t('entity.videos', { n: n.toLocaleString(lang) })}</p>
        {/* the menu stays where the row is not shown to everyone: off, or "preview" (app.js removes it for the preview) */}
        {(p.guides.start || p.guides.board || (p.asks.length > 0 && p.pageAsk?.gate !== 'on')) && (
          <div class="ent-actions">
            {p.guides.start && (
              <a class="btn btn--primary" href={p.guides.start}>
                <Icon.path size={18} />
                {t('entity.guide_start')}
              </a>
            )}
            {p.guides.board && (
              <a class="btn" href={p.guides.board}>
                <Icon.board size={18} />
                {t('entity.guide_board')}
              </a>
            )}
            {p.asks.length > 0 && p.pageAsk?.gate !== 'on' && <AskMenu asks={p.asks} name={e.name} t={t} fallback={!!p.pageAsk} />}
          </div>
        )}
        {p.pageAsk && <PageAskRow kind="entity" label={t('entity.ask_about', { name: e.name })} qs={p.pageAsk.qs} gate={p.pageAsk.gate} t={t} />}
        {related.length > 0 && (
          <div class="ent-related">
            <h2 class="ent-related__label">{t('search.related_names')}</h2>
            <div class="ent-related__chips">
              {related.map((r) => (
                <RelChip r={r} />
              ))}
            </div>
          </div>
        )}
      </header>
      <div class="ent-bar">
        {formats.length > 1 || typeChips.length ? (
          <nav class="scroller ent-formats" aria-label={t('entity.formats')} data-scroll>
            <ScrollArrow dir={-1} t={t} />
            <div class="ent-formats__track" data-scroll-track>
              <a class={!p.fmt && !p.type ? 'chip is-active' : 'chip'} href={url({ sort: p.sort })} aria-current={!p.fmt && !p.type ? 'true' : undefined}>
                {t('nav.all')}
              </a>
              {typeChips.map(([x]) => (
                <a class={p.type === x ? 'chip is-active' : 'chip'} href={url({ ...cur, type: x, fmt: undefined })} aria-current={p.type === x ? 'true' : undefined}>
                  {typeName(x)}
                </a>
              ))}
              {typeChips.length > 0 && formats.length > 1 && <span class="ent-formats__sep" aria-hidden="true"></span>}
              {formats.length > 1 &&
                formats.map(([f, k]) => (
                  <a class={p.fmt === f ? 'chip is-active' : 'chip'} href={url({ ...cur, fmt: p.fmt === f ? undefined : f })} aria-current={p.fmt === f ? 'true' : undefined}>
                    {fmtLabel(f)}
                    <span class="chip__count">{k.toLocaleString(lang)}</span>
                  </a>
                ))}
            </div>
            <ScrollArrow dir={1} t={t} />
          </nav>
        ) : (
          <span />
        )}
        <Segmented
          items={[
            { href: url({ ...cur, sort: 'top' }), label: t('entity.sort_top'), active: p.sort === 'top' },
            { href: url({ ...cur, sort: 'new' }), label: t('entity.sort_new'), active: p.sort === 'new' },
          ]}
        />
      </div>
      <div data-bh-src="entity" data-bh-key={e.slug}>
        {first.length ? <VideoGrid videos={first} lang={lang} t={t} lead /> : <Empty>{t('home.empty')}</Empty>}
      </div>
      {p.page === 1 && data.shorts.length > 0 && (
        <Section title={t('nav.shorts')} id="entity-shorts">
          <ShortsRow videos={data.shorts} lang={lang} t={t} bh={{ src: 'entity', key: e.slug }} />
        </Section>
      )}
      {rest.length > 0 && (
        <div data-bh-src="entity" data-bh-key={e.slug}>
          <VideoGrid videos={rest} lang={lang} t={t} />
        </div>
      )}
      <Pager base={url(cur)} page={p.page} hasNext={data.hasNext} t={t} order={p.sort === 'new' ? 'date' : 'rank'} />
    </div>
  )
}
