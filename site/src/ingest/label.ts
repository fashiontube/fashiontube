// Labels -> site rows, ported line by line from the Python pipeline so the Worker writes what the pipeline export would:
//   pipeline/label_batch.py   video_line, boilerplate, parse_reply, clean_label (+ is_media / _MEDIA_FULL)
//   pipeline/label_videos.py  norm_house, norm_season, norm_era, fmt_duration, URL_RE
//   pipeline/export_d1.py     label_view, shelf_of, facts_line, label_entities, slugify, fts_rowid, cjk_split,
//                             live_status, LIVE_SHOP_RE, the Ent aggregate (entity type/name/facets)
// Python string semantics are kept where they change results: str.strip()/\s use Python's whitespace set, \b and \w
// are Unicode-aware, slices count code points, unicodedata.combining() drops only marks with a non-zero combining
// class. Pure module (only imports generated data), so node's test runner loads it directly (src/ingest/ingest.test.mjs).
import { LABEL_SYSTEM_V2, MEDIA_KEYS, SEED_NAMES } from './label-data.ts'
import { LABEL_SYSTEM_SHORTS } from './label-shorts.ts'

export { LABEL_SYSTEM_SHORTS, LABEL_SYSTEM_V2 }
export const PROMPT_VERSION = 'v2'
export const LABEL_PER_REQUEST = 20 // label_batch MODES.long.per_req
export const LABEL_DESC_CHARS = 1000 // label_batch MODES.long.desc
// Shorts (INGEST_SHORTS): the Worker's own prompt (label-shorts.ts), so not the pipeline's 'v2s' (label_batch --shorts with
// the full v2 prompt). Same label JSON shape, so cleanLabel / labelView apply unchanged; videos.label_v and
// labels.prompt_version tell the two apart.
export const SHORTS_PROMPT_VERSION = 'v2sw'
export const SHORTS_PER_REQUEST = 30 // label_batch MODES.shorts.per_req
export const SHORTS_DESC_CHARS = 300 // label_batch MODES.shorts.desc
export const DESC_MAX = 1500 // export_d1 --desc-max (videos.description in D1)
export const FTS_DESC_MAX = 600 // export_d1 --fts-desc-max
export const MIN_ENTITY_COUNT = 2 // export_d1 --min-entity-count

// ---------------------------------------------------------------- Python string helpers

/** Python str.isspace() / re \s (str patterns). Differs from JS \s: adds \x1c-\x1f and \x85, has no \ufeff. */
const WS = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
const S = `[${WS}]`
const WS_RUN = new RegExp(`${S}+`, 'g')
const WS_LEAD = new RegExp(`^${S}+`)
const WS_TRAIL = new RegExp(`${S}+$`)
/** Python \w for str patterns: str.isalnum() or "_". */
const W = '[\\p{L}\\p{N}_]'
const B0 = `(?<!${W})` // \b before a word character
const B1 = `(?!${W})` // \b after a word character

export const pyStrip = (s: string) => s.replace(WS_LEAD, '').replace(WS_TRAIL, '')
const pyRstrip = (s: string) => s.replace(WS_TRAIL, '')
/** re.sub(r"\s+", " ", s) */
const squash = (s: string) => s.replace(WS_RUN, ' ')
/** str.strip(chars) for ASCII chars */
function stripChars(s: string, chars: string): string {
  let a = 0
  let b = s.length
  while (a < b && chars.includes(s[a])) a++
  while (b > a && chars.includes(s[b - 1])) b--
  return s.slice(a, b)
}
/** s[:n] in code points */
export function cpSlice(s: string, n: number): string {
  if (s.length <= n) return s
  const a = Array.from(s)
  return a.length <= n ? s : a.slice(0, n).join('')
}
const cpLen = (s: string) => (s.length < 64 && !/[\ud800-\udbff]/.test(s) ? s.length : Array.from(s).length)
/** str.split() without arguments */
const pySplit = (s: string) => pyStrip(s).split(WS_RUN).filter(Boolean)
/** str.splitlines() */
export function splitlines(s: string): string[] {
  if (!s) return []
  const parts = s.split(/\r\n|[\n\r\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]/)
  if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop()
  return parts
}
/** str(x) for JSON values (only used where the result is compared with enum words). */
function pyStr(v: unknown): string {
  if (v === null || v === undefined) return 'None'
  if (v === true) return 'True'
  if (v === false) return 'False'
  if (typeof v === 'string') return v
  if (typeof v === 'number') return String(v)
  return JSON.stringify(v)
}
/** int(x) as clean_label uses it; null where Python raises TypeError/ValueError. */
function pyInt(v: unknown): number | null {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null
  if (typeof v === 'string') {
    const t = pyStrip(v)
    return /^[+-]?\d+(?:_\d+)*$/.test(t) ? Number(t.replace(/_/g, '')) : null
  }
  return null
}
/** export_d1.as_int */
function asInt(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  return pyInt(v)
}
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** `obj.get(k) or []` iterated by a for loop: only lists are walked (strings/dicts yield nothing useful). */
const items = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

// ---------------------------------------------------------------- label_videos.py normalizers

const HOUSE_ALIASES = new Map<string, string>(Object.entries({
  'christian dior': 'Dior', 'dior beauty': 'Dior', 'dior homme': 'Dior', 'dior men': 'Dior', 'maison dior': 'Dior',
  lv: 'Louis Vuitton', 'louis vuitton': 'Louis Vuitton',
  ysl: 'Saint Laurent', 'yves saint laurent': 'Saint Laurent', 'saint laurent paris': 'Saint Laurent',
  'ysl beauty': 'Saint Laurent', 'saint laurent': 'Saint Laurent',
  margiela: 'Maison Margiela', 'maison martin margiela': 'Maison Margiela', 'martin margiela': 'Maison Margiela',
  cdg: 'Comme des Garçons', 'comme des garcons': 'Comme des Garçons', 'comme des garçons': 'Comme des Garçons',
  hermes: 'Hermès', 'hermès': 'Hermès',
  'd&g': 'Dolce & Gabbana', 'dolce and gabbana': 'Dolce & Gabbana', 'dolce gabbana': 'Dolce & Gabbana',
  'chanel beauty': 'Chanel', chanel: 'Chanel',
  celine: 'Celine', 'céline': 'Celine', bottega: 'Bottega Veneta', miumiu: 'Miu Miu',
  'givenchy beauty': 'Givenchy', armani: 'Giorgio Armani', 'armani beauty': 'Giorgio Armani',
  mcqueen: 'Alexander McQueen', 'alexander mcqueen': 'Alexander McQueen', 'valentino garavani': 'Valentino',
  'tom ford beauty': 'Tom Ford', acne: 'Acne Studios', apc: 'A.P.C.', 'a.p.c.': 'A.P.C.',
  'mr porter': 'Mr Porter', mrporter: 'Mr Porter', 'net a porter': 'Net-a-Porter', 'net-a-porter': 'Net-a-Porter',
  'h & m': 'H&M', 'h&m': 'H&M', hm: 'H&M', levis: "Levi's", "levi's": "Levi's", 'levi strauss': "Levi's",
  adidas: 'adidas', tnf: 'The North Face', 'the north face': 'The North Face', stussy: 'Stüssy',
  'stüssy': 'Stüssy', bape: 'Bape', 'a bathing ape': 'Bape', 'air jordan': 'Jordan', 'jordan brand': 'Jordan',
  'polo ralph lauren': 'Ralph Lauren', 'ralph lauren': 'Ralph Lauren', ssense: 'SSENSE', asos: 'ASOS',
  cos: 'COS', uniqlo: 'Uniqlo', mytheresa: 'Mytheresa', 'jw anderson': 'JW Anderson',
  'j.w. anderson': 'JW Anderson', 'the row': 'The Row', dries: 'Dries Van Noten',
}))

export function normHouse(s: string): string {
  const t = squash(pyStrip(s))
  const hit = HOUSE_ALIASES.get(t.toLowerCase())
  if (hit) return hit
  if (cpLen(t) > 4 && /^[A-Z ]+$/.test(t) && /[A-Z]/.test(t)) {
    return t.toLowerCase().replace(/(^|[^a-z])([a-z])/g, (_, p: string, c: string) => p + c.toUpperCase()) // str.title()
  }
  return t
}

const SEASON_FORMS = /^(?:SS|FW)\d{2}$|^Couture (?:SS|FW)\d{2}$|^(?:Resort|Pre-Fall|Pre-Spring) \d{4}$/
const YEAR = `'?(\\d{4}|\\d{2})(?:${S}?[/-]${S}?'?\\d{2,4})?`
const SEASON_WORDS = '(spring[ /-]?summer|fall[ /-]?winter|autumn[ /-]?winter|spring|summer|fall|autumn|winter)'
const RESORT_WORDS = '(resort|cruise|pre[- ]?fall|pre[- ]?spring)'
const full = (p: string) => new RegExp(`^(?:${p})$`, 'u')
const RE_COUTURE = new RegExp(`${B0}(haute )?couture${B1}`, 'gu')
const RE_SEASON_NOISE = new RegExp(
  `${B0}(collection|ready[- ]to[- ]wear|rtw|menswear|womenswear|men'?s|women'?s|show|season|campaign)${B1}`, 'gu')
const RE_SS = full(`(ss|s/s|fw|f/w|aw|a/w)${S}?${YEAR}`)
const RE_WORD_YEAR = full(`${SEASON_WORDS}${S}?${YEAR}`)
const RE_YEAR_WORD = full(`(\\d{4}|\\d{2})${S}${SEASON_WORDS}`)
const RE_RESORT_YEAR = full(`${RESORT_WORDS}${S}?${YEAR}`)
const RE_YEAR_RESORT = full(`(\\d{4})${S}${RESORT_WORDS}`)
const yy = (y: string) => y.slice(-2)
const yyyy = (y: string) => (y.length === 4 ? y : (Number(y) > 40 ? '19' : '20') + y)

export function normSeason(s: unknown): string | null {
  let t = squash(pyStrip(pyStr(s)).replaceAll('’', "'"))
  if (SEASON_FORMS.test(t)) return t
  t = t.toLowerCase()
  const couture = t.includes('couture')
  t = t.replace(RE_COUTURE, ' ').replace(RE_SEASON_NOISE, ' ')
  t = stripChars(squash(t), ' -,')
  const c = couture ? 'Couture ' : ''
  let m = RE_SS.exec(t)
  if (m) return `${c}${m[1][0] === 's' ? 'SS' : 'FW'}${yy(m[2])}`
  m = RE_WORD_YEAR.exec(t) ?? RE_YEAR_WORD.exec(t)
  if (m) {
    const [season, year] = /^\d/.test(m[1]) ? [m[2], m[1]] : [m[1], m[2]]
    return `${c}${/^(spring|summer)/.test(season) ? 'SS' : 'FW'}${yy(year)}`
  }
  m = RE_RESORT_YEAR.exec(t) ?? RE_YEAR_RESORT.exec(t)
  if (m) {
    const [kind0, year] = /^\d/.test(m[1]) ? [m[2], m[1]] : [m[1], m[2]]
    const kind = kind0 === 'resort' || kind0 === 'cruise' ? 'Resort' : kind0.includes('fall') ? 'Pre-Fall' : 'Pre-Spring'
    return `${kind} ${yyyy(year)}`
  }
  return null
}

const NAMED_ERAS = new Map<string, string>(
  ['Victorian', 'Edwardian', 'Regency', 'Georgian', 'Elizabethan', 'Tudor', 'Renaissance', 'Baroque', 'Rococo',
    'Belle Époque', 'Art Deco', 'Art Nouveau', 'Jazz Age', 'Medieval', 'Y2K'].map((k) => [k.toLowerCase(), k]),
)
NAMED_ERAS.set('belle epoque', 'Belle Époque')

export function normEra(s: unknown): string | null {
  let t = squash(pyStrip(pyStr(s)).toLowerCase().replaceAll('’', "'"))
  if (t.startsWith('the ')) t = t.slice(4)
  let m = /^'?(\d)0'?s$/.exec(t)
  if (m) return `${Number(m[1]) <= 1 ? '20' : '19'}${m[1]}0s`
  m = /^(1\d|20)(\d)0'?s$/.exec(t) ?? /^(1\d|20)(\d)\d$/.exec(t)
  if (m) return `${m[1]}${m[2]}0s`
  m = /^(\d{1,2})(st|nd|rd|th)[- ]century$/.exec(t)
  if (m) return `${m[1]}${m[2]} century`
  let k = t
  if (k.endsWith(' era')) k = k.slice(0, -4)
  if (k.endsWith(' period')) k = k.slice(0, -7)
  return NAMED_ERAS.get(k) ?? null
}

export function fmtDuration(sec: number | null | undefined): string {
  if (!sec) return '?'
  const s0 = Math.trunc(sec)
  const h = Math.floor(s0 / 3600)
  const m = Math.floor((s0 % 3600) / 60)
  const s = s0 % 60
  const p2 = (n: number) => String(n).padStart(2, '0')
  return h ? `${h}:${p2(m)}:${p2(s)}` : `${m}:${p2(s)}`
}

// ---------------------------------------------------------------- media names (label_batch.is_media)

const MEDIA = new Set(MEDIA_KEYS)
const MEDIA_FULL = new Set(['w magazine', 'w korea', 'v magazine', 'allure korea', 'elle korea', 'vogue korea', 'gq korea',
  "harper's bazaar korea", 'marie claire korea', 'w japan', 'v man', 'esquire korea', 'lips magazine', 'lips', 'allure',
  'fashionguide'])
const MEDIA_WORDS = new RegExp(`${B0}(magazine|mag|official|tv|channel|uk|us|usa|india|japan|korea|china|france|italia|italy|` +
  'germany|deutschland|españa|spain|mexico|méxico|brasil|brazil|arabia|australia|taiwan|thailand|philippines|singapore|' +
  'hong kong|ukraine|russia|polska|türkiye|turkey|netherlands|nederland|portugal|czechoslovakia|greece|hellas|middle east|' +
  `com)${B1}`, 'giu')

export function mediaKey(name: string): string {
  const k = name.toLowerCase().replaceAll('’', "'").replace(MEDIA_WORDS, ' ').replace(/[^a-z0-9'&\- ]+/g, ' ')
  return pyStrip(stripChars(k, ' -').replaceAll('  ', ' '))
}

export function isMedia(name: string): boolean {
  const n = pyStrip(name.toLowerCase().replaceAll('’', "'"))
  return MEDIA_FULL.has(n) || (MEDIA.size > 0 && MEDIA.has(mediaKey(name)))
}

// ---------------------------------------------------------------- model input (label_batch.video_line)

/** The tier names of the label input, in Chinese as every stored label was made with them (pipeline/verify_channels.py
 *  TIERS, label_videos.tier_names()). */
export const TIER_NAMES_ZH: Record<string, string> = {
  A: '评论与视频论文', B: '时尚史与服装史', C: '工艺、制版与设计教学', D: '国际大刊各国版', E: '独立与文化先锋刊',
  F: '男装刊与男装媒体', G: '街头、球鞋与潮流媒体', H: '日本与各国本土媒体', I: '美妆与个护品牌官方', J: '行业与商业媒体',
  K: '奢侈品与设计师品牌官方', L: '街头、运动、户外与潮牌官方', M: '高街、快时尚与零售电商官方',
  N: '腕表、珠宝、鞋包、眼镜与配饰官方', O: '内衣、泳装与贴身衣物官方', P: '秀场档案、时装周、展会与奖项',
  Q: '博物馆、档案馆与基金会', R: '院校与教育机构', S: '纪录片、访谈、播客与时尚影像', T: '穿搭、造型与衣橱',
  U: '古着、二手与档案时装', V: '工装、牛仔、复刻与美式传统', W: '定制、西装与经典男装', X: '名人、顶流博主与行业创意人',
  Y: '美妆媒体、化妆师与美妆创作者', Z: '可持续、面料与供应链',
}

const URL_RE = new RegExp(`https?://(?:www\\.)?([^/${WS}?#]+)[^${WS}]*`, 'g')
/** label_batch._norm_line */
export const normLine = (line: string) => pyStrip(squash(line.replace(URL_RE, (_, d: string) => `[${d}]`)))

/** label_batch.boilerplate(): lines repeated in >= 40% of a channel's recent descriptions (newest 200). */
export function boilerplate(descs: (string | null)[]): Set<string> {
  if (descs.length < 5) return new Set()
  const counts = new Map<string, number>()
  for (const d of descs) {
    for (const line of new Set(splitlines(d ?? '').map(normLine))) {
      if (cpLen(line) >= 8) counts.set(line, (counts.get(line) ?? 0) + 1)
    }
  }
  const need = Math.max(3, Math.floor(0.4 * descs.length))
  return new Set([...counts].filter(([, n]) => n >= need).map(([k]) => k))
}

export type LabelInput = {
  video_id: string
  channel_id: string
  channel_name: string | null // D1 channels.name; SEED_NAMES overrides it like the pipeline's channels.name
  tier: string | null
  region: string | null
  language: string | null
  published_at: string | null
  duration_sec: number | null
  title: string | null
  description: string | null
  tags: unknown[] | null
  live: boolean // finished livestream (pipeline: list_source UULV; here: liveStreamingDetails.actualStartTime)
}

/** One JSON line per video, same keys, order and cuts as label_batch.video_line (long mode: desc 1000; Shorts: 300). */
export function videoLine(v: LabelInput, skip: Set<string>, descChars = LABEL_DESC_CHARS): string {
  const lines = splitlines(v.description ?? '').map(normLine)
  let desc = pyStrip(lines.filter((x) => x && !skip.has(x)).join('\n'))
  if (cpLen(desc) > descChars) desc = pyRstrip(cpSlice(desc, descChars)) + ' …'
  const tags = (v.tags ?? []).slice(0, 8)
  const tier = v.tier ?? ''
  const o: Record<string, unknown> = {
    id: v.video_id,
    ch: (Object.hasOwn(SEED_NAMES, v.channel_id) && SEED_NAMES[v.channel_id]) || v.channel_name || '?',
    tier: pyStrip(`${v.tier || '?'} ${Object.hasOwn(TIER_NAMES_ZH, tier) ? TIER_NAMES_ZH[tier] : ''}`),
    region: v.region || '',
    lang: v.language || '',
    pub: (v.published_at ?? '').slice(0, 7),
    dur: fmtDuration(v.duration_sec),
    title: pyStrip(squash(v.title ?? '')),
  }
  if (v.live) o.live = 1
  if (tags.length) o.tags = tags
  if (desc) o.desc = desc
  return JSON.stringify(o)
}

export const userMessage = (lines: string[]) => `${lines.length} videos:\n` + lines.join('\n')

// ---------------------------------------------------------------- model output (label_batch.parse_reply)

function tryJson(s: string): { ok: true; v: unknown } | { ok: false } {
  try {
    return { ok: true, v: JSON.parse(s) }
  } catch {
    return { ok: false }
  }
}

/** JSON Lines as asked; also a JSON array (one line or many) and code fences. First object per id wins. */
export function parseReply(text: string): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>()
  const take = (o: unknown) => {
    if (isObj(o) && typeof o.id === 'string') {
      if (!out.has(o.id)) out.set(o.id, o)
    } else if (Array.isArray(o)) for (const x of o) take(x)
  }
  const t = pyStrip(pyStrip(text).replace(/(?:^|(?<=\n))```(?:json)?|```(?=\n|$)/g, ''))
  const whole = tryJson(t)
  if (whole.ok) take(whole.v)
  for (const raw of splitlines(t)) {
    let line = pyStrip(raw).replace(/,+$/, '')
    if (line.startsWith('[') && !line.startsWith('[{')) line = pyStrip(line.slice(1))
    if (line.endsWith(']') && !line.endsWith('}]') && line.split('[').length < line.split(']').length) line = pyStrip(line.slice(0, -1))
    if (!line || !'[{'.includes(line[0])) continue
    const r = tryJson(line)
    if (r.ok) take(r.v)
    else if (line.startsWith('[{') && !line.endsWith(']')) {
      const r2 = tryJson(line + ']')
      if (r2.ok) take(r2.v)
    } else if (line.startsWith('{') && line.endsWith('}]')) {
      const r2 = tryJson(line.slice(0, -1))
      if (r2.ok) take(r2.v)
    }
  }
  return out
}

// ---------------------------------------------------------------- validation (label_batch.clean_label)

const set = (s: string) => new Set(s.split(' '))
const FMT = set('runway backstage interview documentary tutorial review history news campaign lookbook lecture podcast vlog haul tryon grwm street_style red_carpet event fashion_film compilation other')
const COM = set('none selling sponsored brand_ad')
const USE = set('shows learn inspiration industry shopping entertainment')
const LVL = set('general beginner intermediate professional')
const TIME = set('breaking seasonal timeless')
const GEN = set('women men unisex kids mixed na')
const ENUM_LISTS: [string, Set<string>][] = [
  ['cat', set('apparel footwear bags jewelry watches eyewear accessories lingerie swimwear bridal makeup skincare haircare fragrance nails')],
  ['tier', set('couture luxury designer contemporary high_street vintage secondhand diy')],
  ['themes', set('business sustainability technology culture history craft body_inclusivity celebrity education art')],
  ['biz', set('earnings acquisition appointment retail supply_chain labor legal marketing funding')],
  ['body', set('plus_size petite tall mature teen pregnancy')],
]
const ENUM_ONE: [string, Set<string>][] = [
  ['live', set('runway launch talk tutorial chat shopping other')],
  ['milestone', set('debut farewell anniversary retrospective collab_launch')],
  ['price', set('budget mid premium luxury')],
]
const PEOPLE_ROLES = set('model celebrity stylist photographer journalist editor creator makeup_artist hairstylist artisan executive academic host other')
const CREDIT_ROLES = set('stylist casting set_design hair makeup music director photographer choreography creative_director other')
const STANCE = set('positive negative mixed neutral')
const TEXT_LISTS = ['designers', 'events', 'products', 'refs', 'collabs', 'retailers', 'markets', 'music']
const LOWER_LISTS = ['items', 'materials', 'techniques', 'styles', 'regions', 'topics', 'skin', 'look']
const BOOLS = ['reup', 'nsfw', 'diy']
const STRINGS = ['venue', 'city']
const map = (o: Record<string, string>) => new Map(Object.entries(o))
const FMT_SYN = map({ behind_the_scenes: 'backstage', bts: 'backstage', making_of: 'backstage', 'q&a': 'interview',
  qa: 'interview', talk: 'lecture', panel: 'lecture', show: 'runway', presentation: 'runway',
  fashion_show: 'runway', film: 'fashion_film', short_film: 'fashion_film', unboxing: 'haul',
  try_on_haul: 'tryon', street_snap: 'street_style', advertisement: 'campaign', ad: 'campaign',
  commercial: 'campaign', trailer: 'campaign', teaser: 'campaign', how_to: 'tutorial',
  makeover: 'tutorial', transformation: 'tutorial', documentary_series: 'documentary' })
const PEOPLE_SYN = map({ athlete: 'celebrity', actor: 'celebrity', actress: 'celebrity', singer: 'celebrity',
  musician: 'celebrity', rapper: 'celebrity', artist: 'other', influencer: 'creator',
  youtuber: 'creator', blogger: 'creator', content_creator: 'creator', ceo: 'executive',
  founder: 'executive', president: 'executive', professor: 'academic', curator: 'academic',
  historian: 'academic', researcher: 'academic', presenter: 'host', hair_stylist: 'hairstylist',
  makeup: 'makeup_artist', mua: 'makeup_artist', craftsman: 'artisan', craftsperson: 'artisan' })
const PEOPLE_TO_DESIGNERS = set('designer creative_director fashion_designer jewelry_designer founder_designer')
const PEOPLE_TO_CREDITS = map({ director: 'director', film_director: 'director', choreographer: 'choreography',
  composer: 'music', set_designer: 'set_design', casting_director: 'casting' })
const CREDIT_SYN = map({ makeup_artist: 'makeup', mua: 'makeup', hairstylist: 'hair', hair_stylist: 'hair',
  styling: 'stylist', fashion_stylist: 'stylist', set_designer: 'set_design', set: 'set_design',
  composer: 'music', music_director: 'music', sound: 'music', choreographer: 'choreography',
  casting_director: 'casting', photography: 'photographer', film_director: 'director',
  creative_direction: 'creative_director' })
const FASHION_GOODS = set('watches jewelry eyewear bags footwear')
const SEASON_LOOSE = /^(?:(Couture )?(SS|FW)\d{2}( Menswear)?)$/

/** label_batch._list */
function pyList(val: unknown, fn?: (s: string) => string, cap = 8): string[] {
  if (!Array.isArray(val)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const x0 of val) {
    if (typeof x0 !== 'string') continue
    let x = pyStrip(squash(x0))
    if (fn) x = fn(x)
    if (!x || seen.has(x.toLowerCase())) continue
    seen.add(x.toLowerCase())
    out.push(x)
  }
  return out.slice(0, cap)
}
const enumWord = (s: string) => s.toLowerCase().replaceAll(' ', '_').replaceAll('-', '_')
const uniq = <T>(a: T[]) => [...new Set(a)]

export type Person = { n: string; r: string }
export type Label = Record<string, unknown>

/** Returns [label, dropped values]. Never rejects a whole label over one off-list value (fmt falls back to "other"). */
export function cleanLabel(obj: Record<string, unknown>): [Label, string[]] {
  const dropped: string[] = []
  const lab: Label = {}
  for (const [k, allowed] of [['fmt', FMT], ['com', COM], ['lvl', LVL], ['time', TIME], ['gen', GEN]] as const) {
    const raw = obj[k]
    let v = pyStrip(pyStr(raw ?? '')).toLowerCase().replaceAll('-', '_').replaceAll(' ', '_')
    if (v === 'try_on') v = 'tryon'
    if (k === 'fmt' && !allowed.has(v) && FMT_SYN.has(v)) v = FMT_SYN.get(v)!
    if (allowed.has(v)) lab[k] = v
    else {
      if (raw !== undefined && raw !== null && raw !== '') dropped.push(`${k}:${pyStr(raw)}`)
      if (k === 'fmt') lab[k] = 'other'
    }
  }
  const rel = pyInt(obj.rel)
  if (rel === null) dropped.push(`rel:${pyStr(obj.rel)}`)
  else if (rel >= 0 && rel <= 3) lab.rel = rel
  lab.use = pyList(obj.use, (s) => s.toLowerCase()).filter((u) => USE.has(u))
  for (const [k, allowed] of ENUM_LISTS) {
    const vals = pyList(obj[k], enumWord)
    const keep = vals.filter((x) => allowed.has(x))
    for (const x of vals) if (!allowed.has(x)) dropped.push(`${k}:${x}`)
    if (keep.length) lab[k] = keep
  }
  for (const [k, allowed] of ENUM_ONE) {
    const v0 = obj[k]
    if (typeof v0 === 'string' && pyStrip(v0)) {
      const v = enumWord(pyStrip(v0))
      if (allowed.has(v)) lab[k] = v
      else dropped.push(`${k}:${v}`)
    }
  }
  const houses: string[] = []
  for (const h of pyList(obj.houses, normHouse, 12)) {
    if (isMedia(h)) dropped.push(`houses.media:${h}`)
    else houses.push(h)
  }
  if (houses.length) lab.houses = houses.slice(0, 8)
  const seasons: string[] = []
  for (const s of pyList(obj.seasons)) {
    const n = normSeason(s) || (SEASON_LOOSE.test(s) ? s : null)
    if (n) seasons.push(n)
    else dropped.push(`seasons:${s}`)
  }
  if (seasons.length) lab.seasons = uniq(seasons)
  const eras = pyList(obj.eras).map((e) => normEra(e) || e.toLowerCase())
  if (eras.length) lab.eras = uniq(eras)
  for (const k of TEXT_LISTS) {
    const v = pyList(obj[k])
    if (v.length) lab[k] = v
  }
  for (const k of LOWER_LISTS) {
    const v = pyList(obj[k], (s) => s.toLowerCase(), k !== 'topics' ? 8 : 4)
    if (v.length) lab[k] = v
  }
  const movedDesigners: string[] = []
  const movedCredits: Person[] = []
  const movedPeople: Person[] = [] // filled while walking credits, i.e. after people: kept as in the Python
  for (const [k, roles] of [['people', PEOPLE_ROLES], ['credits', CREDIT_ROLES]] as const) {
    const out: Person[] = []
    const seen = new Set<string>()
    for (const p of items(obj[k])) {
      if (!isObj(p) || typeof p.n !== 'string' || !pyStrip(p.n)) continue
      const n = pyStrip(squash(p.n))
      let r = enumWord(pyStrip(pyStr('r' in p ? p.r : 'other')))
      if (k === 'people') {
        if (PEOPLE_TO_DESIGNERS.has(r)) {
          movedDesigners.push(n)
          continue
        }
        if (PEOPLE_TO_CREDITS.has(r)) {
          movedCredits.push({ n, r: PEOPLE_TO_CREDITS.get(r)! })
          continue
        }
        r = PEOPLE_SYN.get(r) ?? r
      } else {
        if (r === 'model') {
          movedPeople.push({ n, r: 'model' })
          continue
        }
        r = CREDIT_SYN.get(r) ?? r
      }
      if (!roles.has(r)) {
        dropped.push(`${k}.role:${r}`)
        r = 'other'
      }
      const key = `${n.toLowerCase()}\u0000${r}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push({ n, r })
      }
    }
    if (k === 'people') out.push(...movedPeople.filter((p) => !seen.has(`${p.n.toLowerCase()}\u0000${p.r}`)))
    if (out.length) lab[k] = out.slice(0, 12)
  }
  if (movedDesigners.length) lab.designers = uniq([...((lab.designers as string[]) ?? []), ...movedDesigners]).slice(0, 8)
  if (movedCredits.length) {
    const credits = (lab.credits as Person[]) ?? []
    const have = new Set(credits.map((c) => `${c.n.toLowerCase()}\u0000${c.r}`))
    lab.credits = [...credits, ...movedCredits.filter((c) => !have.has(`${c.n.toLowerCase()}\u0000${c.r}`))]
  }
  if (lab.rel === 1 && ((lab.cat as string[]) ?? []).some((c) => FASHION_GOODS.has(c))) {
    lab.rel = 2 // watches, jewelry, eyewear, bags, shoes are fashion (prompt rev 2 says so too)
    dropped.push('rel:1->2 fashion goods')
  }
  const st: { h: string; s: string }[] = []
  for (const p of items(obj.stance)) {
    if (isObj(p) && typeof p.h === 'string' && STANCE.has(pyStr(p.s ?? '').toLowerCase())) {
      st.push({ h: normHouse(pyStrip(p.h)), s: pyStr(p.s).toLowerCase() })
    }
  }
  if (st.length) lab.stance = st.slice(0, 8)
  for (const k of BOOLS) if (obj[k] === true || pyStr(obj[k]).toLowerCase() === 'true') lab[k] = true
  for (const k of STRINGS) {
    const v = obj[k]
    if (typeof v === 'string' && pyStrip(v)) lab[k] = cpSlice(pyStrip(squash(v)), 120)
  }
  return [lab, dropped]
}

// ---------------------------------------------------------------- labels -> site fields (export_d1.label_view)

export const BEAUTY_CATS = set('makeup skincare haircare fragrance nails')
const TIME_TO_EVERGREEN = new Map([['timeless', 3], ['seasonal', 1], ['breaking', 0]])
const FACT_KEYS = ['designers', 'houses', 'seasons', 'events', 'people', 'credits', 'products', 'items', 'styles', 'eras', 'materials', 'techniques']
/** label key -> entity type, in per-video priority order (the first key wins a name's row in one video). */
export const ENTITY_KEYS_V2: [string, string][] = [
  ['designers', 'designer'], ['houses', 'house'], ['credits', 'credit'], ['people', 'person'], ['seasons', 'season'],
  ['events', 'event'], ['products', 'product'], ['items', 'item'], ['materials', 'material'], ['techniques', 'technique'],
  ['styles', 'style'], ['eras', 'era'], ['regions', 'region'], ['collabs', 'collab'], ['refs', 'ref'],
  ['retailers', 'retailer'], ['music', 'music'], ['venue', 'venue'], ['city', 'city'],
]
const TYPE_ORDER = new Map(ENTITY_KEYS_V2.map(([, t], i) => [t, i]))

/** export_d1._names: a label list (or one string) as clean names. */
function names(v: unknown): string[] {
  const a = typeof v === 'string' ? [v] : Array.isArray(v) ? v : []
  return a.filter((x): x is string => typeof x === 'string' && !!pyStrip(x)).map((x) => cpSlice(pyStrip(x), 120))
}

export function shelfOf(fmt: string | null, time: string | null, cats: string[]): string | null {
  if (fmt === 'runway') return 'runway'
  if (fmt === 'red_carpet') return 'red_carpet'
  if (fmt === 'interview') return 'interviews'
  if ((fmt === 'history' || fmt === 'documentary') && time === 'timeless') return 'history'
  if (cats.some((c) => BEAUTY_CATS.has(c))) return 'beauty'
  if (fmt === 'tutorial') return 'craft'
  return null
}

export function factsLine(lab: Label, maxChars = 240): string | null {
  const parts: string[] = []
  const seen = new Set<string>()
  for (const key of FACT_KEYS) {
    const vals = lab[key]
    const ns: unknown[] = (key === 'people' || key === 'credits') && Array.isArray(vals) ? vals.filter(isObj).map((p) => p.n) : names(vals)
    for (const n of ns.filter((x): x is string => typeof x === 'string' && !!pyStrip(x)).slice(0, 3)) {
      if (!seen.has(n.toLowerCase())) {
        seen.add(n.toLowerCase())
        parts.push(pyStrip(n))
      }
    }
  }
  return cpSlice(parts.join('; '), maxChars) || null
}

export type EntityRef = { type: string; name: string; role: string | null }

/** export_d1.label_entities (v2): [(type, name, role)] in priority order. */
export function labelEntities(lab: Label): EntityRef[] {
  const out: EntityRef[] = []
  for (const [key, type] of ENTITY_KEYS_V2) {
    const vals = lab[key]
    if (key === 'people' || key === 'credits') {
      for (const p of items(vals)) {
        if (isObj(p) && typeof p.n === 'string' && pyStrip(p.n)) {
          const role = typeof p.r === 'string' ? p.r : null
          out.push({ type, name: cpSlice(pyStrip(p.n), 120), role: cpSlice(role || 'other', 32) })
        } else if (typeof p === 'string' && pyStrip(p)) out.push({ type, name: cpSlice(pyStrip(p), 120), role: null })
      }
      continue
    }
    for (const name of names(vals)) out.push({ type, name, role: null })
  }
  return out
}

export type LabelView = {
  pv: string | null
  skip: 'selling' | 'rel0' | null
  channel_only: 0 | 1
  reup: 0 | 1
  fmt: string | null
  rel: number | null
  evergreen: number | null
  cats: string[]
  shelf: string | null
  facts: string | null
  entities: EntityRef[]
}

export const EMPTY_VIEW: LabelView = { pv: null, skip: null, channel_only: 0, reup: 0, fmt: null, rel: null, evergreen: null, cats: [], shelf: null, facts: null, entities: [] }

/** export_d1.label_view for a v2 label (null = not labeled: exported without a shelf, like the export). */
export function labelView(lab: Label | null): LabelView {
  if (!lab) return { ...EMPTY_VIEW, cats: [], entities: [] }
  const out: LabelView = { ...EMPTY_VIEW, pv: PROMPT_VERSION, cats: [], entities: [] }
  const fmt = typeof lab.fmt === 'string' ? lab.fmt : null
  const rel = asInt(lab.rel)
  if (lab.com === 'selling') return { ...out, skip: 'selling' }
  if (rel === 0) return { ...out, skip: 'rel0' }
  const cats = names(lab.cat).filter((c) => /^[a-z_]{2,20}$/.test(c))
  const live = lab.live
  const channelOnly = rel === 1 || live === 'chat' || live === 'shopping' || lab.nsfw === true
  const time = typeof lab.time === 'string' ? lab.time : null
  Object.assign(out, {
    fmt, rel, cats, channel_only: channelOnly ? 1 : 0, reup: lab.reup === true ? 1 : 0,
    evergreen: TIME_TO_EVERGREEN.get(time ?? '') ?? null,
    shelf: channelOnly ? null : shelfOf(fmt, time, cats),
  })
  out.facts = factsLine(lab)
  out.entities = labelEntities(lab)
  return out
}

/** export_d1.real_shorts for a labeled Short: the same rules as a long video (skip selling / rel 0, channel-only),
 *  then the Shorts label version and never a home shelf. */
export function shortView(lab: Label): LabelView {
  const lv = labelView(lab)
  return lv.skip ? lv : { ...lv, pv: SHORTS_PROMPT_VERSION, shelf: null }
}

// ---------------------------------------------------------------- live status (export_d1.live_status)

const LIVE_GUESS_DAYS = 2
export const LIVE_SHOP_RE = new RegExp(
  `live${S}*shopping|shopping${S}*live|live${S}*shop${B1}|ライブコマース|ライブショッピング|直播带货|直播帶貨|라이브${S}*커머스|라방`, 'iu')

export type LiveInput = {
  live_broadcast: string | null // snippet.liveBroadcastContent
  duration_sec: number | null
  is_live: number | null // pull_videos: liveBroadcastContent != none or duration 0
  published_at: string | null
  list_source?: string | null
  actual_start: string | null
}

/** 'live' | 'upcoming' | 'archive' | 'none', or null = not exported (stream ended, still processing). */
export function liveStatus(v: LiveInput, nowMs: number): string | null {
  const lb = (v.live_broadcast ?? '').toLowerCase() || null
  const dur = asInt(v.duration_sec)
  if (lb === 'live' || lb === 'upcoming') return lb
  if (asInt(v.is_live) === 1) {
    if (lb !== null) return null
    const cutoff = new Date(nowMs - LIVE_GUESS_DAYS * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    if ((v.published_at ?? '') >= cutoff) return dur === 0 ? 'live' : 'upcoming'
    return null
  }
  if (dur && dur > 0 && (v.list_source === 'UULV' || v.actual_start)) return 'archive'
  return 'none'
}

// ---------------------------------------------------------------- D1 keys (slugs, FTS rowids, CJK split)

/** unicodedata.combining(ch) != 0, via NFD reordering against marks of class 1 (U+0334) and 240 (U+0345). */
function combiningNonZero(ch: string): boolean {
  const reorders = (s: string) => s.normalize('NFD') !== s
  return reorders('a' + ch + '\u0334') || reorders('a\u0345' + ch)
}

/** export_d1.slugify: NFKD, drop combining marks, lower, runs of non-\w -> "-", strip "-_", 80 code points. */
export function slugify(name: string): string {
  const s = Array.from(name.normalize('NFKD'))
    .filter((ch) => !(/\p{M}/u.test(ch) && combiningNonZero(ch)))
    .join('')
    .toLowerCase()
  return cpSlice(stripChars(s.replace(/[^\p{L}\p{N}_]+/gu, '-'), '-_'), 80)
}

const CJK_RE = /([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f])/g // export_d1.CJK_RE
/** One token per CJK character so FTS5 unicode61 matches substrings (src/lib/db.ts ftsQuery does the same). */
export const cjkSplit = (s: string | null | undefined) => (s ? pyStrip(squash(s.replace(CJK_RE, ' $1 '))) : '')

const M64 = (1n << 64n) - 1n
const B2_IV = [0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n]
const B2_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4], [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13], [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11], [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5], [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
]
const rotr = (x: bigint, n: bigint) => ((x >> n) | (x << (64n - n))) & M64

/** BLAKE2b (RFC 7693), unkeyed, digest size `outlen` bytes. */
export function blake2b(data: Uint8Array, outlen: number): Uint8Array {
  const h = B2_IV.slice()
  h[0] ^= 0x01010000n ^ BigInt(outlen)
  const blocks = Math.max(1, Math.ceil(data.length / 128))
  let t = 0n
  for (let b = 0; b < blocks; b++) {
    const chunk = data.subarray(b * 128, b * 128 + 128)
    t += BigInt(chunk.length)
    const buf = new Uint8Array(128)
    buf.set(chunk)
    const dv = new DataView(buf.buffer)
    const m = Array.from({ length: 16 }, (_, i) => dv.getBigUint64(i * 8, true))
    const v = [...h, ...B2_IV]
    v[12] ^= t & M64
    v[13] ^= t >> 64n
    if (b === blocks - 1) v[14] ^= M64
    const G = (a: number, bb: number, c: number, d: number, x: bigint, y: bigint) => {
      v[a] = (v[a] + v[bb] + x) & M64
      v[d] = rotr(v[d] ^ v[a], 32n)
      v[c] = (v[c] + v[d]) & M64
      v[bb] = rotr(v[bb] ^ v[c], 24n)
      v[a] = (v[a] + v[bb] + y) & M64
      v[d] = rotr(v[d] ^ v[a], 16n)
      v[c] = (v[c] + v[d]) & M64
      v[bb] = rotr(v[bb] ^ v[c], 63n)
    }
    for (let r = 0; r < 12; r++) {
      const s = B2_SIGMA[r % 10]
      G(0, 4, 8, 12, m[s[0]], m[s[1]])
      G(1, 5, 9, 13, m[s[2]], m[s[3]])
      G(2, 6, 10, 14, m[s[4]], m[s[5]])
      G(3, 7, 11, 15, m[s[6]], m[s[7]])
      G(0, 5, 10, 15, m[s[8]], m[s[9]])
      G(1, 6, 11, 12, m[s[10]], m[s[11]])
      G(2, 7, 8, 13, m[s[12]], m[s[13]])
      G(3, 4, 9, 14, m[s[14]], m[s[15]])
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8]
  }
  const out = new Uint8Array(64)
  const dv = new DataView(out.buffer)
  h.forEach((x, i) => dv.setBigUint64(i * 8, x, true))
  return out.slice(0, outlen)
}

/** export_d1.fts_rowid: blake2b(video_id, digest_size=8) read big-endian, >> 1. Decimal string (63-bit). */
export function ftsRowid(videoId: string): string {
  const d = blake2b(new TextEncoder().encode(videoId), 8)
  let n = 0n
  for (const byte of d) n = (n << 8n) | BigInt(byte)
  return String(n >> 1n)
}

// ---------------------------------------------------------------- D1 rows

/** Per-video entity rows as the export writes them: first key wins a slug, empty slugs dropped, role squashed. */
export type VideoEntityRow = { slug: string; type: string; name: string; role: string | null }
export function videoEntityRows(entities: EntityRef[]): VideoEntityRow[] {
  const seen = new Set<string>()
  const out: VideoEntityRow[] = []
  for (const e of entities) {
    const slug = slugify(e.name)
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    const role = e.role ? cpSlice(pySplit(e.role).join(' '), 32) || null : null
    out.push({ slug, type: e.type, name: e.name, role })
  }
  return out
}

export type VideoFields = {
  video_id: string
  channel_id: string
  title: string | null
  description: string | null
  published_at: string | null
  duration_sec: number | null
  view_count: number | null
  has_caption: number | null
  thumbnail: string | null
  scheduled_start: string | null
  actual_start: string | null
  mfk: number | null
}

/** The D1 videos row (export_d1 vcols) for one video, its channel and label view. */
export function videoRow(v: VideoFields, ch: { tier: string | null; band_rank: number }, lv: LabelView, liveStatus: string) {
  return {
    video_id: v.video_id,
    channel_id: v.channel_id,
    title: v.title,
    description: cpSlice(v.description ?? '', DESC_MAX),
    published_at: v.published_at,
    duration_sec: v.duration_sec,
    view_count: v.view_count,
    has_caption: v.has_caption,
    thumbnail: v.thumbnail,
    tier: ch.tier,
    band_rank: ch.band_rank,
    content_type: lv.fmt,
    is_commercial: null,
    fashion_relevance: lv.rel,
    evergreen: lv.evergreen,
    quality: null,
    summary_en: null,
    summary_zh: null,
    sub_langs: null,
    live_status: liveStatus,
    scheduled_start: v.scheduled_start,
    actual_start: v.actual_start,
    label_v: lv.pv,
    channel_only: lv.channel_only,
    reup: lv.reup,
    cats: lv.cats.join(',') || null,
    shelf: lv.shelf,
    facts: lv.facts,
    mfk: v.mfk,
  }
}
export type VideoRow = ReturnType<typeof videoRow>

/** The FTS row [rowid, video_id, title, description, summary_en, summary_zh]: v2 has no summaries, so summary_en
 *  carries the names line (export_d1: cjk_split(summary_en or facts)). `description` is the stored (1500-char) one. */
export function ftsRow(videoId: string, title: string | null, description: string | null, facts: string | null,
  summaryEn: string | null = null, summaryZh: string | null = null) {
  return [ftsRowid(videoId), videoId, cjkSplit(title), cjkSplit(cpSlice(description ?? '', FTS_DESC_MAX)),
    cjkSplit(summaryEn || facts), cjkSplit(summaryZh)] as const
}

// ---------------------------------------------------------------- entity aggregates (export_d1.Ent)

type Counts = [string, number][]
const bump = (c: Counts, k: string, by: number) => {
  const i = c.findIndex(([x]) => x === k)
  if (i >= 0) c[i][1] += by
  else if (by > 0) c.push([k, by])
  return c.filter(([, n]) => n > 0)
}
const sortDesc = (c: Counts) => [...c].sort((a, b) => b[1] - a[1])
const objJson = (c: Counts) => '{' + c.map(([k, n]) => `${JSON.stringify(k)}:${n}`).join(',') + '}'

/** Ent.best_type: most videos, ties -> the earlier label key. */
export function bestType(types: Counts): string {
  let best = types[0]
  for (const t of types) {
    if (t[1] > best[1] || (t[1] === best[1] && (TYPE_ORDER.get(t[0]) ?? 0) < (TYPE_ORDER.get(best[0]) ?? 0))) best = t
  }
  return best[0]
}

/** Ent.facets: null when one type and no roles; else {"t": types by count, "r": top 6 roles}. */
export function facetsJson(types: Counts, roles: Counts): string | null {
  if (types.length <= 1 && !roles.length) return null
  return `{"t":${objJson(sortDesc(types))}${roles.length ? `,"r":${objJson(sortDesc(roles).slice(0, 6))}` : ''}}`
}

function parseFacets(f: string | null, type: string, count: number): { t: Counts; r: Counts } {
  if (f) {
    try {
      const o = JSON.parse(f) as { t?: Record<string, number>; r?: Record<string, number> }
      return { t: Object.entries(o.t ?? {}), r: Object.entries(o.r ?? {}) }
    } catch {
      /* fall through */
    }
  }
  return { t: count > 0 ? [[type, count]] : [], r: [] }
}

export type EntityRow = { slug: string; type: string; name: string; count: number; facets: string | null }

/** A new entity page from the listed videos that carry the name (export_d1 Ent over those rows, in order). */
export function newEntity(slug: string, rows: { type: string; name: string; role: string | null }[]): EntityRow {
  let t: Counts = []
  let r: Counts = []
  const ns: Counts = []
  for (const x of rows) {
    t = bump(t, x.type, 1)
    const i = ns.findIndex(([k]) => k === x.name)
    if (i >= 0) ns[i][1]++
    else ns.push([x.name, 1])
    if (x.role) r = bump(r, x.role, 1)
  }
  let name = ns[0][0]
  let top = ns[0][1]
  for (const [k, n] of ns) if (n > top) [name, top] = [k, n]
  return { slug, type: bestType(t), name, count: rows.length, facets: facetsJson(t, r) }
}

/** +1 / -1 listed video on an existing entity page: count, facets and the main type follow; the name stays. */
export function adjustEntity(e: EntityRow, x: { type: string; role: string | null }, by: 1 | -1): EntityRow {
  const f = parseFacets(e.facets, e.type, e.count)
  const t = bump(f.t, x.type, by)
  const r = x.role ? bump(f.r, x.role, by) : f.r
  const count = Math.max(0, e.count + by)
  return { ...e, count, type: t.length ? bestType(t) : e.type, facets: facetsJson(t, r) }
}
