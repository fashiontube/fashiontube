// Web sources as cards: who published it (a clean name, never a CDN host or an IP), whether the outlet is one we
// prefer, the order of the cards, their letters, and the lead image read from the page's own <meta> tags.
// Used by web.ts (parse) and og.ts (lead images). No imports and only erasable TypeScript, so node runs the tests
// directly (src/ai/web.test.mjs).

// ---------------------------------------------------------------- hosts

/** Second-level public suffixes that need three labels for the registrable domain (vogue.co.uk, vogue.com.tw). */
const SLD2 = new Set(
  'co.uk org.uk ac.uk com.au net.au org.au co.jp ne.jp or.jp com.cn net.cn org.cn com.tw org.tw com.hk org.hk com.sg com.my co.kr or.kr com.br com.mx com.ar co.nz co.za co.in com.tr com.ph co.th co.id com.vn com.ua'.split(' '),
)

export const isIpHost = (host: string) => /^\[?[0-9a-f:]+\]?$/i.test(host) && host.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)

/** "www.m.vogue.co.uk" -> "vogue.co.uk"; an IP stays as it is. */
export function registrable(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, '')
  if (isIpHost(h)) return h
  const p = h.split('.')
  if (p.length <= 2) return h
  return SLD2.has(p.slice(-2).join('.')) ? p.slice(-3).join('.') : p.slice(-2).join('.')
}

/** Hosts that serve other sites' pages: their name says nothing about the publisher. */
const CDN = /(^|\.)(arc-cdn\.net|arcpublishing\.com|cloudfront\.net|akamaized\.net|akamaihd\.net|edgekey\.net|edgesuite\.net|fastly\.net|fastly\.com|azureedge\.net|b-cdn\.net|cdn77\.org|wp\.com|googleusercontent\.com|amazonaws\.com|ampproject\.org|ampproject\.net|cdninstagram\.com|fbcdn\.net|imgix\.net|kxcdn\.com|stackpathcdn\.com|cdn\.cloudflare\.net|r2\.dev|pages\.dev|workers\.dev)$/i

export const isCdnHost = (host: string) => CDN.test(host)

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}
const pathOf = (url: string) => {
  try {
    return new URL(url).pathname.toLowerCase()
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------- publishers

/** Host suffix -> publisher. The longest matching suffix wins (cn.businessoffashion.com before businessoffashion.com). */
export const PUBLISHERS: Record<string, string> = {
  'vogue.com': 'Vogue',
  'vogue.co.uk': 'British Vogue',
  'vogue.fr': 'Vogue France',
  'vogue.it': 'Vogue Italia',
  'vogue.es': 'Vogue España',
  'vogue.de': 'Vogue Germany',
  'vogue.co.jp': 'Vogue Japan',
  'vogue.co.kr': 'Vogue Korea',
  'vogue.com.au': 'Vogue Australia',
  'vogue.in': 'Vogue India',
  'vogue.com.tw': 'Vogue Taiwan',
  'voguehk.com': 'Vogue Hong Kong',
  'vogue.com.hk': 'Vogue Hong Kong',
  'vogue.com.cn': 'Vogue China',
  'vogue.sg': 'Vogue Singapore',
  'vogue.com.br': 'Vogue Brasil',
  'vogue.mx': 'Vogue México',
  'vogue.me': 'Vogue Arabia',
  'voguescandinavia.com': 'Vogue Scandinavia',
  'voguebusiness.com': 'Vogue Business',
  'businessoffashion.com': 'The Business of Fashion',
  'cn.businessoffashion.com': 'BoF China',
  'wwd.com': 'WWD',
  'wwdchina.cn': 'WWD China',
  'wwdchina.com': 'WWD China',
  'nytimes.com': 'The New York Times',
  'cn.nytimes.com': '纽约时报中文网',
  'theguardian.com': 'The Guardian',
  'ft.com': 'Financial Times',
  'ftchinese.com': 'FT中文网',
  'harpersbazaar.com': 'Harper’s Bazaar',
  'harpersbazaar.co.uk': 'Harper’s Bazaar UK',
  'harpersbazaar.com.au': 'Harper’s Bazaar Australia',
  'harpersbazaar.com.sg': 'Harper’s Bazaar Singapore',
  'harpersbazaar.com.hk': 'Harper’s Bazaar Hong Kong',
  'harpersbazaar.com.tw': 'Harper’s Bazaar Taiwan',
  'bazaar.com.cn': 'Harper’s Bazaar China',
  'elle.com': 'ELLE',
  'elle.fr': 'ELLE France',
  'elle.com.au': 'ELLE Australia',
  'elle.com.hk': 'ELLE Hong Kong',
  'elle.com.tw': 'ELLE Taiwan',
  'ellechina.com': 'ELLE China',
  'elle.cn': 'ELLE China',
  'wmagazine.com': 'W Magazine',
  'i-d.co': 'i-D',
  'i-d.vice.com': 'i-D',
  'dazeddigital.com': 'Dazed',
  'anothermag.com': 'AnOther',
  'system-magazine.com': 'System',
  '1granary.com': '1 Granary',
  'hypebeast.com': 'Hypebeast',
  'hypebeast.cn': 'Hypebeast',
  'hypebae.com': 'Hypebae',
  'highsnobiety.com': 'Highsnobiety',
  'gq.com': 'GQ',
  'gq-magazine.co.uk': 'British GQ',
  'gq.com.tw': 'GQ Taiwan',
  'fashionista.com': 'Fashionista',
  'nowfashion.com': 'NOWFASHION',
  'scmp.com': 'South China Morning Post',
  'style.scmp.com': 'SCMP Style',
  'ladymax.cn': 'LADYMAX',
  'luxe.co': '华丽志 Luxe.co',
  'jingdaily.com': 'Jing Daily',
  'lofficiel.com': 'L’Officiel',
  'lofficielusa.com': 'L’Officiel USA',
  'numero.com': 'Numéro',
  'vanityfair.com': 'Vanity Fair',
  'wsj.com': 'The Wall Street Journal',
  'washingtonpost.com': 'The Washington Post',
  'reuters.com': 'Reuters',
  'apnews.com': 'AP News',
  'bloomberg.com': 'Bloomberg',
  'bbc.com': 'BBC',
  'bbc.co.uk': 'BBC',
  'cnn.com': 'CNN',
  'independent.co.uk': 'The Independent',
  'telegraph.co.uk': 'The Telegraph',
  'thetimes.com': 'The Times',
  'thetimes.co.uk': 'The Times',
  'lemonde.fr': 'Le Monde',
  'lefigaro.fr': 'Le Figaro',
  'madame.lefigaro.fr': 'Madame Figaro',
  'corriere.it': 'Corriere della Sera',
  'fashionnetwork.com': 'FashionNetwork',
  'thecut.com': 'The Cut',
  'nymag.com': 'New York Magazine',
  'refinery29.com': 'Refinery29',
  'allure.com': 'Allure',
  'glamour.com': 'Glamour',
  'marieclaire.com': 'Marie Claire',
  'instyle.com': 'InStyle',
  'esquire.com': 'Esquire',
  'tatler.com': 'Tatler',
  'tatlerasia.com': 'Tatler Asia',
  'interviewmagazine.com': 'Interview',
  'papermag.com': 'PAPER',
  'thefashionlaw.com': 'The Fashion Law',
  'designscene.net': 'DSCENE',
  'straitstimes.com': 'The Straits Times',
  'hk01.com': 'HK01',
  'iconsingapore.com': 'ICON Singapore',
  'nssmag.com': 'NSS Magazine',
  'models.com': 'Models.com',
  'fhcm.paris': 'Fédération de la Haute Couture et de la Mode',
  'cameramoda.it': 'Camera Moda',
  'britishfashioncouncil.co.uk': 'British Fashion Council',
  'cfda.com': 'CFDA',
  'metmuseum.org': 'The Met',
  'vam.ac.uk': 'V&A',
  'lvmh.com': 'LVMH',
  'kering.com': 'Kering',
  // houses: official sites and press rooms (pressroom.chanel.com -> Chanel)
  'chanel.com': 'Chanel',
  'dior.com': 'Dior',
  'louisvuitton.com': 'Louis Vuitton',
  'gucci.com': 'Gucci',
  'hermes.com': 'Hermès',
  'prada.com': 'Prada',
  'pradagroup.com': 'Prada Group',
  'miumiu.com': 'Miu Miu',
  'ysl.com': 'Saint Laurent',
  'balenciaga.com': 'Balenciaga',
  'bottegaveneta.com': 'Bottega Veneta',
  'loewe.com': 'Loewe',
  'celine.com': 'Celine',
  'valentino.com': 'Valentino',
  'versace.com': 'Versace',
  'givenchy.com': 'Givenchy',
  'burberry.com': 'Burberry',
  'burberryplc.com': 'Burberry',
  'fendi.com': 'Fendi',
  'maisonmargiela.com': 'Maison Margiela',
  'comme-des-garcons.com': 'Comme des Garçons',
  'jacquemus.com': 'Jacquemus',
  'alexandermcqueen.com': 'Alexander McQueen',
  'stellamccartney.com': 'Stella McCartney',
  'chloe.com': 'Chloé',
  'lanvin.com': 'Lanvin',
  'balmain.com': 'Balmain',
  'moncler.com': 'Moncler',
  'ferragamo.com': 'Ferragamo',
  'armani.com': 'Giorgio Armani',
  'dolcegabbana.com': 'Dolce & Gabbana',
  'maxmara.com': 'Max Mara',
  'sacai.jp': 'sacai',
  'isseymiyake.com': 'Issey Miyake',
  'yohjiyamamoto.co.jp': 'Yohji Yamamoto',
  'rickowens.eu': 'Rick Owens',
  'thombrowne.com': 'Thom Browne',
  'marni.com': 'Marni',
  'jilsander.com': 'Jil Sander',
  'tomford.com': 'Tom Ford',
  'ralphlauren.com': 'Ralph Lauren',
  'coach.com': 'Coach',
  'tiffany.com': 'Tiffany & Co.',
  'cartier.com': 'Cartier',
  'vancleefarpels.com': 'Van Cleef & Arpels',
  'bulgari.com': 'Bulgari',
  'schiaparelli.com': 'Schiaparelli',
  'patou.com': 'Patou',
  'courreges.com': 'Courrèges',
  'mugler.com': 'Mugler',
  'kenzo.com': 'Kenzo',
  'loropiana.com': 'Loro Piana',
  'zegna.com': 'Zegna',
}

/** Outlets we prefer (the brief's list: the major fashion press, the papers of record, brand sites and press rooms). */
const PREFERRED = new Set([
  'vogue.com', 'vogue.co.uk', 'vogue.fr', 'vogue.it', 'vogue.es', 'vogue.de', 'vogue.co.jp', 'vogue.co.kr', 'vogue.com.au', 'vogue.in',
  'vogue.com.tw', 'voguehk.com', 'vogue.com.hk', 'vogue.com.cn', 'vogue.sg', 'vogue.com.br', 'vogue.me', 'voguescandinavia.com', 'voguebusiness.com',
  'businessoffashion.com', 'wwd.com', 'wwdchina.cn', 'wwdchina.com', 'nytimes.com', 'theguardian.com', 'ft.com', 'ftchinese.com',
  'harpersbazaar.com', 'harpersbazaar.co.uk', 'harpersbazaar.com.au', 'harpersbazaar.com.sg', 'harpersbazaar.com.hk', 'harpersbazaar.com.tw', 'bazaar.com.cn',
  'elle.com', 'elle.fr', 'elle.com.au', 'elle.com.hk', 'elle.com.tw', 'ellechina.com', 'elle.cn',
  'wmagazine.com', 'i-d.co', 'vice.com', 'dazeddigital.com', 'anothermag.com', 'system-magazine.com', '1granary.com', 'hypebeast.com', 'hypebeast.cn', 'hypebae.com',
  'highsnobiety.com', 'gq.com', 'gq-magazine.co.uk', 'gq.com.tw', 'fashionista.com', 'nowfashion.com', 'scmp.com', 'ladymax.cn', 'luxe.co',
  'reuters.com', 'apnews.com', 'bloomberg.com', 'wsj.com', 'fhcm.paris', 'cameramoda.it', 'britishfashioncouncil.co.uk', 'cfda.com', 'lvmh.com', 'kering.com',
])
/** House sites count as preferred (official sources: who holds a role, when a show is). */
const HOUSES = new Set(
  'chanel.com dior.com louisvuitton.com gucci.com hermes.com prada.com pradagroup.com miumiu.com ysl.com balenciaga.com bottegaveneta.com loewe.com celine.com valentino.com versace.com givenchy.com burberry.com burberryplc.com fendi.com maisonmargiela.com comme-des-garcons.com jacquemus.com alexandermcqueen.com stellamccartney.com chloe.com lanvin.com balmain.com moncler.com ferragamo.com armani.com dolcegabbana.com maxmara.com sacai.jp isseymiyake.com yohjiyamamoto.co.jp rickowens.eu thombrowne.com marni.com jilsander.com tomford.com ralphlauren.com coach.com tiffany.com cartier.com vancleefarpels.com bulgari.com schiaparelli.com patou.com courreges.com mugler.com kenzo.com loropiana.com zegna.com'.split(
    ' ',
  ),
)

/** Dropped unless nothing else is left: encyclopedias and aggregators that copy, content farms, pin boards, and
 *  marketplaces (a Taobao listing is not a source for how Japanese denim is sized). */
const BLOCKED = /(^|\.)(baike\.baidu\.com|baijiahao\.baidu\.com|zhidao\.baidu\.com|wenku\.baidu\.com|sohu\.com|163\.com|sina\.com\.cn|sina\.cn|sina\.com|toutiao\.com|ifeng\.com|kknews\.cc|read01\.com|ppfocus\.com|twgreatdaily\.com|360doc\.com|doc88\.com|docin\.com|pinterest\.[a-z.]+|pin\.it|wikihow\.com|ehow\.com|answers\.com|ask\.com|quora\.com|scribd\.com|coursehero\.com|studocu\.com|taobao\.com|tmall\.com|1688\.com|aliexpress\.com|temu\.com|dhgate\.com|wish\.com)$/i

function suffixMatch<T>(host: string, table: Record<string, T> | Set<string>): string | null {
  const parts = host.split('.')
  for (let i = 0; i < parts.length - 1; i++) {
    const s = parts.slice(i).join('.')
    if (table instanceof Set ? table.has(s) : Object.hasOwn(table, s)) return s
  }
  return null
}

/** A CDN or AMP-cache host -> the publisher's own host when it can be read from the name, else null. */
export function cdnOrigin(host: string): string | null {
  const h = host.toLowerCase()
  const first = h.split('.')[0] ?? ''
  if (/\.cdn\.ampproject\.(org|net)$/.test(h)) {
    // AMP cache: "www-vogue-com.cdn.ampproject.org" (dots -> "-", hyphens -> "--")
    const dec = first.replace(/--/g, '\u0000').replace(/-/g, '.').replace(/\u0000/g, '-')
    return dec.includes('.') ? dec.replace(/^www\./, '') : null
  }
  // "businessoffashion-businessoffashion-prod.web.arc-cdn.net": the org name comes first
  const org = /^([a-z0-9]+)/.exec(first)?.[1] ?? ''
  if (org.length < 3) return null
  const known = Object.keys(PUBLISHERS).find((k) => k.split('.')[0] === org)
  return known ?? null
}

/** The site name a page title ends with ("… | Vogue", "… - BoF"), when it looks like a name (short, few words). */
export function titleSite(title: string): string {
  const m = /\s[|\-–—·•:]\s([^|\-–—·•:]{2,32})$/.exec(String(title ?? '').trim())
  if (!m) return ''
  const s = m[1].trim()
  if (s.split(/\s+/).length > 4 || /^(skip to|home|page \d)/i.test(s)) return ''
  return s
}

/** Words of a name, for checking that a search result's site name belongs to the host. */
const nameWords = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    .filter((w) => w.length >= 3)

export type Publisher = { name: string; host: string; preferred: boolean; blocked: boolean }

/**
 * Who published a page: the outlet map (longest host suffix; edition paths such as elle.com/tw), then the search
 * result's site name when it names the host, then the registrable domain. A CDN host is read back to its publisher
 * when its name says who it is (arc-cdn org names, AMP cache), else the title's site name is used. An IP, or a CDN
 * host with no name to show, gives null: the source is dropped.
 */
export function publisherOf(url: string, siteName?: unknown, title?: unknown): Publisher | null {
  let host = hostOf(url)
  if (!host) return null
  if (isIpHost(host) || isCdnHost(host)) {
    const origin = isCdnHost(host) ? cdnOrigin(host) : null
    if (origin) host = origin
    else {
      const fromTitle = titleSite(typeof title === 'string' ? title : '')
      return fromTitle ? { name: fromTitle, host: '', preferred: false, blocked: false } : null
    }
  }
  host = host.replace(/^(www\d?|m|mobile|amp)\./, '')
  const reg = registrable(host)
  const path = pathOf(url)
  const blocked = BLOCKED.test(host)
  const preferred = !blocked && (!!suffixMatch(host, PREFERRED) || HOUSES.has(reg))
  // regional editions that live under a path of the global site
  const ed = /^\/(tw|hk|uk|au|sg|my|in|cn)\//.exec(path)?.[1]
  const ED: Record<string, string> = { tw: 'Taiwan', hk: 'Hong Kong', uk: 'UK', au: 'Australia', sg: 'Singapore', my: 'Malaysia', in: 'India', cn: 'China' }
  if (ed && (reg === 'elle.com' || reg === 'harpersbazaar.com' || reg === 'esquire.com' || reg === 'cosmopolitan.com')) {
    const base = reg === 'elle.com' ? 'ELLE' : reg === 'harpersbazaar.com' ? 'Harper’s Bazaar' : reg === 'esquire.com' ? 'Esquire' : 'Cosmopolitan'
    return { name: `${base} ${ED[ed]}`, host, preferred, blocked }
  }
  if (reg === 'vogue.com' && path.startsWith('/fashion-shows')) return { name: 'Vogue Runway', host, preferred, blocked }
  if (reg === 'scmp.com' && /^\/(lifestyle\/fashion|magazines\/style|style)/.test(path)) return { name: 'SCMP Style', host, preferred, blocked }
  const key = suffixMatch(host, PUBLISHERS)
  if (key) return { name: PUBLISHERS[key], host, preferred, blocked }
  const sn = typeof siteName === 'string' ? siteName.replace(/\s+/g, ' ').trim().slice(0, 40) : ''
  if (sn && !/^https?:|\.[a-z]{2,}$/i.test(sn)) {
    const h = host.replace(/[^a-z0-9]/g, '')
    if (nameWords(sn).some((w) => h.includes(w))) return { name: sn, host, preferred, blocked }
  }
  return { name: reg, host, preferred, blocked }
}

// ---------------------------------------------------------------- order and letters

export type Card = { url: string; title: string; site: string; date?: string; icon?: string; image?: string; letter?: string; pref?: boolean }

/** Preferred outlets first (stable: otherwise the answer's own citation order); blocked ones dropped unless nothing
 *  else is left; at most `max`. Returns the kept cards with letters A, B, C… in display order. */
export function orderSources<T extends { url: string; blocked?: boolean; pref?: boolean }>(list: T[], max = 6): (T & { letter: string })[] {
  const open = list.filter((s) => !s.blocked)
  const pool = open.length ? open : list
  const ranked = pool.map((s, i) => ({ s, i })).sort((a, b) => Number(!!b.s.pref) - Number(!!a.s.pref) || a.i - b.i)
  return ranked.slice(0, max).map(({ s }, i) => ({ ...s, letter: String.fromCharCode(65 + i) }))
}

/** "2026-11-05T16:00:00+00:00" -> "2026-11-05"; nothing for missing or impossible dates (more than 2 days ahead). */
export function dateOf(v: unknown, now = Date.now()): string | undefined {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return undefined
  const t = Date.parse(v.length === 10 ? `${v}T12:00:00Z` : v)
  if (!Number.isFinite(t) || t > now + 2 * 86_400_000 || t < Date.UTC(1990, 0, 1)) return undefined
  return new Date(t).toISOString().slice(0, 10)
}

/** https only (a favicon or image over http would be blocked on the https page). */
export function httpsUrl(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim()
  if (!/^https:\/\//i.test(s) || s.length > 800) return undefined
  try {
    const u = new URL(s)
    return u.protocol === 'https:' && !u.username && !u.password && !isIpHost(u.hostname) ? u.toString() : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------- lead image (og:image) from a page's <head>

const ENT: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', '#39': "'", '#x27': "'", '#x2F': '/', '#47': '/' }
const decodeEntities = (s: string) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => ENT[e] ?? ENT[e.toLowerCase()] ?? (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : m))

const META_KEYS = ['og:image:secure_url', 'og:image:url', 'og:image', 'twitter:image', 'twitter:image:src']

/**
 * The page's lead image from its <meta> tags (og:image first, then twitter:image, then <link rel="image_src">),
 * resolved against the page URL, https only (an http image is upgraded; the browser hides it if that fails). Images
 * that are plainly a logo, a favicon or a placeholder are skipped. null when there is none.
 */
export function extractOgImage(html: string, pageUrl: string): string | null {
  const found = new Map<string, string>()
  for (const tag of html.matchAll(/<(meta|link)\b([^>]{0,800})>/gi)) {
    const attrs = new Map<string, string>()
    for (const a of tag[2].matchAll(/([a-zA-Z:_-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) attrs.set(a[1].toLowerCase(), a[3] ?? a[4] ?? a[5] ?? '')
    if (tag[1].toLowerCase() === 'link') {
      if ((attrs.get('rel') ?? '').toLowerCase() === 'image_src' && attrs.get('href')) found.set('link', attrs.get('href')!)
      continue
    }
    const key = (attrs.get('property') ?? attrs.get('name') ?? attrs.get('itemprop') ?? '').toLowerCase()
    const content = attrs.get('content')
    if (content && (META_KEYS.includes(key) || key === 'image') && !found.has(key)) found.set(key, content)
  }
  for (const k of [...META_KEYS, 'image', 'link']) {
    const raw = found.get(k)
    if (!raw) continue
    let u: URL
    try {
      u = new URL(decodeEntities(raw.trim()), pageUrl)
    } catch {
      continue
    }
    if (u.protocol === 'http:') u.protocol = 'https:'
    if (u.protocol !== 'https:' || isIpHost(u.hostname)) continue
    if (/(^|[/_-])(logo|favicon|placeholder|default[-_]?(og|share|image)?|blank|spacer)([._/-]|$)/i.test(u.pathname)) continue
    const out = u.toString()
    if (out.length <= 800) return out
  }
  return null
}
