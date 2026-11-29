// Which lookups run before the first model call (fewer model round trips: each Workers AI call is ~4 s), and the form
// the answer takes. Ask v5: an answer engine, so routing is by what the question needs.
//   web       the question plainly needs the live web: who holds a role now, the latest/next show of a named house, news,
//             dates of upcoming events, prices, where to buy (shops, addresses, opening hours), worth it / resale /
//             investment, sizing and fit of brands, budgets ("under $50", or the Chinese for budget), "best … to buy", trends and forecasts,
//             current product comparisons, a 2026+ event that is not a request for videos, or a link. The web call and a
//             library search run side by side (a link: the page is read, then the library is searched for its subject).
//   seed      most other questions: the library searches for the question's subjects (agent.ts, subjects.ts: one per
//             house, designer, person or event it names, or the viewer's words). agent.ts then measures library strength
//             (answer.ts) and, when it is weak (< 3 videos really about the question) and the question is about fashion,
//             runs the web call before the first model call (still one model call).
//   tool      questions that belong to another tool get that lookup beforehand: what is hot (whats_hot), what is new
//             (the newest videos), a learning path or course (learning_path), personal picks (recommend), a channel
//             (get_channel) or a tier (list_tier). No web for these.
//   none      greetings and follow-ups that point back at earlier answers: the model decides as before. No web.
//   offtopic  not about fashion, beauty, style or retail (bitcoin, the weather, code): one or two polite sentences that this
//             is a fashion library; no lookups, no web, no videos.
// form: answer (default) | watch (the viewer asked for videos: videos lead, text short) | path (an ordered list with a
// reason per video) | brief (what is hot: topics with coverage counts). The model still has lookups left (3 in all).
// Imports only pure modules (lab/logic.ts) and only erasable TypeScript (node runs src/ai/agent.test.mjs on it).
import { parseQuestion } from '../lab/logic.ts'

export type Form = 'answer' | 'watch' | 'path' | 'brief'
export type Route = {
  kind: 'web' | 'seed' | 'tool' | 'none' | 'offtopic'
  url?: string
  lib?: string
  /** the lookup a `tool` route runs before the first model call */
  tool?: { tool: string; args: Record<string, unknown> }
  /** after a weak seed search, may the web be called? (the question has a fashion word or names a known house; agent.ts
   *  also allows it for a capitalised name when the library knows something about it) */
  webIfWeak?: boolean
  /** a capitalised Latin name in the question (a house, a designer, a place) */
  named?: boolean
  form: Form
  why: string
}

const LINK = /https?:\/\/[^\s<>"'`\u0080-￿]+/i

// ---- today's facts (the routes that existed before v5)
const ROLE = /\b(creative director|artistic director|design director|head designer|chief executive|ceo|president)\b|创意总监|創意總監|艺术总监|藝術總監|设计总监|設計總監|首席执行官|執行長|首席執行官|总裁|總裁|掌门人?|掌門人?|主理人/i
const NOW = /\b(now|currently|current|right now|these days|as of|today|new|newly)\b|现任|現任|目前|如今|现在|現在|新任|最新/i
const NEWS = /\b(news|announced?|announcement|appointed|appointment|steps? down|stepping down|leaving|departure|successor|succeeds?|hired|exits?)\b|新闻|新聞|官宣|宣布|任命|离任|離任|卸任|接任|继任|繼任|加盟|出走/i
const RECENT_EVENT = /\b(latest|most recent|newest|last|next|upcoming)\s+(?:[\w’'-]+\s+){0,2}(shows?|collections?|campaigns?|runway|season|couture|cruise|resort|launch|drop|collab(?:oration)?s?|ambassadors?|stores?|boutiques?|flagships?|exhibitions?|fashion weeks?)\b|最近一场|最近一場|最新一场|最新一場|下一场|下一場|上一场|上一場|最新(的)?(秀|系列|大秀|广告|廣告|代言|联名|聯名|展览|展覽)|即将|即將/i
const WHEN = /\b(when (is|will|does|are)|what date|which date|date of|dates? (of|for)|schedule|calendar)\b.*\b(show|collection|fashion week|couture week|met gala|gala|exhibition|sale|launch|release|opening|open|awards?)\b|什么时候|什麼時候|哪天|几号|幾號|档期|檔期|いつ/i
const PRICE = /\b(price|prices|priced|cost|costs|how much|retail(s)? for|msrp)\b|价格|價格|多少钱|多少錢|售价|售價|涨价|漲價|値段|価格/i
const YEAR = /\b20(2[6-9]|3\d)\b/
const WANTS_VIDEOS = /\b(videos?|watch|clips?|films?|documentar(y|ies)|show me|recommend|playlist)\b|视频|視頻|影片|推荐|推薦|動画/i

// ---- v5: shopping and the market, sizing, budgets, trends
const BUY =
  /\bwhere (can|do|should|could|would) (i|we|one|you) (buy|find|shop|get|source)\b|\bwhere to (buy|shop|find|get)\b|\b(buy|shop for) .{1,40}\b(in|near|around) \w|\b(shops?|stores?|boutiques?|stockists?|retailers?|resellers?|consignment|thrift(?: stores?)?|flea markets?|vintage (shops?|stores?|dealers?))\s+(in|near|around)\b|\b(best|good|top) (vintage |second[- ]hand |consignment )?(shops?|stores?|boutiques?|stockists?)\b|\bopening hours\b|\baddress(es)? of\b|\bopen on (sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\b|哪里买|哪裡買|在哪买|在哪買|哪里能买|哪裡能買|哪里可以买|哪裡可以買|去哪买|去哪買|买手店|買手店|古着店|古著店|二手店|门店|門市|专柜|專櫃|地址|营业时间|營業時間|どこで買/i
const WORTH = /\bworth (it|buying|the (money|price|hype))\b|\bgood investment\b|\binvestment (piece|bag|watch)\b|\b(hold|holds|retain|retains|keep|keeps) (its|their) value\b|\bresale (value|price|market)\b|\bresell(ing)?\b|\bappreciat(e|es|ing) in value\b|值得买|值得買|值不值|保值|投资|投資|二手价|二手價|转卖|轉賣|买不买|買不買/i
const SIZE = /\b(sizes?|sizing|size chart|fit guide|run(s)? (small|large|big|true to size)|true to size|which size)\b|尺码|尺碼|码数|碼數|偏大|偏小|サイズ/i
const SIZE_BRAND = /\bbrands?\b|\blabels?\b|品牌|牌子|ブランド/i
const BUDGET = /\b(under|below|less than|for less than)\s*[$€£¥]?\s?\d{2,5}\b|[$€£¥]\s?\d{2,5}\b|\b\d{2,5}\s?(dollars|usd|eur|euros|pounds|gbp|hkd|twd|ntd|rmb|yuan|yen)\b|\bon a budget\b|\bbudget\b|\baffordable\b|\bcheap(er|est)?\b|预算|預算|平价|平價|便宜|\d{2,5}\s?(元|块|塊|港币|港幣|台币|台幣)(以下|以内|以內)/i
const PRODUCT = /\b(t-?shirts?|tees?|shirts?|jeans|denim|sneakers?|trainers?|boots?|loafers?|bags?|handbags?|totes?|coats?|jackets?|blazers?|suits?|sweaters?|knitwear|dresses|watches|sunglasses|sunscreens?|spf|serums?|moisturi[sz]ers?|cleansers?|retinol|perfumes?|fragrances?|colognes?|lipsticks?|foundations?|mascaras?|concealers?|shampoos?|conditioners?)\b|单品|單品|包包|鞋|外套|大衣|防晒|防曬|精华|精華|香水|口红|口紅|粉底/i
const BEST_BUY = /\bbest\b.{0,40}\b(to buy|to get|for the money|you can buy|on the market|right now|this (year|season|winter|summer|fall|autumn|spring))\b|\b(top|best)\s+\d{1,2}\b|最值得买|最值得買|哪款|哪个牌子|哪個牌子|什么牌子|什麼牌子|推荐.{0,6}(款|单品|單品)|推薦.{0,6}(款|單品)/i
const TREND = /\btrends?\b|\bforecasts?\b|\bcolou?r of the year\b|\bin style (now|this)\b|\bwhat('s| is| will be) (in style|in fashion|in)\b|\bit[- ](bag|shoe|colou?r)\b|趋势|趨勢|流行什么|流行什麼|今年流行|明年流行|流行色|トレンド/i
const COMPARE = /\b(vs\.?|versus|compared? (to|with)|better than|or the)\b|还是|還是|哪个好|哪個好|对比|對比/i

// ---- not about fashion
/** Fashion, beauty, style and retail words in the languages the site serves (any hit = on topic). */
const FASHION =
  /\b(fashion\w*|style[sd]?|stylish|styling|wear|wearing|outfits?|dress\w*|cloth\w*|garments?|wardrobes?|designers?|brands?|couture|runways?|catwalks?|makeup|make-up|beauty|skin\w*|hair\w*|nails?|perfumes?|fragrances?|scents?|bags?|handbags?|shoes?|sneakers?|boots?|heels?|jewel\w*|watches|denim|jeans|shirts?|t-shirts?|tees?|sweaters?|knit\w*|coats?|jackets?|blazers?|suits?|tailor\w*|fabrics?|textiles?|silk|wool|cashmere|leather|linen|cotton|vintage|thrift\w*|shopping|boutiques?|sewing|vogue|trends?|lipsticks?|mascara|serums?|sunscreen|hats?|scarf|scarves|belts?|socks?|underwear|lingerie|swimwear|sizes?|sizing|maison|atelier|haute|ready-to-wear|mode|moda|vêtements?|tenue|ropa|vestidos?|roupas?|kleid\w*|abiti)\b|時尚|时尚|穿|搭配|衣|服装|服裝|服飾|裙|裤|褲|鞋|包包|妆|妝|髮型|发型|香水|品牌|设计|設計|时装|時裝|秀场|秀場|模特|面料|布料|首饰|首飾|珠宝|珠寶|ファッション|コーデ|ブランド|デザイナー|コレクション|패션|코디|브랜드|옷|أزياء|موضة|ملابس|فستان/i
/** Domains that are plainly not fashion (with no fashion word in the question). */
const OFFTOPIC =
  /\b(bitcoin|btc|ethereum|crypto(currency)?|stock (price|market)|share price|nasdaq|dow jones|s&p 500|forex|exchange rate|weather|temperature tomorrow|football|soccer|nba|nfl|cricket|baseball|score of|match result|recipe|cook(ing)?|bake|python|javascript|typescript|programming|code|coding|kubernetes|docker|linux|sql|algebra|calculus|equation|election|senate|parliament|prime minister|covid|vaccine|flight|airline|hotel booking|lottery|horoscope|homework)\b|比特币|比特幣|加密货币|加密貨幣|股票|股价|股價|汇率|匯率|天气|天氣|足球|篮球|籃球|菜谱|食譜|食谱|编程|編程|代码|程式碼|选举|選舉|航班|彩票/i
const GREETING = /^\s*(hi|hello|hey|yo|thanks|thank you|thx|cheers|good (morning|evening|night)|你好|您好|谢谢|謝謝|嗨|哈囉|早安|晚安|こんにちは|ありがとう|안녕|감사|bonjour|merci|hola|gracias|olá|obrigad[oa]|ciao|grazie|hallo|danke|مرحبا|شكرا)(?!\p{L})/iu
/** A greeting and nothing else ("hi there!", "thanks a lot"): nothing to search. */
const justGreeting = (q: string) =>
  GREETING.test(q) && q.replace(GREETING, '').replace(/\b(there|all|again|so much|a lot|everyone)\b/gi, '').replace(/[\p{P}\p{S}\s]/gu, '').length < 3

// ---- other tools
const HOT = /热点|热门|熱點|熱門|trending|what'?s hot|\bhot\b|buzz|everyone('s| is)? talking|大家在聊|話題|화제|\b(es|en) tendencia\b|\bem alta\b|\bangesagt\b|l['’]actualité de la mode|di cosa si parla|\bdi tendenza\b|أبرز مواضيع/i
const NEW_PLAIN = /^\s*(what'?s|what is|anything) new\b|\b(new|newest|latest) (videos?|uploads?)\b|新上了|最新(的)?视频|最新(的)?影片|有什么新|有什麼新/i
const PATH = /\b(path|learn|learning|understand|beginner|where (do|should|can) i start|start with|get into|getting into|syllabus|course|step by step|teach me)\b|入门|入門|学习|學習|路径|路徑|从哪|從哪|循序|入坑/i
const MINE = /\b(for me|my taste|recommend me|pick for me|based on what i)\b|推荐给我|推薦給我|适合我|適合我|给我挑|給我挑|按我的/i
const CHANNEL_TIER = /@[\w.-]{2,}|\btier\s+[a-z]\b|[A-Z]\s*[档類]|\bchannel\b|频道|頻道/i
const THIS_WEEK = /\b(this week|today|tonight|these days|this month|lately|recently|right now)\b|这周|本周|這週|本週|今天|最近|近期/i
const BACKREF = /\b(the (first|second|third|fourth|fifth|last) one|more like (that|this|these)|that one|this one|those|these ones|the same)\b|第[一二三四五六]|这个|這個|那个|那個|这些|這些|刚才|剛才|上面/i

/** A house or designer name written in Latin capitals (not just the first word of the sentence). */
const NAMED = /(?:^|[^\p{L}])(?!(?:What|Who|When|Which|Where|How|Why|Is|Are|Does|Do|Did|Can|Could|Give|Show|Tell|Find|The|A|An|I|My|Best|Teach|Compare)\b)[A-Z][\p{L}&'’.-]+/u

/** On topic for a fashion site: a fashion / beauty / retail word, or a house the bridge knows (`house`). */
export const isFashion = (q: string, house = false) => house || FASHION.test(q)
/** Plainly about something else: an off-topic word and no fashion word or house ("bitcoin price", "NBA final"). */
export const isOffTopic = (q: string, house = false) => OFFTOPIC.test(q) && !isFashion(q, house)

/** "Tell me about the channel SHOWstudio" / "the SHOWstudio channel" / "@showstudio" -> the name to look up. */
export function channelName(q: string): string | null {
  const at = /@[\w.-]{2,}/.exec(q)?.[0]
  if (at) return at
  const a = /\bchannel\s+(?:called\s+|named\s+)?["“']?([\p{L}\p{N}][\p{L}\p{N}&.' -]{1,40}?)["”']?\s*[?.!]*\s*$/u.exec(q)?.[1]
  if (a) return a.trim()
  const b = /(?:^|\bthe\s+|\babout\s+)["“']?([\p{L}\p{N}][\p{L}\p{N}&.'-]{1,30}(?:\s[\p{L}\p{N}&.'-]{1,20}){0,2})["”']?\s+(?:youtube\s+)?channel\b/iu.exec(q)?.[1]
  if (b && !/^(the|this|that|a|an|which|what)$/i.test(b)) return b.trim()
  const zh = /([\p{L}\p{N}&.' -]{2,30})\s*(?:这个|這個)?(?:频道|頻道)/u.exec(q)?.[1]
  return zh ? zh.trim() : null
}

/** "what's hot today" -> 3 days, "this month" -> 14, else 7 (tools.ts hotDays has the full rule). */
const hotDaysOf = (q: string) => (/\b(today|tonight)\b|今天|今日/i.test(q) ? 3 : /\bmonth\b|本月|这个月|這個月/i.test(q) ? 14 : 7)

/** The topic of a path or course question: the question minus its framing (lab/logic parseQuestion), English glossary
 *  words added for Chinese ones; the question itself when nothing is left. */
export function pathTopic(q: string): string {
  const p = parseQuestion(q)
  const t = p.rest
    .replace(/\b(videos?|watch|me|get|go|some|any|good|best|first|where|do|does|should|can|i|im|i'm|to|into|about|get into|getting|world|basics?|understand(ing)?|know|everything)\b/gi, ' ')
    .replace(/(?<![\p{L}\p{N}])\d{1,3}(?![\p{L}\p{N}])/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return (t.length >= 2 ? t : q).slice(0, 160)
}

/**
 * Route one question (the latest user message). `web` = web search is on for this request. `house` = the house the
 * question names in Latin (bridge.houseIn), added to the library query so a Chinese question also finds English titles.
 */
export function planRoute(question: string, o: { web: boolean; house?: string | null; turn?: number }): Route {
  const q = String(question ?? '').trim()
  const lib = (o.house && !q.toLowerCase().includes(o.house.toLowerCase()) ? `${q} ${o.house}` : q).slice(0, 300)
  const link = LINK.exec(q)?.[0]
  const named = !!o.house || NAMED.test(q)
  const watch: Form = WANTS_VIDEOS.test(q) ? 'watch' : 'answer'
  if (o.web && link) return { kind: 'web', url: link.replace(/[.,;:!?)\]}>]+$/, ''), form: 'answer', why: 'link' }
  // greetings and one-word thanks: nothing to search
  if (q.replace(/[\p{P}\p{S}\s]/gu, '').length < 3 || justGreeting(q)) return { kind: 'none', form: 'answer', why: 'greeting' }
  if (isOffTopic(q, !!o.house)) return { kind: 'offtopic', form: 'answer', why: 'offtopic' }
  const followup = (o.turn ?? 1) > 1 && BACKREF.test(q)
  if (o.web && !followup) {
    if (ROLE.test(q) && (NOW.test(q) || /\bwho\b|谁|誰/i.test(q))) return { kind: 'web', lib, form: 'answer', why: 'role' }
    if (NEWS.test(q)) return { kind: 'web', lib, form: 'answer', why: 'news' }
    if (RECENT_EVENT.test(q) && (named || /fashion weeks?|couture week|时装周|時裝週/i.test(q))) return { kind: 'web', lib, form: 'answer', why: 'recent' }
    if (WHEN.test(q)) return { kind: 'web', lib, form: 'answer', why: 'when' }
    if (BUY.test(q)) return { kind: 'web', lib, form: 'answer', why: 'buy' }
    if (WORTH.test(q)) return { kind: 'web', lib, form: 'answer', why: 'worth' }
    if (SIZE.test(q) && (named || SIZE_BRAND.test(q))) return { kind: 'web', lib, form: 'answer', why: 'size' }
    if (BUDGET.test(q) && (PRODUCT.test(q) || FASHION.test(q))) return { kind: 'web', lib, form: 'answer', why: 'budget' }
    if (BEST_BUY.test(q) && PRODUCT.test(q)) return { kind: 'web', lib, form: 'answer', why: 'best' }
    if (PRODUCT.test(q) && /\bbest\b/i.test(q) && !WANTS_VIDEOS.test(q)) return { kind: 'web', lib, form: 'answer', why: 'best' }
    if (TREND.test(q) && !WANTS_VIDEOS.test(q)) return { kind: 'web', lib, form: 'answer', why: 'trend' }
    if (COMPARE.test(q) && PRODUCT.test(q) && named) return { kind: 'web', lib, form: 'answer', why: 'compare' }
    if (PRICE.test(q)) return { kind: 'web', lib, form: 'answer', why: 'price' }
    if (YEAR.test(q) && !WANTS_VIDEOS.test(q)) return { kind: 'web', lib, form: 'answer', why: 'year' }
  }
  if (HOT.test(q)) return { kind: 'tool', tool: { tool: 'whats_hot', args: { days: hotDaysOf(q), k: 5 } }, form: 'brief', why: 'hot' }
  if ((NEW_PLAIN.test(q) || THIS_WEEK.test(q)) && !named) {
    // "which shows are on this week": the newest runway videos; otherwise the newest videos of all kinds
    const args = /\b(shows?|runways?|catwalks?|fashion weeks?)\b|秀|时装周|時裝週/i.test(q) ? { tier: 'P', since: '7d', k: 8 } : { since: '3d', k: 8 }
    return { kind: 'tool', tool: { tool: 'search_videos', args }, form: 'watch', why: 'new' }
  }
  const hint = parseQuestion(q).hint
  if (PATH.test(q) || hint === 'path' || hint === 'syllabus') return { kind: 'tool', tool: { tool: 'learning_path', args: { topic: pathTopic(q) } }, form: 'path', why: 'path' }
  if (MINE.test(q)) return { kind: 'tool', tool: { tool: 'recommend', args: { k: 6 } }, form: 'watch', why: 'mine' }
  if (CHANNEL_TIER.test(q)) {
    const tier = /\btier\s+([a-z])\b/i.exec(q)?.[1] ?? /([A-Z])\s*[档類]/.exec(q)?.[1]
    if (tier) return { kind: 'tool', tool: { tool: 'list_tier', args: { tier: tier.toUpperCase(), k: 8 } }, form: 'watch', why: 'tier' }
    const name = channelName(q)
    if (name) return { kind: 'tool', tool: { tool: 'get_channel', args: { handle: name } }, form: 'answer', why: 'channel' }
    return { kind: 'none', form: 'answer', why: 'channel' }
  }
  if (followup) return { kind: 'none', form: watch, why: 'followup' }
  return { kind: 'seed', lib, form: watch, webIfWeak: o.web && isFashion(q, !!o.house), named, why: watch === 'watch' ? 'watch' : 'seed' }
}
