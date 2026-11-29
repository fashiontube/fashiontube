// Model providers behind one interface: complete({system, messages, maxTokens, json?}) -> {text, inTokens, outTokens}.
//   workers-ai     the "AI" binding (DEFAULT in production: free daily allocation). Model = var AI_CF_MODEL
//                  (default @cf/qwen/qwen3-30b-a3b-fp8), runtime fallback AI_CF_FALLBACK_MODEL
//                  (default @cf/meta/llama-3.1-8b-instruct-fp8). Avoid llama-3.3-70b-instruct-fp8-fast: it returned unreadable output in our tests.
//   openai-compat  optional upgrade when the AI_API_KEY secret is set (e.g. DeepSeek: AI_BASE_URL https://api.deepseek.com, AI_MODEL deepseek-chat)
//   mock           deterministic offline output so the whole flow runs in `wrangler dev`
// Selection (AI_PROVIDER=auto): localhost -> mock (no real calls from dev unless AI_PROVIDER is set explicitly);
// else AI_API_KEY -> openai-compat; else AI binding -> workers-ai; else 503 ai_unconfigured.
// No Google models anywhere. Keys are never logged; upstream error bodies are truncated and redacted.
import { mockAgentReply } from './agent-mock'
import { sseData } from './stream'
import { estTokens, numberLines, parseNumbered, TS_CITE_RE } from './text'
import { numVar, type AiBindings } from './types'

export type Msg = { role: 'user' | 'assistant'; content: string }
export type Task = 'translate' | 'summary' | 'ask_video' | 'agent' | 'lab'
export type CompleteReq = {
  system: string
  messages: Msg[]
  maxTokens: number
  json?: boolean
  temperature?: number
  /** Only used by the mock (and for log lines). */
  task?: Task
  lang?: string
  /** "none": Workers AI DeepSeek models answer without their default thinking (as the ingest labeler does); other
   *  models and providers ignore it. Set by /lab (src/lab/write.ts) and, with AI_AGENT_REASONING=none, the agent. */
  reasoning?: 'none'
  /** Stream: called with each new piece of the reply as the model writes it (Workers AI stream: true, OpenAI SSE, the
   *  mock in chunks). The result is still the whole reply. If the stream fails before its first piece, the call falls
   *  back to the normal request (and retry / fallback model); after that it throws. */
  onDelta?: (text: string) => void
}
export type CompleteRes = { text: string; inTokens: number; outTokens: number; /** ms to the first streamed piece */ ttft?: number }
export type Provider = { name: 'openai-compat' | 'workers-ai' | 'mock'; model: string; complete(r: CompleteReq): Promise<CompleteRes> }

export class AiError extends Error {
  status: number
  retryable: boolean
  retryAfterMs: number
  constructor(message: string, status = 0, retryable = false, retryAfterMs = 0) {
    super(message)
    this.status = status
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
  }
}

/** AI_PROVIDER=openai without a key: refuse instead of silently falling back to mock. */
export class AiConfigError extends Error {}

const redact = (s: string) => s.replace(/(sk-|Bearer\s+|key[=:]\s*)[A-Za-z0-9._-]{6,}/gi, '$1[redacted]')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Read a model's SSE stream ("data: {…}" lines) to the end: pieces go to onDelta as they come. A deadline covers the
 *  whole read. Returns the text, the usage the stream reported (if any) and the time to the first piece. */
async function readModelStream(body: ReadableStream<Uint8Array>, onDelta: (t: string) => void, deadline: number) {
  const reader = body.getReader()
  const dec = new TextDecoder()
  const t0 = Date.now()
  let buf = ''
  let text = ''
  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined
  let ttft: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    for (;;) {
      const left = deadline - Date.now()
      if (left <= 0) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' })
      const step = await Promise.race([
        reader.read(),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), left)
        }),
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (step.value) buf += dec.decode(step.value, { stream: true })
      let cut
      while ((cut = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, cut).trim()
        buf = buf.slice(cut + 1)
        if (!line.startsWith('data:')) continue
        const d = sseData(line.slice(5))
        if (d.usage) usage = d.usage
        if (d.text) {
          if (ttft == null) ttft = Date.now() - t0
          text += d.text
          onDelta(d.text)
        }
      }
      if (step.done) break
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    reader.cancel().catch(() => undefined)
  }
  return { text, usage, ttft }
}

/** One retry on 429 / 5xx / network error (not on timeout: the caller's budget is already spent). */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    const retry = err instanceof AiError ? err.retryable : !timeout
    if (!retry) throw err
    const wait = err instanceof AiError && err.retryAfterMs ? Math.min(err.retryAfterMs, 4000) : 600 + Math.random() * 600
    await sleep(wait)
    return fn()
  }
}

function openAiCompat(env: AiBindings): Provider {
  const base = (env.AI_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '')
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  const model = env.AI_MODEL || 'deepseek-chat'
  const timeoutMs = numVar(env.AI_TIMEOUT_MS, 45_000)
  return {
    name: 'openai-compat',
    model,
    async complete(r) {
      if (r.onDelta) {
        let streamed = false
        try {
          const resp = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${env.AI_API_KEY}` },
            body: JSON.stringify({ model, messages: [{ role: 'system', content: r.system }, ...r.messages], max_tokens: r.maxTokens, temperature: r.temperature ?? 0.3, stream: true, stream_options: { include_usage: true } }),
          })
          if (resp.ok && resp.body) {
            const onDelta = r.onDelta
            const out = await readModelStream(resp.body, (t) => {
              streamed = true
              onDelta(t)
            }, Date.now() + timeoutMs)
            if (out.text) return { text: out.text, inTokens: out.usage?.prompt_tokens ?? estTokens(r.system + r.messages.map((m) => m.content).join('\n')), outTokens: out.usage?.completion_tokens ?? estTokens(out.text), ttft: out.ttft }
          } else resp.body?.cancel().catch(() => undefined)
        } catch (err) {
          if (streamed) throw err
          console.error('ai stream failed, retrying without', redact(err instanceof Error ? err.message : String(err)).slice(0, 200))
        }
        if (streamed) throw new AiError('stream ended without text', 502, false)
      }
      const body = JSON.stringify({
        model,
        messages: [{ role: 'system', content: r.system }, ...r.messages],
        max_tokens: r.maxTokens,
        temperature: r.temperature ?? 0.3,
        stream: false,
        ...(r.json ? { response_format: { type: 'json_object' } } : {}),
      })
      const data = await withRetry(async () => {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${env.AI_API_KEY}` },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!resp.ok) {
          const detail = redact((await resp.text().catch(() => '')).slice(0, 200))
          const ra = Number(resp.headers.get('retry-after')) * 1000 || 0
          console.error('ai upstream', resp.status, r.task ?? '', detail)
          throw new AiError(`upstream ${resp.status}`, resp.status, resp.status === 429 || resp.status >= 500, ra)
        }
        return (await resp.json()) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } }
      })
      const text = data.choices?.[0]?.message?.content ?? ''
      if (!text) throw new AiError('empty completion', 502, false)
      return {
        text,
        inTokens: data.usage?.prompt_tokens ?? estTokens(r.system + r.messages.map((m) => m.content).join('\n')),
        outTokens: data.usage?.completion_tokens ?? estTokens(text),
      }
    },
  }
}

export const CF_DEFAULT_MODEL = '@cf/qwen/qwen3-30b-a3b-fp8'
export const CF_FALLBACK_MODEL = '@cf/meta/llama-3.1-8b-instruct-fp8'

type CfOut = {
  response?: unknown
  choices?: { message?: { content?: unknown; reasoning_content?: unknown } }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

/** Both Workers AI envelopes: {response} (older models) and OpenAI-style {choices} (newer); content may be a parsed object. */
export function cfText(out: CfOut | null | undefined): string {
  const v = out?.response ?? out?.choices?.[0]?.message?.content
  const text = typeof v === 'string' ? v : v != null && typeof v === 'object' ? JSON.stringify(v) : ''
  return text.replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim()
}

function workersAi(env: AiBindings): Provider {
  const primary = env.AI_CF_MODEL || CF_DEFAULT_MODEL
  const fallback = env.AI_CF_FALLBACK_MODEL ?? CF_FALLBACK_MODEL
  const timeoutMs = numVar(env.AI_TIMEOUT_MS, 45_000)
  const runOnce = async (model: string, r: CompleteReq): Promise<CompleteRes> => {
    // Qwen3 is a hybrid thinking model: "/no_think" turns reasoning off (it would burn output tokens)
    const system = /qwen3/i.test(model) ? `${r.system}\n/no_think` : r.system
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutMs)
    })
    let out: CfOut
    try {
      out = (await Promise.race([
        env.AI!.run(model, {
          messages: [{ role: 'system', content: system }, ...r.messages],
          max_tokens: r.maxTokens,
          temperature: r.temperature ?? 0.3,
          ...(r.json ? { response_format: { type: 'json_object' } } : {}),
          ...(r.reasoning && /deepseek/i.test(model) ? { reasoning_effort: r.reasoning } : {}),
        }),
        timeout,
      ])) as CfOut
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') throw err
      console.error('workers-ai error', model, r.task ?? '', redact(err instanceof Error ? err.message : String(err)).slice(0, 200))
      throw new AiError('workers-ai run failed', 502, true)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    const text = cfText(out)
    if (!text) throw new AiError('empty completion', 502, true)
    return {
      text,
      inTokens: out.usage?.prompt_tokens ?? estTokens(system + r.messages.map((m) => m.content).join('\n')),
      outTokens: out.usage?.completion_tokens ?? estTokens(text),
    }
  }
  /** stream: true. Some models answer a stream request with a plain object: then that is the reply (no pieces). */
  const runStream = async (model: string, r: CompleteReq, onDelta: (t: string) => void): Promise<CompleteRes> => {
    const system = /qwen3/i.test(model) ? `${r.system}\n/no_think` : r.system
    const deadline = Date.now() + timeoutMs
    const out = (await env.AI!.run(model, {
      messages: [{ role: 'system', content: system }, ...r.messages],
      max_tokens: r.maxTokens,
      temperature: r.temperature ?? 0.3,
      stream: true,
      ...(r.reasoning && /deepseek/i.test(model) ? { reasoning_effort: r.reasoning } : {}),
    })) as unknown
    const estIn = () => estTokens(system + r.messages.map((m) => m.content).join('\n'))
    if (out && typeof (out as ReadableStream).getReader === 'function') {
      const got = await readModelStream(out as ReadableStream<Uint8Array>, onDelta, deadline)
      const text = got.text.replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim()
      if (!text) throw new AiError('empty stream', 502, true)
      return { text, inTokens: got.usage?.prompt_tokens ?? estIn(), outTokens: got.usage?.completion_tokens ?? estTokens(text), ttft: got.ttft }
    }
    const text = cfText(out as CfOut)
    if (!text) throw new AiError('empty completion', 502, true)
    onDelta(text)
    return { text, inTokens: (out as CfOut).usage?.prompt_tokens ?? estIn(), outTokens: (out as CfOut).usage?.completion_tokens ?? estTokens(text) }
  }
  return {
    name: 'workers-ai',
    model: primary,
    async complete(r) {
      if (r.onDelta) {
        let streamed = false
        const onDelta = r.onDelta
        try {
          return await runStream(primary, r, (t) => {
            streamed = true
            onDelta(t)
          })
        } catch (err) {
          if (streamed) throw err // pieces already went out: the caller decides
          console.error('workers-ai stream failed, retrying without', redact(err instanceof Error ? err.message : String(err)).slice(0, 200))
        }
      }
      try {
        return await withRetry(() => runOnce(primary, r))
      } catch (err) {
        const timeout = err instanceof Error && err.name === 'TimeoutError'
        if (timeout || !fallback || fallback === primary) throw err
        console.error('workers-ai fallback', primary, '->', fallback)
        return runOnce(fallback, r)
      }
    },
  }
}

// ---------------------------------------------------------------- mock

const MOCK_SUMMARY: Record<string, (title: string, channel: string) => string> = {
  zh: (t, ch) => `（模拟摘要）这是「${ch}」的视频《${t}》。接入真实模型后，这里会是两句话的中文摘要。`,
  'zh-Hant': (t, ch) => `（模擬摘要）這是「${ch}」的影片《${t}》。接上真實模型後，這裡會是兩句話的繁體中文摘要。`,
  en: (t, ch) => `(mock summary) “${t}” from ${ch}. A real model writes a two-sentence summary here once AI_API_KEY is set.`,
}

function lastUser(r: CompleteReq) {
  return [...r.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
}

function mockText(r: CompleteReq): string {
  const u = lastUser(r)
  const lang = r.lang ?? 'en'
  switch (r.task) {
    case 'translate': {
      // translate the numbered block after "LINES:"
      const block = u.split(/^LINES:\s*$/m)[1] ?? u
      const nums = block.split('\n').filter((l) => /^\[\d+\]/.test(l.trim()))
      const parsed = parseNumbered(nums.join('\n'), nums.length)
      return numberLines(parsed.map((t) => `〔${lang}〕${t ?? ''}`))
    }
    case 'summary': {
      const title = /^Title: (.*)$/m.exec(u)?.[1] ?? 'this video'
      const channel = /^Channel: (.*)$/m.exec(u)?.[1] ?? 'the channel'
      return (MOCK_SUMMARY[lang] ?? ((t, ch) => `[${lang}] ${MOCK_SUMMARY.en(t, ch)}`))(title, channel)
    }
    case 'ask_video': {
      const stamps = [...u.matchAll(TS_CITE_RE)].map((m) => m[0])
      const q = /^QUESTION: (.*)$/m.exec(u)?.[1] ?? ''
      if (!stamps.length) return `(mock) There is no transcript for this video, so this answer only uses the title and description. You asked: “${q}”.`
      const a = stamps[Math.min(1, stamps.length - 1)]
      const b = stamps[Math.floor(stamps.length / 2)]
      if (lang === 'zh-Hant') return `（模擬回答）你問的是「${q}」。影片在開頭 ${a} 提到了這一點，後面 ${b} 又展開講了細節。`
      return lang === 'zh'
        ? `（模拟回答）你问的是「${q}」。视频在开头 ${a} 提到了这一点，后面 ${b} 又展开讲了细节。`
        : `(mock) You asked: “${q}”. The video touches on it early on ${a} and comes back to it with more detail at ${b}.`
    }
    case 'agent':
      return mockAgentReply(r.messages, lang)
    default:
      return '(mock) ok'
  }
}

/** The offline mock. AI_MOCK_DELAY_MS (dev only, a --var for wrangler dev) waits that long per call and streams the reply
 *  in small pieces over about the same time, so the live progress and the streamed answer can be seen without a model. */
function mockProvider(delayMs = 0): Provider {
  return {
    name: 'mock',
    model: 'mock',
    async complete(r) {
      const text = mockText(r)
      if (delayMs) await sleep(delayMs)
      if (r.onDelta) {
        const pieces = text.match(/[\s\S]{1,6}/g) ?? [text]
        for (const p of pieces) {
          r.onDelta(p)
          if (delayMs) await sleep(Math.max(5, Math.round(delayMs / 60)))
        }
      }
      return { text, inTokens: estTokens(r.system + r.messages.map((m) => m.content).join('\n')), outTokens: estTokens(text), ...(r.onDelta ? { ttft: delayMs } : {}) }
    },
  }
}
const mock = mockProvider()

const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0|.+\.localhost)$/i
export const isLocalHost = (hostname: string) => LOCAL_HOST.test(hostname)

/** See the header comment for the selection rules. `hostname` is the request's (to detect wrangler dev). */
export function getProvider(env: AiBindings, hostname = ''): Provider {
  const mode = (env.AI_PROVIDER || 'auto').trim().toLowerCase()
  const mockDelay = Math.min(10_000, numVar(env.AI_MOCK_DELAY_MS, 0))
  if (mode === 'mock') return mockDelay ? mockProvider(mockDelay) : mock
  if (mode === 'openai' || mode === 'openai-compat') {
    if (!env.AI_API_KEY) throw new AiConfigError('AI_PROVIDER=openai but the AI_API_KEY secret is not set')
    return openAiCompat(env)
  }
  if (mode === 'workers-ai') {
    if (!env.AI) throw new AiConfigError('AI_PROVIDER=workers-ai but there is no "ai" binding')
    return workersAi(env)
  }
  if (isLocalHost(hostname)) return mockDelay ? mockProvider(mockDelay) : mock
  if (env.AI_API_KEY) return openAiCompat(env)
  if (env.AI) return workersAi(env)
  throw new AiConfigError('no AI provider: add the "ai" binding (Workers AI) or set the AI_API_KEY secret')
}

/** A cache entry written by the mock must not be served once a real provider is configured. */
export const usableCache = (cachedModel: string | undefined, p: Provider) => !(cachedModel === 'mock' && p.name !== 'mock')
