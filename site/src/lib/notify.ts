// Messages to the operator's phone, sent by the Worker itself: no local pipeline run needed. Two channels, each off until its
// secret exists; every message goes to all channels that are on.
//   Bark      wrangler secret put BARK_KEY             (the device key shown in the Bark app; fast iOS push)
//   Telegram  wrangler secret put TELEGRAM_BOT_TOKEN   (from @BotFather)
//             wrangler secret put TELEGRAM_CHAT_ID     (the operator's chat with the bot; history on every device)
//   send()   one message to every configured channel; per-channel result (null = channel not configured).
//   push()   true when at least one channel accepted it. Never throws.
//   alert()  something is wrong now. One message per kind per quiet period (KV alert:<kind>), so a failure that
//            repeats on every 5-minute cron run is pushed once. Counted per ET day in ingest_usage (kind alerts).
// The daily report and the rules that turn a daily-update run into alerts are in src/ingest/report.ts.
import { etDay } from './format.ts'

export type NotifyEnv = {
  BARK_KEY?: string
  BARK_SERVER?: string
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_CHAT_ID?: string
  REPORT_LANG?: string // language of the messages: "zh" Chinese, otherwise English (src/ingest/report.ts)
  RL: KVNamespace
  DB: D1Database
}

const SITE = 'https://fashiontube.org'
const DEFAULT_QUIET_HOURS = 6
const TIMEOUT_MS = 10_000

const barkKey = (env: NotifyEnv) => (env.BARK_KEY ?? '').trim()
const tg = (env: NotifyEnv) => ({ token: (env.TELEGRAM_BOT_TOKEN ?? '').trim(), chat: (env.TELEGRAM_CHAT_ID ?? '').trim() })
export const notifyOn = (env: NotifyEnv) => !!barkKey(env) || (!!tg(env).token && !!tg(env).chat)

async function bark(env: NotifyEnv, title: string, body: string, urgent: boolean): Promise<boolean | null> {
  const key = barkKey(env)
  if (!key) return null
  try {
    const r = await fetch(`${(env.BARK_SERVER ?? '').trim().replace(/\/+$/, '') || 'https://api.day.app'}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ device_key: key, title, body: body.slice(0, 900), group: 'FashionTube', level: urgent ? 'timeSensitive' : 'active', url: SITE }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!r.ok) console.error('notify: bark answered', r.status)
    return r.ok
  } catch (err) {
    console.error('notify bark', err instanceof Error ? err.name : 'error')
    return false
  }
}

async function telegram(env: NotifyEnv, title: string, body: string): Promise<boolean | null> {
  const { token, chat } = tg(env)
  if (!token || !chat) return null
  try {
    // the token is part of the URL: never log the URL or a fetch error message (it can quote the URL)
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ chat_id: chat, text: `${title}\n${body}`.slice(0, 3500), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!r.ok) console.error('notify: telegram answered', r.status)
    return r.ok
  } catch (err) {
    console.error('notify telegram', err instanceof Error ? err.name : 'error')
    return false
  }
}

export async function send(env: NotifyEnv, title: string, body: string, urgent = false): Promise<{ bark: boolean | null; telegram: boolean | null }> {
  const [b, t] = await Promise.all([bark(env, title, body, urgent), telegram(env, title, body)])
  return { bark: b, telegram: t }
}

export async function push(env: NotifyEnv, title: string, body: string, urgent = false): Promise<boolean> {
  const r = await send(env, title, body, urgent)
  return r.bark === true || r.telegram === true
}

/** Push once per kind per quiet period. The quiet mark is set only after a channel accepted the message. */
export async function alert(env: NotifyEnv, kind: string, title: string, body: string, quietHours = DEFAULT_QUIET_HOURS): Promise<void> {
  if (!notifyOn(env)) return
  try {
    const k = `alert:${kind}`
    if (await env.RL.get(k)) return
    if (!(await push(env, title, body, true))) return
    await env.RL.put(k, new Date().toISOString(), { expirationTtl: Math.max(1, quietHours) * 3600 })
    await env.DB.prepare(`INSERT INTO ingest_usage (day, kind, n) VALUES (?1, 'alerts', 1) ON CONFLICT(day, kind) DO UPDATE SET n = n + 1`).bind(etDay()).run()
  } catch (err) {
    console.error('notify alert', err instanceof Error ? err.name : 'error')
  }
}
