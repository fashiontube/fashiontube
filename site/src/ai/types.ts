import type { Context } from 'hono'
import type { AppEnv, Bindings } from '../env'

/** Workers AI binding, typed loosely (we only call run). Present only if wrangler.jsonc declares "ai" (production default). */
export type AiBinding = { run(model: string, input: unknown): Promise<unknown> }

/** Vars/secrets the AI layer reads, on top of the site Bindings. All optional; defaults live in code. */
export type AiBindings = Bindings & {
  AI?: AiBinding
  /** Vectorize index fashiontube-videos-g256 (profile g256: embeddinggemma-2 at 256 dims, cosine). The read profile's
   *  index missing (always in wrangler dev) -> FTS retrieval. */
  VEC_G256?: Vectorize
  /** Vectorize index fashiontube-shorts-g256 for Shorts (profile g256 only; shorts-index.ts). Missing = Shorts stay keyword-only. */
  VEC_SHORTS?: Vectorize
  AI_EMBED_WRITE?: string // embedding profile the job writes with: g256 (default, the only one; embed-model.ts)
  AI_EMBED_READ?: string // embedding profile every query uses: g256 (default, the only one)
  AI_VECTOR?: string // auto (default: use the read profile's index when bound and not mock/localhost) | off (FTS only, kill switch)
  ADMIN_TOKEN?: string // secret for POST /admin/embed (unset -> the route is 404)
  BARK_KEY?: string // secret: Bark device key for alerts and the daily report (lib/notify.ts); unset = no messages
  BARK_SERVER?: string // optional self-hosted Bark server, default https://api.day.app
  TELEGRAM_BOT_TOKEN?: string // secret: Telegram bot for the same messages (with TELEGRAM_CHAT_ID); unset = Telegram off
  TELEGRAM_CHAT_ID?: string // secret: the chat the bot writes to
  REPORT_LANG?: string // language of the alerts and the daily report: "zh" Chinese, anything else English (default; src/ingest/report.ts)
  AI_EMBED_DAILY_MAX?: string // videos embedded per ET day, all runs together (default 60000)
  AI_EMBED_CRON_N?: string // videos per cron run (default 250; cron every 5 min)
  AI_EMBED_MAX_BAND?: string // embed only channels with band_rank <= this (0 = featured only; default all)
  SEARCH_VECTOR_DAILY_MAX?: string // /search query embeddings per ET day (cache misses only; default 5000; 0 = /search stays FTS-only)
  SEARCH_VECTOR_MIN_SCORE?: string // vector hits under this cosine similarity are dropped; unset = the read profile's floor (embed-model.ts)
  AI_LIMIT_AGENT_IP?: string
  AI_LIMIT_AGENT_GLOBAL?: string
  AI_PROVIDER?: string // auto | workers-ai | openai | mock (auto: localhost -> mock, key -> openai, AI binding -> workers-ai)
  AI_BASE_URL?: string // OpenAI-compatible base, e.g. https://api.deepseek.com
  AI_API_KEY?: string // secret (wrangler secret put AI_API_KEY); never logged
  AI_MODEL?: string // e.g. deepseek-chat
  AI_CF_MODEL?: string // Workers AI model, default @cf/qwen/qwen3-30b-a3b-fp8
  AI_CF_FALLBACK_MODEL?: string // used once if the primary fails; default @cf/meta/llama-3.1-8b-instruct-fp8, "" disables
  AI_TIMEOUT_MS?: string
  AI_LIMIT_TRANSLATE_IP?: string
  AI_LIMIT_TRANSLATE_GLOBAL?: string
  AI_LIMIT_ASK_VIDEO_IP?: string
  AI_LIMIT_ASK_VIDEO_GLOBAL?: string
  AI_LIMIT_ASK_IP?: string
  AI_LIMIT_ASK_GLOBAL?: string
  AI_LIMIT_SUMMARY_IP?: string
  AI_LIMIT_SUMMARY_GLOBAL?: string
  AI_DAILY_TOKEN_BUDGET?: string
  AI_TRANSLATE_DAILY_TOKEN_BUDGET?: string // translations' own day budget (ai/guard.ts freeBudget)
  DEEPSEEK_API_KEY?: string // secret for live web answers (web.ts); unset = web search off (mock on localhost). Never logged
  WEB_DAILY_CALLS?: string // billed web searches + page reads per ET day (default 600; "0" = off)
  WEB_MODEL?: string // DeepSeek model for web answers (default deepseek-flash)
  WEB_OG_TIMEOUT_MS?: string // lead image of a web source: per-page wait (default 1500, at most 5000; og.ts)
  AI_AGENT_REASONING?: string // "none" = the agent's Workers AI DeepSeek calls skip their default thinking
  AI_AGENT_EMBED_TIMEOUT_MS?: string // the agent's wait for a query embedding (default 1500; vector.ts): then keywords alone
  AI_VECTOR_EXACT_MS?: string // budget of the exact-scoring stage of every Vectorize read (default 1000; vec-score.ts): then the approximate order
  AI_MOCK_DELAY_MS?: string // dev only: the mock provider waits this long per call and streams over about as long
}

export type C = Context<AppEnv>
export const aiEnv = (c: C) => c.env as AiBindings

export function numVar(v: string | undefined, def: number): number {
  if (v == null || v.trim() === '') return def
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : def
}
