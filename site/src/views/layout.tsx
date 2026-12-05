import type { Child } from 'hono/jsx'
import { REPO_URL } from '../lib/contact'
import { raw } from 'hono/html'
import { LANGS, WITH_STRINGS, dictFor, htmlLang, type Lang, type T } from '../i18n'
import { jsonForScript } from '../lib/format'
import { canonicalUrl, jsonLdText, type ShareImage } from '../lib/seo'
import { Icon, rich, TIERS_AZ } from './components'
import { type FloatCtx, type Gate, pageAsks, peekIndex } from '../ai/entry'

export const ASSET_VERSION = '51'
/** The logo files (public/brand/*, public/favicon.svg) are cached for a week under their own names, so their URLs
 *  carry this version: a new logo reaches everyone at once. Keep it in step with the two `content: url()` lines in
 *  public/app.css (.brand__logo) and the icon URLs in public/manifest.webmanifest. */
export const BRAND_VERSION = '3'
export const brandAsset = (p: string) => `${p}?v=${BRAND_VERSION}`
/** The answer styles, linked in the head of pages that show answers at load (ask, guides) so nothing paints unstyled.
 *  The search and watch pages load them from ai.js (ensureCss) when an answer is shown. Keep the version in step with
 *  ensureCss() in public/ai.js, which skips its own link when it finds data-ai-css. */
export const AI_CSS_HREF = '/ai.css?v=16'
const asset = (p: string) => `${p}?v=${ASSET_VERSION}`

/** The modules app.js imports (public/app.js head). Keep in step with its import lines. */
const MODULE_PRELOADS = ['/state.js', '/i18n.js', '/beacon.js']

/** UI strings the client modules need (prefix match). */
const CLIENT_PREFIXES = ['video.', 'local.', 'time.', 'keys.', 'nav.', 'live.', 'search.', 'shorts.']

/** Which brand files exist in public/brand (checked once per isolate; assets are fixed per deploy). */
export type Brand = { logo: boolean; logoDark: boolean }

export type LayoutProps = {
  lang: Lang
  dir: 'ltr' | 'rtl'
  t: T
  title?: string
  description?: string
  docTitle?: string // the whole <title> when it is not "<title> · FashionTube" (home)
  image?: ShareImage // link-preview image, absolute URL with its size (a video's thumbnail); default /brand/share.png
  ogType?: string // og:type (video pages: video.other); default website
  canonical?: string | false // default: lib/seo.ts canonicalUrl(origin, here); false = none (error pages)
  jsonLd?: object[] // schema.org nodes for one JSON-LD graph in the head (lib/seo.ts)
  /** the page's main picture (search: the first result; watch: the poster), fetched from the head first; with the
   *  srcset and sizes of its <img> when it has them, so the file preloaded is the one the picture takes */
  preload?: string | { href: string; srcset: string; sizes: string }
  origin?: string // scheme + host of this request: link previews need absolute URLs
  page: string // body[data-page]; also marks the active nav item
  nav?: string // active nav item when it differs from page (tier P -> runway)
  q?: string
  fixture?: boolean
  brand?: Brand
  railCollapsed?: boolean // remembered choice (cookie), desktop only
  here?: string // path + query of this request: the language links keep it
  scripts?: string[] // extra module scripts in /public
  accounts?: boolean // accounts are open (account/session.ts accountsOpen): show the entries to /account
  askFloat?: Gate // AI_FLOAT (ai/entry.ts): the round Ask button ("preview": shown by public/app.js only with the cookie)
  askRing?: Gate // AI_FLOAT_RING (ai/entry.ts): the living ring around it and its label (public/ask-ring.js); "off" = the plain button
  ask?: FloatCtx // the button's questions about where the visitor is; default: the season, the week, fashion history
  /** AGENT_ACCESS (access/switch.ts); false = body[data-agents=off]: the AI-limit card (public/ai-limit.js) leaves out its
   *  row to /agents. Default (undefined) = on: the markup as before. */
  agents?: boolean
  head?: Child
  children?: Child
}

type NavItem = { key: string; href: string; label: string; icon: () => Child }
const primaryNav = (t: T): NavItem[] => [
  { key: 'home', href: '/', label: t('nav.home'), icon: Icon.home },
  { key: 'runway', href: '/t/P', label: t('nav.runway'), icon: Icon.runway },
  { key: 'guides', href: '/guides', label: t('nav.guides'), icon: () => <Icon.guides /> },
  { key: 'shorts', href: '/shorts', label: t('nav.shorts'), icon: Icon.shorts },
  { key: 'live', href: '/live', label: t('nav.live'), icon: Icon.live },
  { key: 'foryou', href: '/foryou', label: t('nav.foryou'), icon: Icon.foryou },
  { key: 'later', href: '/later', label: t('nav.later'), icon: Icon.later },
  { key: 'history', href: '/history', label: t('nav.history'), icon: Icon.history },
]

/** The languages that have their own strings (WITH_STRINGS, all eleven), in switcher order. */
const LANG_CHOICES = WITH_STRINGS.map((code) => ({ code, label: LANGS.find((l) => l.code === code)?.label ?? code }))
/** The current URL with ?lang=<code>: a plain link, so switching works without JavaScript (the server keeps the cookie). */
export const langHref = (here: string, code: string) => {
  const u = new URL(here || '/', 'https://fashiontube.org')
  u.searchParams.set('lang', code)
  return u.pathname + u.search
}

/** Header language switcher: a round translate button that opens a small menu (a <details> disclosure of links, so
 *  it works without JavaScript; app.js adds Escape, outside click, arrow keys and focus). */
const LangMenu = ({ lang, t, here }: { lang: Lang; t: T; here: string }) => {
  const current = LANGS.find((l) => l.code === lang)?.label ?? lang
  return (
    <details class="lang-menu" data-lang-menu>
      <summary class="icon-btn lang-menu__btn" aria-label={t('nav.language_now', { name: current })} title={t('nav.language')}>
        <Icon.translate />
      </summary>
      <ul class="lang-menu__panel" aria-label={t('nav.language')}>
        {LANG_CHOICES.map((l) => (
          <li>
            <a class="lang-menu__item" href={langHref(here, l.code)} hreflang={htmlLang(l.code)} lang={htmlLang(l.code)} data-lang={l.code} aria-current={l.code === lang ? 'true' : undefined}>
              <span>{l.label}</span>
              {l.code === lang && <Icon.check />}
            </a>
          </li>
        ))}
      </ul>
    </details>
  )
}

/** The Ask button's sparkle: one large and two small stars as separate boxes, so each can twinkle on the compositor
 *  (transform and opacity), slightly out of phase. Stroked with the AI gradient (#ai-grad, defined once in Layout). */
const STAR_PATHS = [
  'M10 4.5c.5 3.6 2 5.1 5.5 5.6-3.5.5-5 2-5.5 5.6-.5-3.6-2-5.1-5.5-5.6 3.5-.5 5-2 5.5-5.6Z',
  'M17.5 3.5c.2 1.3.8 1.9 2 2-1.2.2-1.8.8-2 2-.2-1.2-.8-1.8-2-2 1.2-.1 1.8-.7 2-2Z',
  'M17 14.5c.2 1.4.9 2.1 2.3 2.3-1.4.2-2.1.9-2.3 2.3-.2-1.4-.9-2.1-2.3-2.3 1.4-.2 2.1-.9 2.3-2.3Z',
]
export const AskSparkle = () => (
  <span class="ask-spark" aria-hidden="true">
    {STAR_PATHS.map((d, i) => (
      <svg class={`ask-spark__star ask-spark__star--${i}`} viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="url(#ai-grad)" stroke-width="1.8" stroke-linejoin="round">
        <path d={d} />
      </svg>
    ))}
  </span>
)
/** The warm-to-violet gradient of the AI ring, for SVG strokes (stop colours come from CSS variables, per theme). */
const AiDefs = () => (
  <svg class="ai-defs" width="0" height="0" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="ai-grad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" class="ai-grad__a" />
        <stop offset="0.55" class="ai-grad__b" />
        <stop offset="1" class="ai-grad__c" />
      </linearGradient>
    </defs>
  </svg>
)

/** Logo lockup (550 × 100: the Organza mark and the wordmark; docs/DESIGN.md, Brand) at --logo-h. One file is
 *  downloaded: the dark one comes from a <picture> source for the dark colour scheme (a hidden second <img> would be
 *  downloaded too); app.css swaps it by `content` under [data-theme]. */
const Brandmark = ({ brand }: { brand?: Brand }) =>
  brand?.logo ? (
    <picture>
      {brand.logoDark && <source srcset={brandAsset('/brand/logo-dark.svg')} media="(prefers-color-scheme: dark)" />}
      <img class="brand__logo" src={brandAsset('/brand/logo.svg')} alt="FashionTube" width="154" height="28" />
    </picture>
  ) : (
    <span class="brand__word">FashionTube</span>
  )

export const Header = ({ t, lang, q, title, brand, here, accounts }: Pick<LayoutProps, 't' | 'lang' | 'q' | 'title' | 'brand' | 'here' | 'accounts'>) => (
  <header class="appbar glass glass--bar" id="appbar">
    <div class="appbar__row">
      <div class="appbar__start">
        {/* The Home Screen app has no browser back button: this one shows only there (app.css, Home Screen app), on every
            page but home. app.js goes back in history when the visitor came from one of our pages; else the link goes
            home. */}
        <a class="icon-btn appbar__back" href="/" data-back aria-label={t('nav.back')} title={t('nav.back')}>
          <Icon.chevLeft />
        </a>
        <button class="icon-btn appbar__menu" type="button" data-rail-toggle aria-label={t('nav.menu')} aria-controls="rail" aria-expanded="false">
          <Icon.menu />
        </button>
        <a class="brand" href="/" aria-label="FashionTube">
          <Brandmark brand={brand} />
        </a>
      </div>
      {title && (
        <span class="appbar__title" aria-hidden="true">
          {title}
        </span>
      )}
      {/* Search or ask (YouTube's pattern): Enter searches; the sparkle button sends the same text to /ask.
          The hidden first submit button is the form's default button, so Enter never goes to /ask.
          .ai-ring: the gradient flowing along the outline; .ask-hint: rotating example questions drawn over the empty
          field by app.js (aria-hidden; the real placeholder stays for screen readers and without JavaScript). */}
      <form class="search-form" action="/search" method="get" role="search">
        <span class="ai-ring" aria-hidden="true"></span>
        <span class="search-form__icon">
          <Icon.search size={20} />
        </span>
        <span class="search-form__field">
          <input
            id="search-input"
            class="search-form__input"
            type="search"
            name="q"
            value={q ?? ''}
            placeholder={t('nav.search_placeholder')}
            aria-label={t('nav.search_placeholder')}
            autocomplete="off"
            enterkeyhint="search"
            maxlength={500}
          />
          <span class="ask-hint" aria-hidden="true"></span>
        </span>
        <button class="search-form__submit visually-hidden" type="submit" tabindex={-1}>
          {t('nav.search')}
        </button>
        {/* "/" focuses the field; while it is focused and empty, Tab takes the example shown (app.js) */}
        <kbd class="search-form__kbd" aria-hidden="true">
          <span class="search-form__kbd-slash">/</span>
          <span class="search-form__kbd-tab">Tab</span>
        </kbd>
        <button class="search-form__ask ask-btn" type="submit" formaction="/ask" title={t('nav.ask_hint')}>
          <span class="ask-btn__sheen" aria-hidden="true"></span>
          <AskSparkle />
          <span class="search-form__ask-label">{t('nav.ask')}</span>
          <span class="search-form__ask-short" aria-hidden="true">
            {t('nav.ask_short')}
          </span>
        </button>
      </form>
      <div class="header-tools">
        <LangMenu lang={lang} t={t} here={here ?? '/'} />
        <button class="icon-btn" type="button" data-help-open aria-label={t('nav.help')} title={t('nav.help')}>
          <Icon.help />
        </button>
        {/* The same for everyone (pages are edge-cached): /account.js marks it signed in from the browser's own note, in
            the same 40 px box, so nothing moves. Phones reach /account from the More tab. */}
        {accounts && (
          <a class="icon-btn acct-btn" href="/account" data-acct-btn aria-label={t('nav.account')} title={t('nav.account')} data-label-in={t('nav.account_in')}>
            <Icon.account />
            <span class="acct-btn__initial" aria-hidden="true"></span>
          </a>
        )}
      </div>
    </div>
  </header>
)

/** Desktop / tablet left rail. Solid (not glass): it sits beside the content, not over it. */
export const Rail = ({ t, active }: { t: T; active: string }) => (
  <nav class="rail" id="rail" aria-label={t('nav.main')}>
    <div class="rail__group rail__group--primary">
      {primaryNav(t).map((n) => (
        <a class={n.key === active ? 'rail__item is-active' : 'rail__item'} href={n.href} aria-current={n.key === active ? 'page' : undefined}>
          {n.icon()}
          <span class="rail__label">{n.label}</span>
        </a>
      ))}
    </div>
    <div class="rail__group rail__group--tiers">
      <h2 class="rail__heading">
        <a href="/browse">{t('nav.browse_az')}</a>
      </h2>
      {TIERS_AZ.map((x) => (
        <a class={`tier:${x}` === active ? 'rail__item rail__item--tier is-active' : 'rail__item rail__item--tier'} href={`/t/${x}`}>
          <span class="rail__letter" aria-hidden="true">
            {x}
          </span>
          <span class="rail__label">{t(`tier.short.${x}`)}</span>
        </a>
      ))}
    </div>
    <div class="rail__group rail__group--end">
      <a class={active === 'about' ? 'rail__item is-active' : 'rail__item'} href="/about" aria-current={active === 'about' ? 'page' : undefined}>
        <Icon.info />
        <span class="rail__label">{t('nav.about')}</span>
      </a>
    </div>
  </nav>
)

/** Phone bottom tab bar: floating glass capsule (iOS 26). */
export const TabBar = ({ t, active }: { t: T; active: string }) => {
  const tabs = [
    { key: 'home', href: '/', label: t('nav.home'), icon: Icon.home },
    { key: 'foryou', href: '/foryou', label: t('nav.foryou'), icon: Icon.foryou },
    { key: 'later', href: '/later', label: t('nav.later'), icon: Icon.later },
    { key: 'search', href: '/search', label: t('nav.search'), icon: Icon.search },
  ]
  const morePages = ['browse', 'history', 'about', 'runway', 'live', 'shorts', 'guides', 'account']
  const moreActive = morePages.includes(active) || active.startsWith('tier:')
  return (
    <nav class="tabbar glass glass--tab" aria-label={t('nav.tabs')}>
      {tabs.map((x) => (
        <a class={x.key === active ? 'tabbar__item is-active' : 'tabbar__item'} href={x.href} aria-current={x.key === active ? 'page' : undefined}>
          {x.icon()}
          <span class="tabbar__label">{x.label}</span>
        </a>
      ))}
      <a class={moreActive ? 'tabbar__item is-active' : 'tabbar__item'} href="/browse" aria-current={active === 'browse' ? 'page' : undefined}>
        <Icon.more />
        <span class="tabbar__label">{t('nav.more')}</span>
      </a>
    </nav>
  )
}

/** Pages without the round Ask button: /ask is the Ask page itself; /shorts is a full-screen feed of live players whose
 *  controls fill the screen (nothing of ours over a live player, and its ↑/↓ buttons sit in the bottom corner). */
const NO_FLOAT = new Set(['ask', 'shorts'])

/** The round Ask button (bottom-end corner, above the phone tab bar, inside the safe areas; app.css .ask-fab) and what its
 *  sheet needs, as a data block: the page's questions and the sheet's words in the page's language. Hidden in the markup:
 *  public/app.js shows it (at once with AI_FLOAT "1", with the preview cookie under "preview"), and on the first tap
 *  loads /ask-sheet.js, which opens the sheet (or, on a watch page, the companion). The page is edge-cached, so this is
 *  the same for everyone.
 *  The ring (AI_FLOAT_RING, public/ask-ring.js; app.css .ask-ring): decoration inside the button (aria-hidden, no hit
 *  area of its own), and the label that slides out of it with one of the page's questions (`peek` in the data block: an
 *  index into qs, -1 = none). The label is a second way to the sheet's first offer, for a finger or a pointer: hidden
 *  from assistive technology and out of the tab order, since the sheet carries the same question for everyone. */
const AskFloat = ({ t, gate, ring, ctx }: { t: T; gate: Gate; ring: Gate; ctx: FloatCtx }) => (
  <>
    <button class="ask-fab glass glass--tab ask-btn" type="button" data-ask-fab data-ai-gate={gate} data-ring-gate={ring === 'off' ? undefined : ring} hidden aria-label={t('nav.ask')} title={t('nav.ask')} aria-haspopup="dialog">
      {ring !== 'off' && (
        <span class="ask-ring" aria-hidden="true">
          <span class="ask-ring__turn">
            <span class="ask-ring__spin">
              <span class="ask-ring__warm"></span>
            </span>
            <span class="ask-ring__flash"></span>
          </span>
        </span>
      )}
      <span class="ask-btn__sheen" aria-hidden="true"></span>
      <AskSparkle />
      {ring !== 'off' && <span class="ask-fab__unread" aria-hidden="true"></span>}
    </button>
    {ring !== 'off' && (
      <button class="ask-peek glass glass--sheet" type="button" data-ask-peek hidden tabindex={-1} aria-hidden="true">
        <span class="ask-peek__text"></span>
      </button>
    )}
    <script id="ask-ctx" type="application/json">
      {raw(
        jsonForScript({
          ...ctx,
          ...(ring !== 'off' ? { peek: peekIndex(ctx.kind, ctx.qs) } : {}),
          s: {
            title: t('nav.ask'),
            kicker: t('fq.kicker'),
            about: ctx.subject ? t('fq.about', { name: ctx.subject }) : '',
            ph: t('fq.own_ph'),
            send: t('cq.send'),
            full: t('fq.full'),
            close: t('nav.close'),
          },
        }),
      )}
    </script>
  </>
)

export const SheetHead = ({ title, t }: { title: string; t: T }) => (
  <div class="sheet__head">
    <span class="sheet__grabber" aria-hidden="true"></span>
    <h2 class="sheet__title">{title}</h2>
    <form method="dialog">
      <button class="icon-btn sheet__close" type="submit" aria-label={t('nav.close')}>
        <Icon.close />
      </button>
    </form>
  </div>
)

/** The phone "More" tab is the /browse page (A–Z tiers + these rows); the rows reuse the sheet-list styles. */
export const MoreRows = ({
  t,
  lang,
  here = '/browse',
  accounts,
}: {
  t: T
  lang: Lang
  here?: string
  accounts?: boolean
}) => (
  <>
    <ul class="sheet-list more-rows">
      <li>
        <a class="sheet-list__row" href="/guides">
          <Icon.guides />
          <span>{t('nav.guides')}</span>
          <Icon.chevRight />
        </a>
      </li>
      <li>
        <a class="sheet-list__row" href="/shorts">
          <Icon.shorts />
          <span>{t('nav.shorts')}</span>
          <Icon.chevRight />
        </a>
      </li>
      <li>
        <a class="sheet-list__row" href="/live">
          <Icon.live />
          <span>{t('nav.live')}</span>
          <Icon.chevRight />
        </a>
      </li>
      <li>
        <a class="sheet-list__row" href="/t/P">
          <Icon.runway />
          <span>{t('nav.runway')}</span>
          <Icon.chevRight />
        </a>
      </li>
      <li>
        <a class="sheet-list__row" href="/history">
          <Icon.history />
          <span>{t('nav.history')}</span>
          <Icon.chevRight />
        </a>
      </li>
      {accounts && (
        <li>
          <a class="sheet-list__row" href="/account">
            <Icon.account />
            <span>{t('nav.account')}</span>
            <Icon.chevRight />
          </a>
        </li>
      )}
      <li>
        <a class="sheet-list__row" href="/about">
          <Icon.info />
          <span>{t('nav.about')}</span>
          <Icon.chevRight />
        </a>
      </li>
    </ul>
    <h3 class="more-rows__caption" id="more-lang">
      {t('nav.language')}
    </h3>
    <ul class="sheet-list more-rows lang-list" aria-labelledby="more-lang">
      {LANG_CHOICES.map((l) => (
        <li>
          <a class="sheet-list__row lang-list__row" href={langHref(here, l.code)} hreflang={htmlLang(l.code)} lang={htmlLang(l.code)} data-lang={l.code} aria-current={l.code === lang ? 'true' : undefined}>
            <span>{l.label}</span>
            {l.code === lang && <Icon.check />}
          </a>
        </li>
      ))}
    </ul>
  </>
)

const KEY_ROWS: [string[], string][] = [
  [['j', 'k'], 'keys.jk'],
  [['Enter'], 'keys.enter'],
  [['/'], 'keys.slash'],
  [['l'], 'keys.l'],
  [['Space'], 'keys.space'],
  [['↑', '↓'], 'keys.updown'],
  [['?'], 'keys.help'],
  [['Esc'], 'keys.esc'],
]
export const KeyList = ({ t, rows = KEY_ROWS }: { t: T; rows?: [string[], string][] }) => (
  <dl class="keys">
    {rows.map(([keys, label]) => (
      <>
        <dt>
          {keys.map((k) => (
            <kbd>{k}</kbd>
          ))}
        </dt>
        <dd>{t(label)}</dd>
      </>
    ))}
  </dl>
)

export const HelpDialog = ({ t }: { t: T }) => (
  <dialog id="help-dialog" class="sheet sheet--center glass glass--sheet" aria-labelledby="help-title">
    <div class="sheet__head">
      <h2 class="sheet__title" id="help-title">
        {t('keys.title')}
      </h2>
      <form method="dialog">
        <button class="icon-btn sheet__close" type="submit" aria-label={t('keys.close')}>
          <Icon.close />
        </button>
      </form>
    </div>
    <KeyList t={t} />
  </dialog>
)

export const Layout = (p: LayoutProps) => {
  const { t, lang, dir } = p
  const title = p.docTitle ?? (p.title ? `${p.title} · FashionTube` : 'FashionTube')
  const dict = dictFor(lang)
  const clientDict = Object.fromEntries(Object.entries(dict).filter(([k]) => CLIENT_PREFIXES.some((pre) => k.startsWith(pre))))
  const active = p.nav ?? p.page
  const description = p.description ?? t('site.description')
  // the page's one address for search engines and shares: origin + path + only the parameters that change the content
  // (lib/seo.ts canonicalUrl); none on an error page
  const canonical = p.canonical === false || !p.origin ? undefined : (p.canonical ?? canonicalUrl(p.origin, p.here ?? '/'))
  // Link previews (Open Graph; X, iMessage, Telegram, WhatsApp, Slack and LINE all read it). Without these a shared
  // link is a bare URL. A video page shows its thumbnail, every other page the share card.
  // (versioned: link-preview services keep an image per URL)
  const shareImage: ShareImage | undefined = p.image ?? (p.origin ? { url: `${p.origin}${brandAsset('/brand/share.png')}`, width: 1200, height: 630, alt: 'FashionTube' } : undefined)
  return (
    <html lang={htmlLang(lang)} dir={dir} class={p.railCollapsed ? 'rail-collapsed' : undefined}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <title>{title}</title>
        <meta name="description" content={description} />
        {canonical && <link rel="canonical" href={canonical} />}
        <meta property="og:site_name" content="FashionTube" />
        <meta property="og:type" content={p.ogType ?? 'website'} />
        <meta property="og:title" content={p.title ?? p.docTitle ?? 'FashionTube'} />
        <meta property="og:description" content={description} />
        {canonical && <meta property="og:url" content={canonical} />}
        {shareImage && <meta property="og:image" content={shareImage.url} />}
        {shareImage && <meta property="og:image:width" content={String(shareImage.width)} />}
        {shareImage && <meta property="og:image:height" content={String(shareImage.height)} />}
        {shareImage?.alt && <meta property="og:image:alt" content={shareImage.alt} />}
        {/* a square picture (a channel's) is the small card: the large one crops it to 2:1 */}
        <meta name="twitter:card" content={shareImage && shareImage.width > shareImage.height ? 'summary_large_image' : 'summary'} />
        {/* schema.org data (lib/seo.ts): a data block, never run as script; every "<" in it is escaped */}
        {p.jsonLd && p.jsonLd.length > 0 && <script type="application/ld+json">{raw(jsonLdText(p.jsonLd))}</script>}
        <meta name="color-scheme" content="light dark" />
        <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#0f0f0f" media="(prefers-color-scheme: dark)" />
        {/* The Home Screen app (docs/DESIGN.md, Home Screen app). The status bar style stays "default": iOS then paints
            the status area in the page's own colour and lays the page out beside it. "black-translucent", the only way
            to put the page under it, is deprecated by Apple (WebKit bug 317153: Home Screen web apps do not support
            drawing content below the status bar), draws the clock in white on our light header, and on iOS 26.1 and later
            gets a system blur or dark scrim over the top of the page. iOS reads these tags when the app is added to the
            Home Screen: a change reaches an installed copy only once it is removed and added again. */}
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="default" />
        <meta name="apple-mobile-web-app-title" content="FashionTube" />
        {/* favicon.svg switches its tints with the tab strip's colour scheme; favicon.ico (16/32/48 px) is for browsers
            without SVG icons (sizes="32x32" keeps Chromium on the SVG) */}
        <link rel="icon" href={brandAsset('/favicon.ico')} sizes="32x32" />
        <link rel="icon" href={brandAsset('/favicon.svg')} type="image/svg+xml" />
        <link rel="apple-touch-icon" href={brandAsset('/brand/apple-touch-icon.png')} />
        <link rel="manifest" href={brandAsset('/manifest.webmanifest')} />
        <link rel="stylesheet" href={asset('/app.css')} />
        {/* The cross-document crossfade's opt-in (its animation and the reduced-motion rule are in app.css). Inline, not
            in app.css: Chromium did not see it on the arriving page when app.css came from the browser's cache (every
            navigation within its 5 minutes), aborted the transition and logged an uncaught "Transition was aborted
            because of invalid state". The CSP allows inline styles. */}
        <style>{raw('@view-transition{navigation:auto}')}</style>
        <link rel="preconnect" href="https://i.ytimg.com" />
        <link rel="preconnect" href="https://yt3.ggpht.com" />
        {typeof p.preload === 'string' && <link rel="preload" as="image" href={p.preload} fetchpriority="high" />}
        {p.preload && typeof p.preload === 'object' && <link rel="preload" as="image" href={p.preload.href} imagesrcset={p.preload.srcset} imagesizes={p.preload.sizes} fetchpriority="high" />}
        {/* app.js's imports, fetched beside it instead of a round trip after it (the URLs app.js asks for: no ?v=) */}
        {MODULE_PRELOADS.map((m) => (
          <link rel="modulepreload" href={m} />
        ))}
        {p.head}
      </head>
      <body data-page={p.page} data-agents={p.agents === false ? 'off' : undefined}>
        <AiDefs />
        <a class="skip-link" href="#main">
          {t('nav.skip')}
        </a>
        <Header t={t} lang={lang} q={p.q} title={p.page === 'home' ? undefined : p.title} brand={p.brand} here={p.here} accounts={p.accounts} />
        <Rail t={t} active={active} />
        <div class="rail-scrim" data-rail-scrim hidden></div>
        <div class="page">
          {p.fixture && <div class="fixture-banner">{t('fixture.banner')}</div>}
          <main id="main" class="main">
            {p.children}
          </main>
          <footer class="site-footer">
            <nav class="site-footer__links" aria-label={t('footer.links')}>
              <a href="/about">{t('nav.about')}</a>
              <a href="/privacy">{t('nav.privacy')}</a>
              <a href="/terms">{t('nav.terms')}</a>
              {REPO_URL && (
                <a href={REPO_URL} rel="noopener">
                  GitHub
                </a>
              )}
            </nav>
            <p>{t('footer.note')}</p>
            <p>{t('footer.disclaimer')}</p>
            {/* YouTube API Services Developer Policies III.A.1-2: using the site binds users to the YouTube Terms of
                Service and to our Terms and Privacy Policy, said where everyone sees it */}
            <p class="site-footer__agree">
              {rich(t('footer.agree'), {
                terms: <a href="/terms">{t('footer.agree_terms')}</a>,
                privacy: <a href="/privacy">{t('footer.agree_privacy')}</a>,
                yt_terms: (
                  <a href="https://www.youtube.com/t/terms" rel="noopener noreferrer">
                    {t('footer.agree_yt')}
                  </a>
                ),
              })}
            </p>
          </footer>
        </div>
        <TabBar t={t} active={active} />
        {p.askFloat && p.askFloat !== 'off' && !NO_FLOAT.has(p.page) && <AskFloat t={t} gate={p.askFloat} ring={p.askRing ?? 'off'} ctx={p.ask ?? { kind: 'page', qs: pageAsks(t) }} />}
        <HelpDialog t={t} />
        <script id="i18n-data" type="application/json">
          {raw(jsonForScript({ lang, dict: clientDict }))}
        </script>
        <script type="module" src={asset('/app.js')}></script>
        {/* accounts: the header's account button and, once signed in, syncing the lists (asks /api/me only then) */}
        {p.accounts && <script type="module" src={asset('/account.js')}></script>}
        {(p.scripts ?? []).map((s) => (
          <script type="module" src={asset(s)}></script>
        ))}
      </body>
    </html>
  )
}
