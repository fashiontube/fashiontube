// When the free AI answers run out: a tier, not a wall. Shared by ai.js (/ask, the search page's answer, "Ask about
// this video"), lab.js (/guides) and app.js (the header's Ask button). No side effects on import.
//   memory   localStorage ft:ai-limit:v1 = {<bucket>: {scope: "ip"|"site", limit, resets_at, until}}: a 429 {error:
//            "limit"} from the server, or an answer whose usage says 0 left, is kept until it no longer holds, so the next
//            question shows the card at once instead of asking the server again. Buckets are the server's endpoints
//            (ai/guard.ts): "agent" (/api/agent and /api/lab), "ask_video", "translate", "summary"; "site" = the day's
//            token budget for everyone, which stops every bucket. Per person ("ip") for IP_RECHECK_MS at a time, site-wide
//            for SITE_RECHECK_MS at a time, never past resets_at (midnight ET): a limit may be raised during the day. A tab
//            without storage keeps it in memory.
//   card     limitCard(): one line (used up, more at {time} ({rel}) in the viewer's own time zone), the closest videos in
//            the library for the refused question (value first), "See all results" (/search, no limit) and "Use
//            FashionTube in your own AI" (/agents: the library in Claude, ChatGPT, Cursor …, on their own model), only
//            while the agent access is on (the page's body[data-agents] is not "off"; AGENT_ACCESS, views/layout.tsx).
//   counts   Nothing here prints a number of answers: the notice near the end of the day is "almost used up", not "N
//            left".
//   videos   searchVideos(q): the first cards of GET /search?q= (the page "See all results" opens: edge-cached HTML,
//            its data in KV for 10 minutes; no model call, nothing new for D1 to run).
//   strings  LIMIT_S, 11 languages (English is the source). All text goes in via textContent.

export const LIMIT_KEY = 'ft:ai-limit:v1'
export const SITE_RECHECK_MS = 15 * 60 * 1000
/** A per-person limit is remembered this long at a time, then the server is asked again: the limit may have been raised,
 *  the visitor may be on another network, and an answer someone already got is free. */
export const IP_RECHECK_MS = 30 * 60 * 1000
export const LIMIT_EVENT = 'ft:ai-limit'
const BUCKETS = new Set(['agent', 'ask_video', 'translate', 'summary', 'site'])

export const LIMIT_S = {
  en: {
    used_ip: 'You have used today’s free answers. More at {time} ({rel}).',
    used_site: 'Today’s AI answers are used up for everyone. More at {time} ({rel}).',
    lib: 'From the library',
    see_all: 'See all results',
    own_ai: 'Use FashionTube in your own AI',
    own_ai_sub: 'Claude, ChatGPT, Cursor and others, answering with their own model.',
    state_ip: 'You have used today’s free answers. More at {time}. Search still works.',
    state_site: 'Today’s AI answers are used up for everyone. More at {time}. Search still works.',
    ph_ip: 'More free answers at {time}',
    ph_site: 'More AI answers at {time}',
    last: 'That was your last AI answer today. More at {time}.',
    nearly: 'Today’s AI answers are almost used up · more at {time}',
  },
  zh: {
    used_ip: '今天的免费回答用完了，{time}（{rel}）恢复。',
    used_site: '今天全站的 AI 回答额度用完了，{time}（{rel}）恢复。',
    lib: '片库里的相关视频',
    see_all: '查看全部搜索结果',
    own_ai: '在你自己的 AI 里用 FashionTube',
    own_ai_sub: 'Claude、ChatGPT、Cursor 等，用它们自己的模型回答。',
    state_ip: '今天的免费回答用完了，{time} 恢复。搜索照常可用。',
    state_site: '今天全站的 AI 回答额度用完了，{time} 恢复。搜索照常可用。',
    ph_ip: '免费回答 {time} 恢复',
    ph_site: 'AI 回答 {time} 恢复',
    last: '这是你今天最后一次 AI 回答，{time} 恢复。',
    nearly: '今天的 AI 回答快用完了 · {time} 恢复',
  },
  'zh-Hant': {
    used_ip: '今天的免費回答已用完，{time}（{rel}）恢復。',
    used_site: '今天全站的 AI 回答額度已用完，{time}（{rel}）恢復。',
    lib: '片庫裡的相關影片',
    see_all: '查看所有搜尋結果',
    own_ai: '在你自己的 AI 裡使用 FashionTube',
    own_ai_sub: 'Claude、ChatGPT、Cursor 等，用它們自己的模型回答。',
    state_ip: '今天的免費回答已用完，{time} 恢復。搜尋照常可用。',
    state_site: '今天全站的 AI 回答額度已用完，{time} 恢復。搜尋照常可用。',
    ph_ip: '免費回答 {time} 恢復',
    ph_site: 'AI 回答 {time} 恢復',
    last: '這是你今天最後一次 AI 回答，{time} 恢復。',
    nearly: '今天的 AI 回答快用完了 · {time} 恢復',
  },
  ja: {
    used_ip: '本日の無料回答を使い切りました。{time}（{rel}）に再開します。',
    used_site: '本日のAI回答はサイト全体で上限に達しました。{time}（{rel}）に再開します。',
    lib: 'ライブラリの関連動画',
    see_all: '検索結果をすべて見る',
    own_ai: 'お使いのAIでFashionTubeを使う',
    own_ai_sub: 'Claude、ChatGPT、Cursorなどが、それぞれのモデルで答えます。',
    state_ip: '本日の無料回答を使い切りました。{time}に再開します。検索はそのまま使えます。',
    state_site: '本日のAI回答はサイト全体で上限に達しました。{time}に再開します。検索はそのまま使えます。',
    ph_ip: '無料回答は{time}に再開',
    ph_site: 'AI回答は{time}に再開',
    last: '本日最後のAI回答でした。{time}に再開します。',
    nearly: '本日のAI回答はまもなく上限です · {time}に再開',
  },
  ko: {
    used_ip: '오늘 무료 답변을 모두 사용했어요. {time}({rel})에 다시 이용할 수 있어요.',
    used_site: '오늘 전체 AI 답변 한도가 모두 찼어요. {time}({rel})에 다시 이용할 수 있어요.',
    lib: '라이브러리의 관련 동영상',
    see_all: '검색 결과 모두 보기',
    own_ai: '내 AI에서 FashionTube 쓰기',
    own_ai_sub: 'Claude, ChatGPT, Cursor 등이 각자의 모델로 답해요.',
    state_ip: '오늘 무료 답변을 모두 사용했어요. {time}에 다시 이용할 수 있어요. 검색은 그대로 쓸 수 있어요.',
    state_site: '오늘 전체 AI 답변 한도가 찼어요. {time}에 다시 이용할 수 있어요. 검색은 그대로 쓸 수 있어요.',
    ph_ip: '무료 답변은 {time}에 다시 열려요',
    ph_site: 'AI 답변은 {time}에 다시 열려요',
    last: '오늘 마지막 AI 답변이었어요. {time}에 다시 이용할 수 있어요.',
    nearly: '오늘 AI 답변을 거의 다 썼어요 · {time}에 초기화',
  },
  es: {
    used_ip: 'Ya usaste las respuestas gratis de hoy. Habrá más a las {time} ({rel}).',
    used_site: 'Las respuestas de IA de hoy se agotaron para todos. Habrá más a las {time} ({rel}).',
    lib: 'De la biblioteca',
    see_all: 'Ver todos los resultados',
    own_ai: 'Usa FashionTube en tu propia IA',
    own_ai_sub: 'Claude, ChatGPT, Cursor y otras, que responden con su propio modelo.',
    state_ip: 'Ya usaste las respuestas gratis de hoy. Habrá más a las {time}. La búsqueda sigue funcionando.',
    state_site: 'Las respuestas de IA de hoy se agotaron para todos. Habrá más a las {time}. La búsqueda sigue funcionando.',
    ph_ip: 'Más respuestas gratis a las {time}',
    ph_site: 'Más respuestas de IA a las {time}',
    last: 'Esa fue tu última respuesta de IA de hoy. Habrá más a las {time}.',
    nearly: 'Las respuestas de IA de hoy están casi agotadas · habrá más a las {time}',
  },
  pt: {
    used_ip: 'Você já usou as respostas gratuitas de hoje. Tem mais às {time} ({rel}).',
    used_site: 'As respostas de IA de hoje acabaram para todos. Tem mais às {time} ({rel}).',
    lib: 'Do acervo',
    see_all: 'Ver todos os resultados',
    own_ai: 'Use o FashionTube na sua própria IA',
    own_ai_sub: 'Claude, ChatGPT, Cursor e outras, que respondem com o próprio modelo.',
    state_ip: 'Você já usou as respostas gratuitas de hoje. Tem mais às {time}. A pesquisa continua funcionando.',
    state_site: 'As respostas de IA de hoje acabaram para todos. Tem mais às {time}. A pesquisa continua funcionando.',
    ph_ip: 'Mais respostas grátis às {time}',
    ph_site: 'Mais respostas de IA às {time}',
    last: 'Essa foi sua última resposta de IA de hoje. Tem mais às {time}.',
    nearly: 'As respostas de IA de hoje estão quase no fim · tem mais às {time}',
  },
  de: {
    used_ip: 'Du hast die kostenlosen Antworten für heute aufgebraucht. Weitere gibt es um {time} ({rel}).',
    used_site: 'Die KI-Antworten für heute sind für alle aufgebraucht. Weitere gibt es um {time} ({rel}).',
    lib: 'Aus der Mediathek',
    see_all: 'Alle Ergebnisse ansehen',
    own_ai: 'FashionTube in deiner eigenen KI nutzen',
    own_ai_sub: 'Claude, ChatGPT, Cursor und andere, die mit ihrem eigenen Modell antworten.',
    state_ip: 'Die kostenlosen Antworten für heute sind aufgebraucht. Weitere um {time}. Die Suche funktioniert weiter.',
    state_site: 'Die KI-Antworten für heute sind für alle aufgebraucht. Weitere um {time}. Die Suche funktioniert weiter.',
    ph_ip: 'Weitere Gratis-Antworten um {time}',
    ph_site: 'Weitere KI-Antworten um {time}',
    last: 'Das war deine letzte KI-Antwort für heute. Weitere um {time}.',
    nearly: 'Die KI-Antworten für heute sind fast aufgebraucht · weitere um {time}',
  },
  fr: {
    used_ip: 'Vous avez utilisé les réponses gratuites du jour. D’autres à {time} ({rel}).',
    used_site: 'Les réponses IA du jour sont épuisées pour tout le monde. D’autres à {time} ({rel}).',
    lib: 'Dans le catalogue',
    see_all: 'Voir tous les résultats',
    own_ai: 'Utiliser FashionTube dans votre propre IA',
    own_ai_sub: 'Claude, ChatGPT, Cursor et d’autres, qui répondent avec leur propre modèle.',
    state_ip: 'Vous avez utilisé les réponses gratuites du jour. D’autres à {time}. La recherche reste disponible.',
    state_site: 'Les réponses IA du jour sont épuisées pour tout le monde. D’autres à {time}. La recherche reste disponible.',
    ph_ip: 'D’autres réponses gratuites à {time}',
    ph_site: 'D’autres réponses IA à {time}',
    last: 'C’était votre dernière réponse IA du jour. D’autres à {time}.',
    nearly: 'Les réponses IA du jour sont presque épuisées · d’autres à {time}',
  },
  it: {
    used_ip: 'Hai usato le risposte gratuite di oggi. Altre alle {time} ({rel}).',
    used_site: 'Le risposte IA di oggi sono esaurite per tutti. Altre alle {time} ({rel}).',
    lib: 'Dal catalogo',
    see_all: 'Vedi tutti i risultati',
    own_ai: 'Usa FashionTube nella tua IA',
    own_ai_sub: 'Claude, ChatGPT, Cursor e altre, che rispondono con il proprio modello.',
    state_ip: 'Hai usato le risposte gratuite di oggi. Altre alle {time}. La ricerca funziona comunque.',
    state_site: 'Le risposte IA di oggi sono esaurite per tutti. Altre alle {time}. La ricerca funziona comunque.',
    ph_ip: 'Altre risposte gratuite alle {time}',
    ph_site: 'Altre risposte IA alle {time}',
    last: 'Era la tua ultima risposta IA di oggi. Altre alle {time}.',
    nearly: 'Le risposte IA di oggi sono quasi esaurite · altre alle {time}',
  },
  ar: {
    used_ip: 'استنفدت إجاباتك المجانية لهذا اليوم. تتوفر إجابات أخرى الساعة {time} ({rel}).',
    used_site: 'نفدت إجابات الذكاء الاصطناعي لهذا اليوم للجميع. تتوفر إجابات أخرى الساعة {time} ({rel}).',
    lib: 'من المكتبة',
    see_all: 'عرض كل النتائج',
    own_ai: 'استخدم FashionTube مع الذكاء الاصطناعي الخاص بك',
    own_ai_sub: 'Claude وChatGPT وCursor وغيرها، تجيب بنموذجها الخاص.',
    state_ip: 'استنفدت إجاباتك المجانية لهذا اليوم. تتوفر إجابات أخرى الساعة {time}. البحث متاح كالمعتاد.',
    state_site: 'نفدت إجابات الذكاء الاصطناعي لهذا اليوم للجميع. تتوفر إجابات أخرى الساعة {time}. البحث متاح كالمعتاد.',
    ph_ip: 'إجابات مجانية أخرى الساعة {time}',
    ph_site: 'إجابات أخرى الساعة {time}',
    last: 'كانت هذه آخر إجابة لك من الذكاء الاصطناعي اليوم. تتوفر إجابات أخرى الساعة {time}.',
    nearly: 'أوشكت إجابات الذكاء الاصطناعي لهذا اليوم على النفاد · إجابات أخرى الساعة {time}',
  },
}

/** Keys from before 2026-11-20 that a script loaded earlier may still ask for. */
const OLD_KEYS = { one_left: 'nearly' }

/** A string of the table in the page's language (English when a key or language is missing). */
export function lt(lang, k, vars) {
  if (Object.hasOwn(OLD_KEYS, k)) k = OLD_KEYS[k]
  let s = (LIMIT_S[lang] || LIMIT_S.en)[k] ?? LIMIT_S.en[k] ?? k
  if (vars) for (const [a, b] of Object.entries(vars)) s = s.split(`{${a}}`).join(String(b))
  return s
}

/** The key of one of a limit's texts: which = "used" (the card's line), "state" (the header's Ask button) or "ph" (the
 *  ask box's placeholder); for everyone's limit or the person's own. */
export function limitKey(lim, which) {
  return !lim || lim.scope !== 'ip' ? `${which}_site` : `${which}_ip`
}

/** {time, rel, date} for a reset instant in the viewer's own time zone ("12:00 AM", "in 9 hours", "December 1"). */
export function resetWords(iso, lang, now = Date.now()) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return { time: '', rel: '', date: '' }
  let time = ''
  try {
    time = at.toLocaleTimeString(lang, { hour: 'numeric', minute: '2-digit' })
  } catch {
    time = at.toLocaleTimeString()
  }
  let date = ''
  try {
    date = at.toLocaleDateString(lang, { month: 'long', day: 'numeric' })
  } catch {
    date = at.toDateString()
  }
  const mins = Math.max(1, Math.round((at.getTime() - now) / 60000))
  let rel = ''
  try {
    const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
    rel = mins < 60 ? rtf.format(mins, 'minute') : rtf.format(Math.round(mins / 60), 'hour')
  } catch {
    rel = `${Math.round(mins / 60)} h`
  }
  return { time, rel, date }
}


// ---------------------------------------------------------------- memory

/**
 * What a reply says about the limit, as {key, entry} to remember, or null.
 *   429 {error: "limit", scope: "ip"|"global"|"budget", limit, resets_at} -> per person ("ip") for IP_RECHECK_MS at most;
 *   "global" (this endpoint, everyone) and "budget" (every endpoint, everyone, key "site") for SITE_RECHECK_MS at most.
 *   200 with usage {limit, remaining: 0, resets_at} -> that was the last one today: per person, as above.
 */
export function limitFromReply(status, data, bucket, now = Date.now()) {
  if (!BUCKETS.has(bucket) || !data || typeof data !== 'object') return null
  if (status === 429 && data.error === 'limit') {
    const resets = Date.parse(data.resets_at)
    const at = Number.isFinite(resets) && resets > now ? resets : now + SITE_RECHECK_MS
    const limit = typeof data.limit === 'number' ? data.limit : null
    const resets_at = new Date(at).toISOString()
    let own = data.scope === 'ip'
    if (own) {
      const entry = { scope: 'ip', limit, resets_at, until: Math.min(at, now + IP_RECHECK_MS) }
      return { key: bucket, entry }
    }
    const entry = { scope: 'site', limit: null, resets_at, until: Math.min(at, now + SITE_RECHECK_MS) }
    return { key: data.scope === 'budget' ? 'site' : bucket, entry }
  }
  const u = data.usage
  if (status >= 200 && status < 300 && u && u.remaining === 0 && typeof u.limit === 'number' && u.limit > 0) {
    const at = Date.parse(u.resets_at)
    if (Number.isFinite(at) && at > now) {
      const entry = { scope: 'ip', limit: u.limit, resets_at: new Date(at).toISOString(), until: Math.min(at, now + IP_RECHECK_MS) }
      return { key: bucket, entry }
    }
  }
  return null
}

/** The limit that holds for this bucket now (its own, else the site-wide one), or null. */
export function activeLimit(store, bucket, now = Date.now()) {
  if (!store || typeof store !== 'object') return null
  for (const k of [bucket, 'site']) {
    const e = store[k]
    if (e && typeof e === 'object' && typeof e.until === 'number' && e.until > now && (e.scope === 'ip' || e.scope === 'site')) return e
  }
  return null
}

/** The store without entries that ended (and without anything malformed). */
export function pruneStore(store, now = Date.now()) {
  const out = {}
  if (!store || typeof store !== 'object') return out
  for (const [k, e] of Object.entries(store)) if (BUCKETS.has(k) && activeLimit({ [k]: e }, k, now)) out[k] = e
  return out
}

let memory = {} // a tab without localStorage (private mode, blocked): the same rules for this page view
const readStore = () => {
  try {
    const raw = localStorage.getItem(LIMIT_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return memory
  }
}
const writeStore = (store) => {
  memory = store
  try {
    if (Object.keys(store).length) localStorage.setItem(LIMIT_KEY, JSON.stringify(store))
    else localStorage.removeItem(LIMIT_KEY)
  } catch {
    /* storage blocked: memory only */
  }
}
const announce = () => {
  try {
    document.dispatchEvent(new CustomEvent(LIMIT_EVENT))
  } catch {
    /* no document (tests) */
  }
}

/** The limit that holds for this bucket now, or null. */
export function knownLimit(bucket) {
  return activeLimit(readStore(), bucket)
}

/**
 * Note what a reply says: a limit (429, or 0 left) is remembered; an answer that went through with some left clears
 * this bucket's entry (a limit that no longer holds: midnight passed, another network). Returns the entry kept, or null.
 */
export function noteReply(status, data, bucket) {
  const store = pruneStore(readStore())
  const hit = limitFromReply(status, data, bucket)
  if (hit) {
    store[hit.key] = hit.entry
    writeStore(store)
    announce()
    return hit.entry
  }
  const u = data && data.usage
  if (status >= 200 && status < 300 && u && typeof u.remaining === 'number' && u.remaining > 0 && (store[bucket] || store.site)) {
    delete store[bucket]
    delete store.site // an answer went through: the day's budget is not used up
    writeStore(store)
    announce()
  }
  return null
}

/** "left" (≤ 20% of the day's allowance left, at least the last one: the answer surfaces say "almost used up", key
 *  `nearly`, never how many) or "last" (0 left: "that was the last"). */
export function usageKind(usage) {
  if (!usage || typeof usage.remaining !== 'number' || typeof usage.limit !== 'number' || usage.limit <= 0) return ''
  if (usage.remaining <= 0) return 'last'
  return usage.remaining <= Math.max(1, Math.floor(usage.limit * 0.2)) ? 'left' : ''
}

// ---------------------------------------------------------------- the library's closest videos (GET /search)

/** The first long-video cards of a parsed /search page: [{video_id, title, channel, dur}]. */
export function searchPageCards(doc, n = 4) {
  const out = []
  for (const card of doc.querySelectorAll('.sr-videos article.card[data-video-id]')) {
    if (card.classList.contains('card--short')) continue
    const id = card.getAttribute('data-video-id') || ''
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || out.some((v) => v.video_id === id)) continue
    out.push({
      video_id: id,
      title: (card.querySelector('.card__link')?.textContent || '').trim(),
      channel: (card.querySelector('.card__channel')?.textContent || '').trim(),
      dur: (card.querySelector('.card__dur')?.textContent || '').trim(),
    })
    if (out.length >= n) break
  }
  return out
}

/** The library's closest videos for a question: the top of the search page "See all results" opens. [] on failure. */
export async function searchVideos(q, n = 4, timeoutMs = 8000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const r = await fetch(searchHref(q), { signal: ctrl.signal, headers: { accept: 'text/html' } })
    if (!r.ok) return []
    const doc = new DOMParser().parseFromString(await r.text(), 'text/html')
    return searchPageCards(doc, n)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}
export const searchHref = (q) => `/search?q=${encodeURIComponent(String(q || '').trim().slice(0, 200))}`

// ---------------------------------------------------------------- the card

const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}
const SVG_NS = 'http://www.w3.org/2000/svg'
function icon(paths, cls) {
  const s = document.createElementNS(SVG_NS, 'svg')
  s.setAttribute('viewBox', '0 0 24 24')
  s.setAttribute('width', '20')
  s.setAttribute('height', '20')
  s.setAttribute('fill', 'none')
  s.setAttribute('stroke', 'currentColor')
  s.setAttribute('stroke-width', '1.8')
  s.setAttribute('stroke-linecap', 'round')
  s.setAttribute('stroke-linejoin', 'round')
  s.setAttribute('aria-hidden', 'true')
  s.setAttribute('class', cls)
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path')
    p.setAttribute('d', d)
    s.append(p)
  }
  return s
}
const clockIcon = () => icon(['M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z', 'M12 7.5V12l3 2'], 'ai-limit__icon')
const pauseIcon = () => icon(['M9.5 7v10', 'M14.5 7v10'], 'ai-limit__icon')
const searchIcon = () => icon(['M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Z', 'm15.3 15.3 4.7 4.7'], 'ai-limit__go-i')
const plugIcon = () => icon(['M9 3v4M15 3v4', 'M6.5 7h11v3.5a5.5 5.5 0 0 1-11 0V7Z', 'M12 16v5'], 'ai-limit__go-i')
const chevIcon = () => icon(['m9.5 6 6 6-6 6'], 'ai-limit__chev')

function videoCard(v) {
  const li = el('li', 'ai-vcard')
  const a = el('a', 'ai-vcard__link')
  a.href = `/v/${v.video_id}`
  const media = el('span', 'ai-vcard__media')
  const img = el('img', 'ai-vcard__thumb')
  Object.assign(img, { src: `https://i.ytimg.com/vi_webp/${encodeURIComponent(v.video_id)}/hq720.webp`, alt: '', loading: 'lazy', decoding: 'async', width: 1280, height: 720 })
  img.addEventListener('error', () => img.classList.add('is-broken'), { once: true })
  media.append(img)
  if (v.dur) media.append(el('span', 'ai-vcard__dur', v.dur))
  const text = el('span', 'ai-vcard__text')
  const title = el('span', 'ai-vcard__title', v.title || v.video_id)
  title.dir = 'auto'
  const meta = el('span', 'ai-vcard__meta', v.channel || '')
  meta.dir = 'auto'
  text.append(title, meta)
  a.append(media, text)
  li.append(a)
  return li
}
function skelCard() {
  const li = el('li', 'ai-vcard ai-skel-card')
  li.setAttribute('aria-hidden', 'true')
  li.append(el('span', 'ai-skel ai-skel--media'), el('span', 'ai-skel ai-skel--line'), el('span', 'ai-skel ai-skel--line ai-skel--short'))
  return li
}
function goRow(href, iconNode, label, sub) {
  const li = el('li')
  const a = el('a', 'ai-limit__row')
  a.href = href
  const text = el('span', 'ai-limit__go-text')
  text.append(el('span', 'ai-limit__go-label', label))
  if (sub) text.append(el('span', 'ai-limit__go-sub', sub))
  a.append(iconNode, text, chevIcon())
  li.append(a)
  return li
}


/**
 * The card for a refused question. o = {lang, scope: "ip"|"site", resets_at, q, search: show "See all results" and the
 * closest videos (false on the search page itself, where both are already there), extra: one more line (the watch page's
 * transcript note), videos: [{video_id, title, channel, dur}] already known (skips the fetch), agents: offer "Use
 * FashionTube in your own AI" (default: agentsOn(), what the page says)}. A remembered limit (limitFromReply's entry)
 * can be spread into o.
 *
 * In three parts, value first: (1) when answers come back (a closed ring: today's are used); (2) the library's closest
 * videos for the question, with "See all results" beside them; (3) "Use FashionTube in your own AI" as a quiet row.
 * Everyone's limit (the day's budget) has a grey ring with a pause sign: it is not the person's own limit.
 */
export function limitCard(o) {
  const lang = o.lang || 'en'
  const site = o.scope !== 'ip'
  const q = String(o.q || '').trim()
  const card = el('section', 'ai-limit')
  card.dataset.scope = site ? 'site' : 'ip'
  const head = el('div', 'ai-limit__head')
  const badge = el('span', 'ai-limit__badge')
  badge.append(site ? pauseIcon() : clockIcon())
  head.append(badge, el('p', 'ai-limit__text', lt(lang, limitKey(o, 'used'), resetWords(o.resets_at, lang))))
  card.append(head)
  if (o.extra) card.append(el('p', 'ai-limit__extra', o.extra))
  if (o.search && q) {
    const lib = el('div', 'ai-limit__lib')
    const top = el('div', 'ai-limit__lib-head')
    const all = el('a', 'ai-limit__all')
    all.href = searchHref(q)
    all.append(searchIcon(), el('span', '', lt(lang, 'see_all')), chevIcon())
    top.append(el('h3', 'ai-limit__kicker', lt(lang, 'lib')), all)
    const rail = el('ol', 'ai-limit__rail')
    lib.append(top, rail)
    card.append(lib)
    const fill = (list) => {
      // nothing close in the library: "See all results" stays, on its own
      if (!list.length) return void (rail.remove(), top.firstChild?.remove(), lib.classList.add('is-empty'))
      rail.replaceChildren(...list.map(videoCard))
    }
    if (Array.isArray(o.videos)) fill(o.videos)
    else {
      for (let i = 0; i < 3; i++) rail.append(skelCard())
      lib.setAttribute('aria-busy', 'true')
      searchVideos(q).then((list) => {
        lib.removeAttribute('aria-busy')
        fill(list)
      })
    }
  }
  const next = el('div', 'ai-limit__next')
  if (o.agents ?? agentsOn()) {
    const go = el('ul', 'ai-limit__go')
    go.append(goRow('/agents', plugIcon(), lt(lang, 'own_ai'), lt(lang, 'own_ai_sub')))
    next.append(go)
  }
  if (next.childElementCount) card.append(next)
  return card
}

/** The agent access is on for this page: its body does not say data-agents="off" (views/layout.tsx; AGENT_ACCESS). A page
 *  kept from before the switch, or no document (tests), reads as on. */
export const agentsOn = () => globalThis.document?.body?.dataset?.agents !== 'off'

/** The notice once 80% of today's answers are used ("almost used up · more at …") or after the last one ("That was
 *  your last AI answer today"), as a small line with a nearly closed ring; text = the line (ai.js usageText). */
export function nearlyNote(text, cls = '') {
  const p = el('p', `ai-note ai-nearly${cls ? ` ${cls}` : ''}`)
  const ring = el('span', 'ai-nearly__ring')
  ring.setAttribute('aria-hidden', 'true')
  p.append(ring, el('span', 'ai-nearly__text', text))
  return p
}


// ---------------------------------------------------------------- the header's Ask button (every page, from app.js)

/** Marks the header's search-or-ask field while the free answers are used up: a quieter Ask button that says why (it
 *  still opens /ask, where the card shows at once). Clears the mark once the limit ends. */
export function paintAskButtons(lang) {
  const lim = knownLimit('agent')
  for (const form of document.querySelectorAll('.search-form')) {
    const btn = form.querySelector('.search-form__ask')
    if (!btn) continue
    let desc = btn.querySelector('[data-ai-limit-desc]')
    if (!lim) {
      delete form.dataset.aiLimit
      desc?.remove()
      if (btn.dataset.titleWas != null) {
        btn.title = btn.dataset.titleWas
        delete btn.dataset.titleWas
      }
      continue
    }
    const text = lt(lang, limitKey(lim, 'state'), resetWords(lim.resets_at, lang))
    form.dataset.aiLimit = lim.scope
    if (btn.dataset.titleWas == null) btn.dataset.titleWas = btn.title || ''
    btn.title = text
    if (!desc) {
      desc = el('span', 'visually-hidden')
      desc.dataset.aiLimitDesc = ''
      btn.append(desc)
    }
    desc.textContent = ` ${text}`
  }
  return lim
}
