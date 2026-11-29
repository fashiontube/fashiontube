// /lab: the pure part (no imports, only erasable TypeScript, so `node src/lab/lab.test.mjs` runs it directly).
//   parseQuestion   question -> shape signals (path / board / syllabus), years, minutes a day, the topic words left
//   decideShape     signals + the entity found in the library -> the shape (null = no strong signal: the model picks)
//   pickPath        ranked videos -> 5–8 in a deliberate order (background, shows, criticism, people, craft, now)
//   pickBoard       season-tagged videos of one house -> rows (seasons or years) × show / backstage / review
//   pickSyllabus    ranked tutorials -> beginner-first order, series kept together; packSyllabus -> weeks of days
//   mockLine        the line under each video when no model writes it (dev mock, or the model failed): built only
//                   from the video's format and tagged names, so it never states anything the labels do not
// Ranking never uses YouTube view or like counts (Developer Policies III.E.4): relevance order from the existing
// retrieval, the channel vetting score, format, title words and tags only.

export type Shape = 'path' | 'board' | 'syllabus'
export const SHAPES: Shape[] = ['path', 'board', 'syllabus']

export type Parsed = {
  /** the strongest signal in the words; null = none (decideShape may still find a board) */
  hint: Shape | null
  /** the question with the shape wording removed: the topic words (search text and entity lookup) */
  rest: string
  years: [number, number] | null
  gender: 'women' | 'men' | null
  /** minutes a day (syllabus) */
  minutes: number | null
  weeks: number | null
  daysPerWeek: number | null
  beginner: boolean
  /** how many of show / backstage / review the question names */
  columns: number
  seasonWords: boolean
  /** "learn / teach me" (also in Chinese): with a technique as the subject, a course rather than a path */
  learn: boolean
  /** English the glossary added for Chinese words (the Chinese for pattern making -> pattern cutting): the search text when no entity matched */
  glossed: string[]
}

const YEAR_RANGE = /((?:19|20)\d{2})\s*(?:-|–|—|~|～|to|through|thru|until|till|至|到)\s*((?:19|20)?\d{2})(?!\d)/i
const SEASON_RANGE = /\b(?:SS|FW|AW)\s?['’]?(\d{2})\s*(?:-|–|—|to|至|到)\s*(?:SS|FW|AW)\s?['’]?(\d{2})\b/i
const ONE_YEAR = /(?<!\d)((?:19|20)\d{2})(?!\d)/
// units in the eleven UI languages (minutos, minutes, Minuten, minuti, and the Chinese, Japanese, Korean, Arabic ones …)
const MINUTES = /(\d{1,3})\s*(?:-\s*)?(?:min(?:ut[a-z]*|s)?\.?(?![a-z])|分钟|分鐘|分(?!析)|분|دقيقة|دقائق)/i
const HOURS = /(\d{1,2}(?:\.\d)?)\s*(?:-\s*)?(?:h\b|hrs?\b|hours?\b|horas?\b|heures?\b|stunden?\b|ore\b|小时|小時|時間|시간|ساعات|ساعة)/i
const PER_WEEK = /(?:a|per|each|every)\s+week|weekly|每周|每週|每星期|一周|一週/i
const WEEKS = /(\d{1,2})\s*(?:-\s*)?(?:weeks?\b|wks?\b|周|週|个星期|個星期|星期)/i
const DAYS_PER_WEEK = /(\d)\s*days?\s*(?:a|per|each)\s*week|每周\s*(\d)\s*天|每週\s*(\d)\s*天/i
const EVERY_DAY = /every\s*day|7\s*days\s*a\s*week|天天/i
const SYLLABUS_WORDS = /\b(?:syllabus|curriculum|course|study plan|lesson plan|lessons|teach me|step[- ]by[- ]step plan|curso|cours|kurs|corso)\b|课程|課程|学习计划|學習計畫|學習計劃|课表|課表|每天|每日|講座|강좌|دورة/i
const BEGINNER = /from (?:zero|scratch|nothing)|\b(?:beginners?|newbie|novice|basics|complete beginner|principiantes?|iniciantes?|principianti|anf[äa]nger)\b|desde cero|do zero|da zero|de z[ée]ro|d[ée]butants?|von null|零基础|零基礎|从零|從零|入门|入門|新手|小白|初心者|ゼロから|초보|처음부터|المبتدئين|من الصفر/i
const PATH_WORDS = /where (?:do|should|can|would) (?:i|one) (?:start|begin)|(?:get|got|getting) into|new to|\bintro(?:duction)? to\b|\bstarter\b|beginner['’]?s guide|\bpath\b|\bessentials\b|must[- ]watch|\bcrash course\b|por d[óo]nde empiezo|par où commencer|wo fange ich an|da dove (?:comincio|inizio)|por onde come[çc]o|入门|入門|从哪|從哪|路径|路徑|入坑|どこから|어디서부터|من أين أبدأ/i
const LEARN = /\b(?:learn|learning|teach)\b|学|學/i
const SHOW_WORD = /\b(?:shows?|runways?|catwalks?|d[ée]fil[ée]s?|sfilat[ae]|desfiles?|schauen)\b|秀|ショー|쇼|عروض/i
const BACKSTAGE_WORD = /\bbackstage\b|behind the scenes|后台|後台/i
const REVIEW_WORD = /\breviews?\b|\bcritics?\b|\bcritique\b|\bcriticism\b|评论|評論|点评|點評|评价|評價/i
const SEASON_WORDS = /\b(?:each|every|per|by) season\b|season by season|seasons?\b|temporada (?:por|a) temporada|saison par saison|saison für saison|stagione per stagione|每季|每一季|逐季|各季|シーズンごと|시즌별|موسمًا بعد موسم/i
const WOMEN = /\b(?:women|womens|women['’]s|womenswear|woman|ladies|femme|donna|damen|mujer)\b|女装|女裝|女士/i
const MEN = /\b(?:men|mens|men['’]s|menswear|man|homme|hommes|uomo|herren|hombre)\b|男装|男裝|男士|メンズ/i

/** Filler that frames the question but is not its topic. */
const FILLER = [
  /\bi(?:['’]m| am)?\s+(?:just\s+)?(?:got|get|getting|gotten)\s+into\b/gi,
  /\bwhere (?:do|should|can|would) (?:i|one) (?:start|begin)(?: with)?\b/gi,
  /\bhow (?:do|should|can) i (?:start|begin|get into|learn)\b/gi,
  /\bi(?:['’]m| am) new to\b/gi,
  /\b(?:for|as an?|complete|total|absolute) beginners?\b/gi,
  /\bfrom (?:zero|scratch|nothing)\b/gi,
  /\b(?:a|per|each|every) (?:day|week)\b/gi,
  /\b(?:the|and|or|for|of|in|with|a|an|to|me|my|i|just|please|give|show|make|build|want|need)\b/gi,
  /\b(?:each|every|per|by) season\b|\bseason by season\b|\bseasons?\b/gi,
  /\b(?:syllabus|curriculum|course|study plan|lesson plan|lessons|teach)\b/gi,
  /\b(?:path|essentials|must[- ]watch|crash|guide|intro(?:duction)?|starter)\b/gi,
  /\b(?:shows?|runways?|catwalks?|backstage|reviews?|critics?|critique|criticism|behind the scenes)\b/gi,
  /\b(?:women|womens|women['’]s|womenswear|woman|ladies|men|mens|men['’]s|menswear|man)\b/gi,
  /\b(?:start|begin|learn|learning|watch|daily|everyday|basics)\b/gi,
  /从哪(?:里|儿)?(?:开始|入手|看起)?|從哪(?:裡|兒)?(?:開始|入手|看起)?|刚刚|剛剛|刚|剛|喜欢上|喜歡上|迷上|入坑|入门|入門|零基础|零基礎|从零开始|從零開始|从零|從零|学习|學習|每天|每日|每一季|每季|逐季|各季|女装|女裝|男装|男裝|后台|後台|评论|評論|点评|點評|秀场|秀場|秀|课程|課程|计划|計畫|怎么|怎麼|我/g,
]

/** Common Chinese terms -> the English the labels and most titles use (added to the topic words, so the keyword side
 *  of retrieval and the entity lookup work for zh / zh-Hant questions too; vectors match across languages anyway). */
const GLOSSARY: [RegExp, string][] = [
  [/打版|制版|製版|纸样|紙樣|版型/, 'pattern cutting'],
  [/立裁|立体裁剪|立體裁剪/, 'draping'],
  [/西装|西裝|裁缝|裁縫|定制|訂製/, 'tailoring'],
  [/高定|高级定制|高級訂製|高級定製/, 'haute couture'],
  [/解构|解構/, 'deconstruction'],
  [/缝纫|縫紉/, 'sewing'],
  [/刺绣|刺繡/, 'embroidery'],
  [/化妆|化妝|彩妆|彩妝/, 'makeup'],
  [/古着|古著/, 'vintage'],
  [/马吉拉|馬吉拉/, 'Margiela'],
  [/普拉达|普拉達/, 'Prada'],
  [/香奈儿|香奈兒/, 'Chanel'],
  [/迪奥|迪奧/, 'Dior'],
  [/川久保玲/, 'Rei Kawakubo'],
  [/安特卫普六君子|安特衛普六君子|安特卫普六人|安特衛普六人/, 'Antwerp Six'],
  [/德赖斯|德賴斯|德里斯·范诺顿|德里斯·范諾頓/, 'Dries Van Noten'],
  [/山本耀司/, 'Yohji Yamamoto'],
]

const clampN = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
const fullYear = (a: number, b: string) => (b.length === 2 ? Math.floor(a / 100) * 100 + Number(b) : Number(b))

export function parseQuestion(question: string): Parsed {
  const q = question.normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, 500)
  let rest = q
  const cut = (re: RegExp) => {
    rest = rest.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'), ' ')
  }

  let years: [number, number] | null = null
  const yr = YEAR_RANGE.exec(q)
  const sr = SEASON_RANGE.exec(q)
  if (yr) {
    const a = Number(yr[1])
    const b = fullYear(a, yr[2])
    if (b >= a && b - a <= 30) years = [a, b]
    cut(YEAR_RANGE)
  } else if (sr) {
    years = [2000 + Number(sr[1]), 2000 + Number(sr[2])]
    if (years[1] < years[0]) years = null
    cut(SEASON_RANGE)
  } else {
    const one = ONE_YEAR.exec(q)
    if (one) {
      years = [Number(one[1]), Number(one[1])]
      cut(ONE_YEAR)
    }
  }

  let minutes: number | null = null
  const mm = MINUTES.exec(q)
  const hh = mm ? null : HOURS.exec(q)
  const tm = mm ?? hh
  if (mm) minutes = Number(mm[1])
  else if (hh) minutes = Math.round(Number(hh[1]) * 60)
  // "2 hours a week" (or the same in Chinese): the words right around the amount say per week (spread over 5 days)
  if (tm && PER_WEEK.test(q.slice(Math.max(0, tm.index - 6), tm.index + tm[0].length + 14))) minutes = Math.round((minutes ?? 0) / 5)
  if (minutes != null) minutes = clampN(minutes, 10, 120)
  cut(MINUTES)
  cut(HOURS)
  const wk = WEEKS.exec(q)
  const weeks = wk ? clampN(Number(wk[1]), 1, 4) : null
  cut(WEEKS)
  const dw = DAYS_PER_WEEK.exec(q)
  const daysPerWeek = dw ? clampN(Number(dw[1] ?? dw[2] ?? dw[3]), 1, 7) : EVERY_DAY.test(q) ? 7 : null

  const gender = WOMEN.test(q) ? 'women' : MEN.test(q) ? 'men' : null
  const columns = [SHOW_WORD, BACKSTAGE_WORD, REVIEW_WORD].filter((re) => re.test(q)).length
  const seasonWords = SEASON_WORDS.test(q)
  const beginner = BEGINNER.test(q)

  for (const re of FILLER) cut(re)
  const glossed = GLOSSARY.filter(([re]) => re.test(rest)).map(([, en]) => en)
  rest = [rest, ...glossed]
    .join(' ')
    .replace(/[?？!！.,，。:：;；()（）"“”'‘’、·|/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  let hint: Shape | null = null
  if (minutes != null || weeks != null || SYLLABUS_WORDS.test(q)) hint = 'syllabus'
  else if ((years && (columns >= 1 || seasonWords)) || (columns >= 2 && seasonWords)) hint = 'board'
  else if (PATH_WORDS.test(q)) hint = 'path'
  return { hint, rest, years, gender, minutes, weeks, daysPerWeek, beginner, columns, seasonWords, learn: LEARN.test(q), glossed }
}

/** Entity types that can anchor a board (rows of seasons need a house or a designer). */
export const BOARD_TYPES = ['house', 'designer']

/**
 * The shape for a question. A board needs a house or designer from the library; a year range plus such a name is a
 * board even without column words ("Prada 2012–2016"); "learn …" about a technique is a syllabus. null = no strong
 * signal: a path, unless the one topic call (made only when the library has no entity for the subject) says otherwise.
 */
export function decideShape(p: Parsed, entityType: string | null): Shape | null {
  const anchor = entityType != null && BOARD_TYPES.includes(entityType)
  if (p.hint === 'syllabus') return 'syllabus'
  if (p.hint === 'board') return anchor ? 'board' : 'path'
  if (p.hint === 'path') return 'path'
  if (anchor && p.years && p.years[1] > p.years[0]) return 'board'
  if (anchor && p.columns >= 2) return 'board'
  // "Prada shows season by season": a house or designer, a show word and "season by season" (the entity page's link)
  if (anchor && p.seasonWords && p.columns >= 1) return 'board'
  if (p.hint == null && entityType === 'technique' && p.learn) return 'syllabus'
  return p.hint
}

// ---------------------------------------------------------------- entity lookup candidates

export const slugify = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

/** Short forms people type -> the library's entity slug (the labeler's house aliases, docs/LABELS.md). */
export const ALIASES: Record<string, string> = {
  margiela: 'maison-margiela',
  mmm: 'maison-margiela',
  ysl: 'saint-laurent',
  'yves-saint-laurent': 'saint-laurent',
  cdg: 'comme-des-garcons',
  lv: 'louis-vuitton',
  mcqueen: 'alexander-mcqueen',
  'christian-dior': 'dior',
  'dolce-gabbana': 'dolce-and-gabbana',
  'd-and-g': 'dolce-and-gabbana',
}

/** 1–4 word n-grams of the topic words (Latin runs), longest first, as slugs; aliases added. */
export function ngramSlugs(rest: string): { slug: string; text: string; words: number }[] {
  const words = rest.match(/[\p{L}\p{N}][\p{L}\p{N}'’&.-]*/gu)?.filter((w) => !/^\p{Script=Han}+$/u.test(w)) ?? []
  const out: { slug: string; text: string; words: number }[] = []
  const seen = new Set<string>()
  for (let n = Math.min(4, words.length); n >= 1; n--) {
    for (let i = 0; i + n <= words.length; i++) {
      const text = words.slice(i, i + n).join(' ')
      const slug = slugify(text)
      if (slug.length < 2 || seen.has(slug)) continue
      seen.add(slug)
      out.push({ slug, text, words: n })
      const alias = ALIASES[slug]
      if (alias && !seen.has(alias)) {
        seen.add(alias)
        out.push({ slug: alias, text, words: n })
      }
    }
  }
  return out.slice(0, 40)
}

export type EntityHit = { slug: string; type: string; name: string; count: number }

const TYPE_RANK: Record<Shape, string[]> = {
  board: ['house', 'designer'],
  syllabus: ['technique', 'item', 'material', 'style', 'era', 'house', 'designer'],
  path: ['house', 'designer', 'style', 'era', 'technique', 'person', 'event', 'item', 'material', 'credit', 'collab', 'venue', 'ref'],
}

/** Best entity among the lookups: allowed type for the shape (any of them when the shape is open), longest n-gram,
 *  then type order, then the most videos (a board: type order first, so a house beats its designer). Entities with
 *  fewer than 3 videos are noise ("ref" leftovers). A single word that is part of a longer capitalized name in the
 *  question (`rest`) is not taken when the full name is not an entity. */
/** Runs of 2+ capitalized Latin words ("Inge Grognard", "Ann Demeulemeester"): a proper name as the viewer wrote it. */
const nameRuns = (rest: string) => [...rest.matchAll(/\b\p{Lu}[\p{L}'’.-]*(?:\s+(?:van|von|de|der|des|du|la|le|di|da|\p{Lu}[\p{L}'’.-]*))+/gu)].map((m) => m[0])

export function pickEntity(
  cands: { slug: string; text: string; words: number }[],
  found: EntityHit[],
  shape: Shape | null,
  rest = '',
): (EntityHit & { text: string }) | null {
  const by = new Map(found.map((e) => [e.slug, e]))
  const types = shape ? TYPE_RANK[shape] : [...new Set([...TYPE_RANK.board, ...TYPE_RANK.path, ...TYPE_RANK.syllabus])]
  let best: (EntityHit & { text: string; words: number }) | null = null
  for (const c of cands) {
    const e = by.get(c.slug)
    if (!e || e.count < 3 || !types.includes(e.type)) continue
    const rank = types.indexOf(e.type) - (best ? types.indexOf(best.type) : 0)
    // a board anchors on the house when both a house and its designer are named ("Phoebe Philo Celine 2010–2017")
    const better = !best || (shape === 'board' && rank !== 0 ? rank < 0 : c.words > best.words || (c.words === best.words && (rank < 0 || (rank === 0 && e.count > best.count))))
    if (better) best = { ...e, text: c.text, words: c.words }
  }
  if (!best) return null
  // one word of a longer name the library does not know ("Inge" of "Inge Grognard" would bring IWC Inge watches):
  // no entity, so the subject is searched by its full name instead
  if (best.words === 1 && rest) {
    const me = norm(best.text)
    const known = found.filter((e) => e.count >= 3 && e.slug !== best!.slug).map((e) => norm(e.name).split(/\s+/))
    for (const run of nameRuns(rest)) {
      const words = norm(run).split(/\s+/)
      if (words.length < 2 || !words.includes(me)) continue
      // the other words of the name are another known name ("Phoebe Philo Celine"): fine; unknown ("Grognard"): not
      const others = words.filter((w) => w !== me && !['van', 'von', 'de', 'der', 'des', 'du', 'la', 'le', 'di', 'da'].includes(w))
      if (others.length && !others.every((w) => known.some((k) => k.includes(w)))) return null
    }
  }
  return { slug: best.slug, type: best.type, name: best.name, count: best.count, text: best.text }
}

// ---------------------------------------------------------------- shared row type (a subset of ai/retrieve VideoRow)

export type Row = {
  video_id: string
  title: string | null
  duration_sec: number | null
  tier: string | null
  band_rank: number | null
  content_type: string | null
  evergreen?: number | null
  facts?: string | null
  channel_id: string
  channel_name: string | null
  channel_score?: number | null
  is_short?: number | null
  live_status?: string | null
  published_at?: string | null
}

const norm = (s: string | null | undefined) =>
  (s ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
const titleKey = (s: string | null) => norm(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const playable = (r: Row) => !r.is_short && r.live_status !== 'live' && r.live_status !== 'upcoming'

// ---------------------------------------------------------------- path

/** Order of a "where do I start" path, by format: background, the clothes, a critic's reading, the people, craft, now. */
export function pathStage(fmt: string | null | undefined): number {
  switch (fmt) {
    case 'history':
    case 'documentary':
      return 0
    case 'runway':
    case 'fashion_film':
    case 'lookbook':
    case 'campaign':
      return 1
    case 'review':
    case 'compilation':
      return 2
    case 'interview':
    case 'podcast':
    case 'lecture':
      return 3
    case 'tutorial':
    case 'backstage':
      return 4
    default:
      return 5
  }
}
const PATH_QUOTA = [2, 2, 2, 2, 1, 1]
/** Craft in a "getting into" path only from the craft-minded tiers (a sneaker-custom tutorial is not where to start). */
const CRAFT_TIERS = new Set(['C', 'W', 'Q', 'R'])
const PATH_GOOD_TIERS = new Set(['A', 'B', 'S', 'Q'])

/**
 * 3–8 videos from a relevance-ranked list (already filtered to relevant ones: fewer, right videos beat a full list):
 * per stage a small quota, at most 2 per channel, no near-duplicate titles, clips under 90 s only if the list would
 * be under `min`. Returned in stage order, (nudged) relevance order inside a stage. `why` collects, per video, why it
 * was picked or left out (the admin debug view).
 */
export function pickPath(ranked: Row[], max = 8, min = 3, why?: Map<string, string>): Row[] {
  const used = new Map<number, number>()
  const perChannel = new Map<string, number>()
  const titles = new Set<string>()
  const picked: { r: Row; stage: number; i: number }[] = []
  const take = (r: Row, i: number, stage: number) => {
    picked.push({ r, stage, i })
    used.set(stage, (used.get(stage) ?? 0) + 1)
    perChannel.set(r.channel_id, (perChannel.get(r.channel_id) ?? 0) + 1)
    titles.add(titleKey(r.title))
  }
  const no = (r: Row, reason: string) => {
    if (why && !why.has(r.video_id)) why.set(r.video_id, reason)
    return false
  }
  const ok = (r: Row, minDur: number) =>
    picked.some((p) => p.r.video_id === r.video_id)
      ? false
      : !playable(r)
        ? no(r, 'live_or_short')
        : (r.duration_sec ?? 0) < minDur
          ? no(r, `clip_under_${minDur}s`)
          : (perChannel.get(r.channel_id) ?? 0) >= 2
            ? no(r, 'channel_has_2')
            : titles.has(titleKey(r.title))
              ? no(r, 'same_title')
              : true
  // relevance order, nudged toward substance: a 2-minute clip is a poor first step, a 10-minute piece from the history,
  // criticism, documentary or museum tiers a good one (a factor on the rank weight: a nudge of a few places, never a
  // video from deep down the list over the top ones)
  const order = ranked
    .map((r, i) => {
      const d = r.duration_sec ?? 0
      return { r, s: (1 / (1 + i / 12)) * (1 + (d >= 360 ? 0.3 : d < 180 ? -0.3 : 0) + (PATH_GOOD_TIERS.has(r.tier ?? '') ? 0.15 : 0)) }
    })
    .sort((a, b) => b.s - a.s)
    .map((x) => x.r)
  order.forEach((r, i) => {
    if (picked.length >= max) return void no(r, 'path_full')
    if (!ok(r, 90)) return
    const stage = pathStage(r.content_type)
    if (stage === 4 && !CRAFT_TIERS.has(r.tier ?? '')) return void no(r, 'craft_outside_craft_tiers')
    if (stage === 5 && r.content_type !== 'news') return void no(r, 'format_only_fills') // "where it stands now"; vlogs and the rest only fill a short path
    if ((used.get(stage) ?? 0) < PATH_QUOTA[stage]) take(r, i, stage)
    else no(r, `stage_${stage}_full`)
  })
  // too short: relax the quotas, then the clip length
  for (const minDur of [90, 30]) {
    order.forEach((r, i) => {
      if (picked.length < min && ok(r, minDur)) take(r, i, pathStage(r.content_type))
    })
  }
  if (why) for (const p of picked) why.set(p.r.video_id, `picked_stage_${p.stage}`)
  return picked.sort((a, b) => a.stage - b.stage || a.i - b.i).map((p) => p.r)
}

// ---------------------------------------------------------------- relevance: what ties a candidate to the question

const ANCHOR_STOP = new Set(
  'the and for with from into about what who how why when where which does did was were are is its his her their this that these those than then fashion style styles designer designers brand brands video videos history story change changed changes influence work works start begin learn'.split(
    ' ',
  ),
)
const CJK_RUN = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]{2,}/g
const hayOf = (r: { title?: string | null; facts?: string | null }) => ` ${norm(r.title).replace(/[^\p{L}\p{N}]+/gu, ' ')} | ${norm(r.facts).replace(/[^\p{L}\p{N}]+/gu, ' ')} `

/** Topic words a title must carry: Latin words of 3+ letters (or with a digit) minus question and genre words, and CJK runs. */
export function topicWords(topic: string): string[] {
  const t = norm(topic)
  const latin = (t.match(/[\p{Script=Latin}\p{N}]+/gu) ?? []).filter((w) => (w.length >= 3 || /\d/.test(w)) && !ANCHOR_STOP.has(w))
  const cjk = t.match(CJK_RUN) ?? []
  return [...new Set([...latin, ...cjk])].slice(0, 6)
}

/** phrases: the subject's names; related: related names the library knows; words: the topic words (all of them
 *  for 1–2 words, any `need` of a longer topic). */
export type Anchors = { phrases: string[]; related: string[]; words: string[]; need: number }

const phraseOf = (n: string) => norm(n).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/** What ties a video to the question: the subject's name or words, or a related name, in its title or tags. */
export function buildAnchors(topic: string, names: string[], related: string[] = []): Anchors {
  const phrases = [...new Set(names.map(phraseOf).filter((n) => n.length >= 3))]
  const rel = [...new Set(related.map(phraseOf).filter((n) => n.length >= 3 && !phrases.includes(n)))]
  const words = topicWords(topic)
  return { phrases, related: rel, words, need: Math.min(2, words.length) }
}

/** The anchor that ties this row ("subject: …" / "related: …", for the debug view), or null. Title and tags only: a
 *  passing mention in a description is not enough on its own (the vector score can still keep such a video). */
export function tieOf(r: { title?: string | null; facts?: string | null }, a: Anchors): string | null {
  const hay = hayOf(r)
  for (const p of a.phrases) if (hay.includes(` ${p} `)) return `subject: ${p}`
  if (a.need) {
    const hit = a.words.filter((w) => (/^[\p{Script=Latin}\p{N}]+$/u.test(w) ? hay.includes(` ${w} `) : hay.includes(w)))
    if (hit.length >= a.need) return `subject: ${hit.join('+')}`
  }
  for (const p of a.related) if (hay.includes(` ${p} `)) return `related: ${p}`
  return null
}

/** How directly the title (not the tags) names the subject: 2 the subject itself, 1 a related name, 0 neither. Ranks
 *  the kept videos: one about Galliano that lists Maison Margiela only in its tags is relevant, but not where a
 *  Margiela path starts. */
export function titleTie(r: { title?: string | null }, a: Anchors): number {
  const t = tieOf({ title: r.title, facts: null }, a)
  return !t ? 0 : t.startsWith('subject') ? 2 : 1
}

/**
 * FTS5 MATCH for /lab: each search text becomes an AND of its words (each quoted, no prefix: "rei"* would match
 * reign, reina …), a CJK run a phrase of single characters (as the exporter splits them), the texts OR'ed.
 * null when nothing is searchable.
 */
export function labMatch(texts: string[]): string | null {
  const groups: string[] = []
  for (const text of texts.slice(0, 6)) {
    const t = text.normalize('NFKC').toLowerCase()
    const terms = [
      ...(t.match(/[\p{Script=Latin}\p{N}]+/gu) ?? []).filter((w) => (w.length >= 2 || /\d/.test(w)) && !ANCHOR_STOP.has(w)).map((w) => `"${w}"`),
      ...(t.match(CJK_RUN) ?? []).map((run) => `"${[...run].join(' ')}"`),
    ].slice(0, 6)
    if (terms.length) groups.push(terms.length > 1 ? `(${terms.join(' ')})` : terms[0])
  }
  return groups.length ? [...new Set(groups)].join(' OR ') : null
}

// ---------------------------------------------------------------- board

export type Col = 'show' | 'backstage' | 'review'
export const COLS: Col[] = ['show', 'backstage', 'review']
export type BoardRowSpec = { key: string; label: string; year: number; half: 'ss' | 'fw' | null }

/** SS and FW rows for each year (collection names: SS14 is shown in Sep 2013, FW14 in Feb 2014), at most 8 years. */
export function seasonRows(from: number, to: number): BoardRowSpec[] {
  const a = Math.max(from, to - 7)
  const out: BoardRowSpec[] = []
  for (let y = a; y <= to; y++) {
    const yy = String(y % 100).padStart(2, '0')
    out.push({ key: `ss${yy}`, label: `SS${yy}`, year: y, half: 'ss' }, { key: `fw${yy}`, label: `FW${yy}`, year: y, half: 'fw' })
  }
  return out
}
export function yearRows(from: number, to: number): BoardRowSpec[] {
  const out: BoardRowSpec[] = []
  for (let y = Math.max(from, to - 7); y <= to; y++) out.push({ key: String(y), label: String(y), year: y, half: null })
  return out
}

const BACKSTAGE_RE = /backstage|behind the scenes|coulisses|dietro le quinte|bastidores|hinter den kulissen|後台|后台|バックステージ|백스테이지/i
const REVIEW_RE = /\breview|\bcritique|\bcritic\b|recensione|rese[ñn]a|rezension|\banalysis\b|\banalyse\b|an[áa]lisis|点评|點評|評論|评论|レビュー|리뷰/i
const WOMEN_TITLE = /\b(?:women|womens|women['’]s|womenswear|woman|femme|donna|damen|mujer)\b|ウィメンズ|レディース|女装|女裝/i
const MEN_TITLE = /\b(?:men|mens|men['’]s|menswear|man|homme|hommes|uomo|herren|hombre)\b|メンズ|男装|男裝/i
/** Tiers that cover shows as press, critics, archives or official channels: a video that names the house only in its
 *  tags (a trend round-up, a year in review) may fill a backstage or review cell from these, marked "covers more". */
const BROAD_OK: Record<Col, Set<string>> = {
  show: new Set(),
  backstage: new Set(['D', 'E', 'J', 'P', 'S', 'Y', 'I', 'K']),
  review: new Set(['A', 'D', 'E', 'F', 'J', 'P', 'Q', 'S']),
}

/** A title that reads as a round-up (several houses at once): the only kind of video that may fill a cell without
 *  naming the house, because then the house's tag is plausibly one of several subjects, not a stray label. */
const ROUNDUP_RE = /trends?|year in|\bbest\b|\btop ?\d|highlights?|key ?looks?|round[- ]?up|recap|\bshows\b|collections|fashion week|\bseason\b|report|総まとめ|トレンド|趋势|趨勢|盘点|盤點/i
/** Words that say what a column is (a nudge between two videos that both name the house and the season). */
const COL_WORDS: Record<Col, RegExp> = {
  show: /runway|fashion show|full show|catwalk|d[ée]fil[ée]|sfilata|desfile|collection|fashion week|\bmfw\b|first look|秀|コレクション|時裝週|时装周/i,
  backstage: /backstage|behind the scenes|後台|后台|バックステージ/i,
  review: /review|critique|critic|analysis|recensione|rese[ñn]a|评论|評論|点评|點評/i,
}

export function cellKind(r: Row): Col | null {
  const t = r.title ?? ''
  if (r.content_type === 'backstage' || BACKSTAGE_RE.test(t)) return 'backstage'
  if (r.content_type === 'review' || REVIEW_RE.test(t) || (r.tier === 'A' && ['history', 'documentary', 'news', 'other'].includes(r.content_type ?? ''))) return 'review'
  if (r.content_type === 'runway') return 'show'
  return null
}

/** The words of a name that must appear in a title for "this video is about it": the full name, or its longest word
 *  of 5+ letters (Maison Margiela -> "margiela"). */
export function nameNeedles(name: string): string[] {
  const n = norm(name).replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim()
  const words = n.split(' ').filter((w) => w.length >= 5).sort((a, b) => b.length - a.length)
  return [...new Set([n, ...(words.length && n.includes(' ') ? [words[0]] : [])])].filter(Boolean)
}
export const titleNames = (title: string | null, needles: string[]) => {
  const t = ` ${norm(title).replace(/[^\p{L}\p{N}]+/gu, ' ')} `
  return needles.some((x) => t.includes(` ${x} `))
}

/** Does the title name this row's season (SS14: spring/summer + 2014 or 14; FW14: fall/autumn/winter + 2014 or 14)? */
export function titleSeason(title: string | null, row: BoardRowSpec): number {
  const t = norm(title)
  const yy = String(row.year % 100).padStart(2, '0')
  const year = new RegExp(`(?<!\\d)(?:${row.year}|['’]?${yy})(?!\\d)`).test(t)
  const half =
    row.half === 'ss'
      ? /spring|summer|\bss|s\/s|printemps|primavera|estate|fruhjahr|春夏/.test(t)
      : row.half === 'fw'
        ? /fall|autumn|winter|\bfw|\baw|a\/w|f\/w|automne|hiver|autunno|inverno|herbst|秋冬/.test(t)
        : false
  return (year ? 1 : 0) + (half ? 1 : 0)
}

export type BoardCand = Row & { row: string }
export type BoardCell = { id: string; broad: boolean } | null
export type BoardOut = { rows: { key: string; label: string; cells: BoardCell[] }[]; ids: string[]; filled: Record<Col, number> }

const channelScore = (r: Row) => (Math.max(45, Math.min(100, r.channel_score ?? 60)) - 45) / 55

/**
 * Fill the grid: per row and column the best candidate of that kind, never the same video twice.
 * show: the title must name the house (a show tagged with two houses is the other house's show).
 * backstage / review: a title naming the house first; else, from press or official tiers only, a round-up title
 * (trends, year in review, key looks …) that has the house in its tags (broad = it covers more than this house).
 * Wrong gender for the request (menswear on a womenswear board) is left out. Score: names the house 4, names the
 * season 1–2, names the column (runway, backstage, review …) 0.6, channel vetting score 0–1, featured channel 0.3,
 * a show of 5+ minutes 0.3.
 */
export function pickBoard(specs: BoardRowSpec[], cands: BoardCand[], o: { name: string; gender: 'women' | 'men' | null }): BoardOut {
  const needles = nameNeedles(o.name)
  const wrongGender = (r: Row) => (o.gender === 'women' ? MEN_TITLE.test(r.title ?? '') && !WOMEN_TITLE.test(r.title ?? '') : o.gender === 'men' ? WOMEN_TITLE.test(r.title ?? '') && !MEN_TITLE.test(r.title ?? '') : false)
  const used = new Set<string>()
  const filled: Record<Col, number> = { show: 0, backstage: 0, review: 0 }
  const ids: string[] = []
  const byRow = new Map<string, BoardCand[]>()
  for (const c of cands) {
    if (!playable(c) || wrongGender(c)) continue
    byRow.set(c.row, [...(byRow.get(c.row) ?? []), c])
  }
  const rows = specs.map((spec) => {
    const list = byRow.get(spec.key) ?? []
    const cells = COLS.map((col): BoardCell => {
      let best: { c: BoardCand; s: number; broad: boolean } | null = null
      for (const c of list) {
        if (used.has(c.video_id) || cellKind(c) !== col) continue
        const named = titleNames(c.title, needles)
        if (!named && !(BROAD_OK[col].has(c.tier ?? '') && ROUNDUP_RE.test(c.title ?? ''))) continue
        const d = c.duration_sec ?? 0
        const s =
          (named ? 4 : 0) + titleSeason(c.title, spec) + (COL_WORDS[col].test(c.title ?? '') ? 0.6 : 0) + channelScore(c) + (c.band_rank === 0 ? 0.3 : 0) + (d >= 60 ? 0.2 : 0) + (col === 'show' && d >= 300 ? 0.3 : 0)
        if (!best || s > best.s) best = { c, s, broad: !named }
      }
      if (!best) return null
      used.add(best.c.video_id)
      filled[col]++
      ids.push(best.c.video_id)
      return { id: best.c.video_id, broad: best.broad }
    })
    return { key: spec.key, label: spec.label, cells }
  })
  return { rows, ids, filled }
}

// ---------------------------------------------------------------- syllabus

const BEGIN_T = /\bbeginners?\b|\bbasics?\b|\bintro(?:duction)?\b|\b101\b|\bfirst\b|\bstart(?:ing)?\b|\bfundamentals?\b|\beasy\b|\bsimple\b|\bblocks?\b|\bslopers?\b|入门|入門|基础|基礎|初心者|기초/i
/** Advanced, or experimental cutting methods (subtraction, TR, origami, transformation reconstruction): after the basics. */
const ADV_T = /\badvanced\b|\bexpert\b|\bcomplex\b|\bmasterclass\b|\bcouture\b|\bsubtraction\b|\bcreative\b|\btransformation\b|\borigami\b|\bTR cutting\b|進階|进阶|上級|고급/i
const PART = /\b(?:part|pt\.?|lesson|episode|ep\.?|chapter|day|step|stage|vol\.?)\s*(\d{1,3})\b|#(\d{1,3})\b|第\s*(\d{1,3})\s*[集课課讲講部回]/i
const CJK_HANGUL = /[぀-ヿ㐀-鿿가-힯]/

export function partOf(title: string | null): number | null {
  const m = PART.exec(title ?? '')
  return m ? Number(m[1] ?? m[2] ?? m[3]) : null
}
/** Same channel + the title without its part number: one series. */
export const seriesKey = (r: Row) => `${r.channel_id}|${titleKey((r.title ?? '').replace(PART, ' '))}`

/**
 * Ranked candidates -> the videos of a syllabus, in teaching order.
 * Kept: long videos that fit one day (2 min … minutes a day + 15 %). Score: relevance order, the topic phrase in the
 * title (3) or all its words (1.5) or, untagged, only some of them (−1), tagged with the topic (1.5), tutorial (1) /
 * lecture (0.5) / not a lesson (vlog, event, news, runway, lookbook … −1),
 * tiers C / W (1), channel vetting score, beginner words (+1.5) and advanced words (−1.5) when starting from zero, a
 * title in the reader's script (1: an English beginner gets English lessons first), featured channel (0.3).
 * At most 4 per channel.
 * Order: beginner-level first, then by score; a series stays together in part order, starting at its first part.
 */
export function pickSyllabus(
  ranked: Row[],
  o: { topic: string; minutes: number; count: number; beginner: boolean; tagged: Set<string>; latinReader: boolean },
): Row[] {
  const phrase = norm(o.topic).replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim()
  const words = phrase.split(' ').filter((w) => w.length >= 3)
  const maxSec = o.minutes * 60 * 1.15
  const scored = ranked
    .map((r, i) => {
      const t = ` ${norm(r.title).replace(/[^\p{L}\p{N}]+/gu, ' ')} `
      let s = 2 / (1 + i / 15)
      if (phrase && t.includes(` ${phrase} `)) s += 3
      else if (words.length && words.every((w) => t.includes(w))) s += 1.5
      else if (words.length > 1 && !o.tagged.has(r.video_id)) s -= 1 // "trouser cutting and sewing" is not pattern cutting
      if (o.tagged.has(r.video_id)) s += 1.5
      s += r.content_type === 'tutorial' ? 1 : r.content_type === 'lecture' ? 0.5 : ['vlog', 'event', 'other', 'haul', 'news', 'runway', 'lookbook', 'campaign', 'fashion_film', 'red_carpet', 'street_style'].includes(r.content_type ?? '') ? -1 : 0
      if (r.tier === 'C' || r.tier === 'W') s += 1
      s += channelScore(r) + (r.band_rank === 0 ? 0.3 : 0)
      const begin = BEGIN_T.test(r.title ?? '')
      const adv = ADV_T.test(r.title ?? '')
      if (o.beginner) s += (begin ? 1.5 : 0) - (adv ? 1.5 : 0)
      if (o.latinReader !== CJK_HANGUL.test(r.title ?? '')) s += 1
      return { r, s, level: adv ? 2 : begin ? 0 : 1 }
    })
    .filter(({ r }) => playable(r) && (r.duration_sec ?? 0) >= 120 && (r.duration_sec ?? 0) <= maxSec)
    .sort((a, b) => b.s - a.s)

  const perChannel = new Map<string, number>()
  const titles = new Set<string>()
  const chosen: typeof scored = []
  for (const x of scored) {
    if (chosen.length >= o.count) break
    const k = titleKey(x.r.title)
    if (titles.has(k) || (perChannel.get(x.r.channel_id) ?? 0) >= 4) continue
    titles.add(k)
    perChannel.set(x.r.channel_id, (perChannel.get(x.r.channel_id) ?? 0) + 1)
    chosen.push(x)
  }
  // a series picked from its middle starts at its first part when that part is a candidate too
  const pool = new Map(scored.map((x) => [x.r.video_id, x]))
  for (const x of [...chosen]) {
    const p = partOf(x.r.title)
    if (p == null || p <= 1) continue
    const key = seriesKey(x.r)
    const first = scored.find((y) => seriesKey(y.r) === key && partOf(y.r.title) === 1 && !chosen.includes(y))
    if (first && pool.has(first.r.video_id)) chosen.push(first)
  }
  const order = chosen.sort((a, b) => (o.beginner ? a.level - b.level : 0) || b.s - a.s)
  // keep each series together, in part order, at the place of its earliest member
  const out: Row[] = []
  const done = new Set<string>()
  for (const x of order) {
    if (done.has(x.r.video_id)) continue
    const key = seriesKey(x.r)
    const series = partOf(x.r.title) != null ? order.filter((y) => seriesKey(y.r) === key && partOf(y.r.title) != null) : [x]
    series.sort((a, b) => (partOf(a.r.title) ?? 0) - (partOf(b.r.title) ?? 0))
    for (const y of series) {
      if (done.has(y.r.video_id)) continue
      done.add(y.r.video_id)
      out.push(y.r)
    }
  }
  return out
}

export type SyllabusDay = { n: number; ids: string[]; sec: number }

/** Days of 1–2 videos that fit the minutes a day (a second video only when both fit), up to `days` days. */
export function packSyllabus(videos: { video_id: string; duration_sec: number | null }[], minutes: number, days: number): SyllabusDay[] {
  const budget = minutes * 60 * 1.15
  const out: SyllabusDay[] = []
  for (const v of videos) {
    const sec = v.duration_sec ?? 0
    const last = out[out.length - 1]
    if (last && last.ids.length === 1 && last.sec + sec <= budget) {
      last.ids.push(v.video_id)
      last.sec += sec
      continue
    }
    if (out.length >= days) break
    out.push({ n: out.length + 1, ids: [v.video_id], sec })
  }
  return out
}

// ---------------------------------------------------------------- lines without a model

type L3 = { en: string; zh: string; 'zh-Hant': string }
const FMT_LINE: Record<string, L3> = {
  history: { en: 'The background first: a history piece', zh: '先打底：一段历史讲解', 'zh-Hant': '先打底：一段歷史講解' },
  documentary: { en: 'The story and the people, as a documentary', zh: '纪录片，讲背后的故事和人', 'zh-Hant': '紀錄片，講背後的故事和人' },
  runway: { en: 'Now the clothes themselves, on the runway', zh: '再看衣服本身：秀场', 'zh-Hant': '再看衣服本身：秀場' },
  fashion_film: { en: 'The clothes on film', zh: '用影像看衣服', 'zh-Hant': '用影像看衣服' },
  lookbook: { en: 'The looks, one by one', zh: '一套一套看造型', 'zh-Hant': '一套一套看造型' },
  campaign: { en: 'How the house presents itself', zh: '看品牌自己怎么呈现', 'zh-Hant': '看品牌自己怎麼呈現' },
  review: { en: "A critic's reading, to sharpen your eye", zh: '听评论者怎么看，练眼光', 'zh-Hant': '聽評論者怎麼看，練眼光' },
  compilation: { en: 'Several pieces side by side', zh: '几段放在一起对照看', 'zh-Hant': '幾段放在一起對照看' },
  interview: { en: 'Hear it from the people involved', zh: '听当事人自己说', 'zh-Hant': '聽當事人自己說' },
  podcast: { en: 'A longer conversation to go deeper', zh: '长一点的对谈，往深里走', 'zh-Hant': '長一點的對談，往深裡走' },
  lecture: { en: 'A longer talk to go deeper', zh: '长一点的讲座，往深里走', 'zh-Hant': '長一點的講座，往深裡走' },
  tutorial: { en: 'Hands on: how it is made', zh: '动手看它怎么做出来', 'zh-Hant': '動手看它怎麼做出來' },
  backstage: { en: 'Behind the scenes', zh: '幕后的样子', 'zh-Hant': '幕後的樣子' },
  news: { en: 'Where things stand now', zh: '看看现在的情况', 'zh-Hant': '看看現在的情況' },
  other: { en: 'Rounds out the picture', zh: '补全整体印象', 'zh-Hant': '補全整體印象' },
}
const SYL_LINE: Record<'begin' | 'part' | 'tutorial' | 'lecture' | 'other', L3> = {
  begin: { en: 'A beginner-level start', zh: '从入门级开始', 'zh-Hant': '從入門級開始' },
  part: { en: 'Next part of the same series', zh: '接着看同一系列的下一集', 'zh-Hant': '接著看同一系列的下一集' },
  tutorial: { en: 'Follow along, step by step', zh: '跟着一步步做', 'zh-Hant': '跟著一步步做' },
  lecture: { en: 'The thinking behind the practice', zh: '实践背后的道理', 'zh-Hant': '實踐背後的道理' },
  other: { en: 'Adds to the practice', zh: '补充练习', 'zh-Hant': '補充練習' },
}

/** Tagged names of a video (facts line), minus the topic itself, at most two. */
export function tagNames(facts: string | null | undefined, skip: string[] = []): string[] {
  const s = new Set(skip.map((x) => norm(x)))
  return (facts ?? '')
    .split(';')
    .map((x) => x.trim())
    .filter((x) => x && x.length <= 40 && !s.has(norm(x)) && ![...s].some((k) => k && norm(x).includes(k)))
    .slice(0, 2)
}

/** One line from the labels only (format, tagged names; "next part" only right after the same series' previous item). */
export function mockLine(shape: Shape, r: Row, lang: string, skip: string[], prev?: Row | null): string {
  const L = (l: L3) => (lang === 'zh' ? l.zh : lang === 'zh-Hant' ? l['zh-Hant'] : l.en)
  const names = tagNames(r.facts, skip)
  const zh = lang === 'zh' || lang === 'zh-Hant'
  const on = names.length ? (zh ? `（${names.join('、')}）` : ` (${names.join(', ')})`) : ''
  const end = zh ? '。' : '.'
  if (shape === 'syllabus') {
    const p = partOf(r.title)
    const next = p != null && p > 1 && prev != null && partOf(prev.title) === p - 1 && seriesKey(prev) === seriesKey(r)
    const key = next ? 'part' : BEGIN_T.test(r.title ?? '') ? 'begin' : r.content_type === 'tutorial' ? 'tutorial' : r.content_type === 'lecture' ? 'lecture' : 'other'
    return `${L(SYL_LINE[key])}${on}${end}`
  }
  return `${L(FMT_LINE[r.content_type ?? 'other'] ?? FMT_LINE.other)}${on}${end}`
}
