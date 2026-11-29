// Deterministic stand-in for the model in `wrangler dev` (provider "mock", task "agent"). It speaks the
// same JSON protocol as a real model, so the real parser, tool loop and citation checks run end to end.
// Tool calls come wrapped in a <think> block and a ```json fence on purpose (exercises the parser).
//   greetings / thanks           -> {"final"} directly, no tools
//   a pasted link, or news / "now" / creative director (also in Chinese) -> web_search (with the link), then a final that
//                                   points to the web sources
//   keywords                     -> one tool (whats_hot for "hot / trending" and the Chinese for it, learning_path, explain_term,
//                                   recommend, get_channel, list_tier, search_videos for "this week's shows" or
//                                   anything else), then a final
//                                   answer citing the first ids it saw
//   "#loop" anywhere             -> keeps calling search_videos, even when told to stop (tests the 3-call cap
//                                   and the server's fallback answer)
// No imports and only erasable TypeScript.

type M = { role: 'user' | 'assistant'; content: string }

export const TOOL_RESULT_PREFIX = 'TOOL RESULT'
export const NO_MORE_TOOLS = 'No lookups left'

const GLOSSARY: [RegExp, string][] = [
  [/高定|高级定制|高級訂製|高級定製/, 'haute couture'],
  [/西装|定制|裁缝|西裝|訂製|裁縫/, 'tailoring'],
  [/解构|解構/, 'deconstruction'],
  [/秀场|时装秀|走秀|秀場|時裝秀|秀/, 'runway'],
  [/马吉拉|马丁·马吉拉|馬吉拉|馬丁·馬吉拉/, 'Margiela'],
  [/古着|古著/, 'vintage'],
  [/牛仔|丹寧/, 'denim'],
]

/** Mock "query writing": known zh / zh-Hant terms -> English, trigger words out. */
function topicOf(q: string): string {
  const en = GLOSSARY.filter(([re]) => re.test(q)).map(([, t]) => t)
  const latin = q
    .replace(/[?？!！.,，。]/g, ' ')
    .replace(/\b(build|me|a|an|the|path|to|understand|learn|learning|what|is|are|in|of|on|work|works|explain|give|videos?|for|about|recommend|show|this|week)\b/gi, ' ')
    .replace(/[^\x00-\x7f]+/g, ' ')
    .replace(/['’]s\b/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return [...new Set([...en, ...(latin ? [latin] : [])])].join(' ').trim() || q.slice(0, 60)
}

const fence = (obj: unknown) => `<think>mock: choosing a lookup</think>\n\`\`\`json\n${JSON.stringify(obj)}\n\`\`\``
/** The answer object: headline, body, follow-ups (and names after a web answer). */
const answer = (headline: string, body: string, next: string[], names?: string[]) => JSON.stringify({ headline, final: body, next, ...(names ? { names } : {}) })

function pickTool(q: string): { tool: string; args: Record<string, unknown> } | null {
  const s = q.toLowerCase()
  if (/^(hi|hello|hey|thanks|thank you|你好|您好|谢谢|謝謝|嗨)\b|^(hi|hello|你好|谢谢|謝謝)[!！。.]?$/i.test(q.trim())) return null
  const link = /https?:\/\/[^\s<>"']+/i.exec(q)?.[0]
  if (link) return { tool: 'web_search', args: { query: q.replace(link, ' ').replace(/\s+/g, ' ').trim() || 'Summarise this page', url: link } }
  if (/\bnews\b|creative director|\bnow\b|\bcurrently\b|新闻|新聞|现任|現任|最新消息|创意总监|創意總監/i.test(q)) return { tool: 'web_search', args: { query: q } }
  const handle = /@[\w.-]{2,}/.exec(q)?.[0]
  if (handle) return { tool: 'get_channel', args: { handle } }
  const tier = /\btier\s+([a-z])\b/i.exec(q)?.[1] ?? /([A-Z])\s*[档類]/.exec(q)?.[1]
  if (tier) return { tool: 'list_tier', args: { tier: tier.toUpperCase(), k: 8 } }
  if (/热点|热门|熱點|熱門|trending|what'?s hot|\bhot\b/i.test(q)) return { tool: 'whats_hot', args: { days: 7, k: 5 } }
  if (/(this week|these days|latest shows|这周|本周|這週|本週|最近).*(秀|show|runway)|(秀|shows?).*(这周|本周|這週|本週|this week)/i.test(q)) {
    return { tool: 'search_videos', args: { query: 'runway show', tier: 'P', since: '7d', k: 8 } }
  }
  if (/path|learn|understand|入门|学习|路径|从哪|入門|學習|路徑|從哪/.test(s)) return { tool: 'learning_path', args: { topic: topicOf(q) } }
  if (/what is|what's|what are|explain|meaning|是什么|什么是|啥是|意思|解释|是什麼|什麼是|解釋/.test(s)) return { tool: 'explain_term', args: { term: topicOf(q) } }
  if (/recommend|for me|my taste|推荐|适合我|给我挑|推薦|適合我|給我挑/.test(s)) return { tool: 'recommend', args: { k: 6 } }
  return { tool: 'search_videos', args: { query: topicOf(q), k: 8 } }
}

export function mockAgentReply(messages: M[], lang = 'en'): string {
  // text in the UI language: en (default), zh (Simplified) or zh-Hant (Traditional)
  const L = (en: string, hans: string, hant: string) => (lang === 'zh-Hant' ? hant : lang === 'zh' ? hans : en)
  let qi = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && !messages[i].content.startsWith(TOOL_RESULT_PREFIX)) {
      qi = i
      break
    }
  }
  const q = qi >= 0 ? messages[qi].content.trim() : ''
  const after = messages.slice(qi + 1)
  const calls = after.filter((m) => m.role === 'assistant').length
  const results = after.filter((m) => m.role === 'user' && m.content.startsWith(TOOL_RESULT_PREFIX))
  const loop = q.includes('#loop')

  const NEXT = [L('(mock) What is haute couture?', '（模拟）什么是高定？', '（模擬）什麼是高級訂製？'), L('(mock) Show me Margiela’s tabi', '（模拟）看看马吉拉的分趾鞋', '（模擬）看看 Margiela 的分趾鞋')]
  if (!results.length) {
    const pick = pickTool(q.replace('#loop', '').trim())
    if (!pick) {
      return answer(
        L('(mock) Hi! Ask me about designers, houses, eras or techniques.', '（模拟回答）你好！可以问我设计师、时装屋、年代或工艺。', '（模擬回答）你好！可以問我設計師、時裝屋、年代或工藝。'),
        L('I will pick videos from the library.', '我会从片库里挑视频给你。', '我會從片庫裡挑影片給你。'),
        NEXT,
      )
    }
    return fence(pick)
  }
  if (loop) return fence({ tool: 'search_videos', args: { query: `${topicOf(q.replace('#loop', ''))} ${calls + 1}`, k: 4 } })

  const all = results.map((m) => m.content).join('\n')
  const ids = [...new Set([...all.matchAll(/\[v:([A-Za-z0-9_-]{11})\]/g)].map((x) => x[1]))]
  const lastTool = /^TOOL RESULT (\w+)/.exec(results[results.length - 1].content)?.[1] ?? ''
  // a web answer anywhere in the results (it may come beside a library search): its marks and names carry over
  const web = /TOOL RESULT web_search/.test(all) && !/Web search is unavailable/.test(all)
  const marks = web ? [...new Set([...all.matchAll(/\[w:([A-Z])\]/g)].map((x) => x[1]))].slice(0, 2).map((l) => `[w:${l}]`).join('') : ''
  const names = web ? [...new Set([...all.matchAll(/about "([^"]+)"/g)].map((x) => x[1]))].slice(0, 3) : undefined
  const webLine = web ? L(`From the web: this is the live answer ${marks}.`, `来自网络：这是实时答案${marks}。`, `來自網路：這是即時答案${marks}。`) : ''
  if (!ids.length && web) {
    return answer(
      L('(mock) This comes from a web search, not from the library.', '（模拟回答）这段来自网络搜索，不是片库内容。', '（模擬回答）這段來自網路搜尋，不是片庫內容。'),
      `${webLine}\n\n${L('(mock) It comes from a web search; the sources are the cards below.', '（模拟回答）这段来自网络搜索；来源见下面的卡片。', '（模擬回答）這段來自網路搜尋；來源見下面的卡片。')}`,
      NEXT,
      names,
    )
  }
  if (!ids.length) {
    return answer(
      L(`(mock) Nothing in the library fits “${q}” yet.`, `（模拟回答）片库里还没有对得上「${q}」的视频。`, `（模擬回答）片庫裡還沒有符合「${q}」的影片。`),
      L(
        `(mock) Nothing in the library fits “${q}” yet. Try browsing tier C (Craft & pattern) or tier B (Fashion history).`,
        `（模拟回答）可以先逛逛 C 档（工艺与制版）或 B 档（时尚史）。`,
        `（模擬回答）可以先逛逛 C 類（工藝與打版）或 B 類（時尚史）。`,
      ),
      NEXT,
    )
  }
  if (lastTool === 'learning_path') {
    const steps = ids.slice(0, 6).map((id, i) => `${i + 1}. ` + L(`Step ${i + 1}: builds on the one before`, `第 ${i + 1} 步：先看这一条打基础`, `第 ${i + 1} 步：先看這一部打基礎`) + ` [v:${id}]`)
    return answer(L(`(mock) A path for “${q}” in ${steps.length} steps.`, `（模拟回答）「${q}」的学习路径，共 ${steps.length} 步。`, `（模擬回答）「${q}」的學習路徑，共 ${steps.length} 步。`), steps.join('\n'), NEXT)
  }
  const [a, b, c] = ids
  return answer(
    L(`(mock) For “${q}”, start with the first video below.`, `（模拟回答）关于「${q}」，先看下面第一条。`, `（模擬回答）關於「${q}」，先看下面第一部。`),
    [
      webLine,
      L(
        `(mock) Start with [v:${a}]${b ? `, then compare [v:${b}]` : ''}${c ? ` and [v:${c}]` : ''}.`,
        `（模拟回答）可以先看 [v:${a}]${b ? `，再对照 [v:${b}]` : ''}${c ? ` 和 [v:${c}]` : ''}。`,
        `（模擬回答）可以先看 [v:${a}]${b ? `，再對照 [v:${b}]` : ''}${c ? ` 和 [v:${c}]` : ''}。`,
      ),
    ]
      .filter(Boolean)
      .join('\n\n'),
    NEXT,
    names,
  )
}
