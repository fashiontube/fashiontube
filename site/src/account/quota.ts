// Atomic AI counters in the accounts database (launch review 2026-11-21, C2). KV cannot count under a burst (read, call,
// then write: many parallel requests read the same count and all pass), so the site-wide counts of the AI features (the
// day's token budget, each endpoint's requests a day: ai/guard.ts) are kept in the auth_limits table the sign-in limits
// already use (auth.ts): one upsert that adds only while the window's count stays within the limit and returns the new
// count, or no row when it would not. Taken before the model call, given back when no answer came. The per-visitor and
// per-person counts stay in KV (ai/guard.ts). Rows are swept by the cron through auth_limits' exp index.
import { etDay } from '../lib/format'

export const QUOTA_SQL = {
  // ?1 key, ?2 window, ?3 expiry (ms), ?4 amount, ?5 limit. In the same window: added only while n + amount <= limit;
  // a new window starts at amount. RETURNING n, or nothing when refused.
  takeUpTo:
    'INSERT INTO auth_limits (key, n, win, exp) VALUES (?1, ?4, ?2, ?3) ON CONFLICT(key) DO UPDATE SET n = CASE WHEN auth_limits.win = excluded.win THEN auth_limits.n + excluded.n ELSE excluded.n END, win = excluded.win, exp = excluded.exp WHERE auth_limits.win <> excluded.win OR auth_limits.n + excluded.n <= ?5 RETURNING n',
  // ?3 may be negative (give back) or positive (tokens past the reservation); never below 0, only in the same window
  adjust: 'UPDATE auth_limits SET n = MAX(0, n + ?3) WHERE key = ?1 AND win = ?2',
  read: 'SELECT n, win FROM auth_limits WHERE key = ?1',
} as const

export type Counter = { key: string; win: number; exp: number }

const DAY = 86_400_000
/** The ET day as a window number (days since 1970 of the ET calendar date) and when its row may be swept. */
export function dayWindow(now = new Date()): { win: number; exp: number } {
  const [y, m, d] = etDay(now).split('-').map(Number)
  const win = Math.floor(Date.UTC(y, m - 1, d) / DAY)
  return { win, exp: (win + 3) * DAY }
}
/** The site-wide counts (ai/guard.ts; launch review 2026-11-21, C2: they were KV read-modify-write, which a burst passes
 *  by a multiple): the day's tokens of one budget ('answers': every endpoint but translations, which have their own) and
 *  the day's requests of one endpoint. */
export const freeTokensKey = (budget: 'answers' | 'translate') => `q:t:free:${budget}`
export const freeGlobalKey = (ep: string) => `q:g:${ep}`

export type Take = Counter & { amount: number; limit: number }

/** Takes every count in one round trip (one D1 batch); when any is refused, gives back the ones that were taken and
 *  says which was refused (its index). Returns the new counts otherwise. */
export async function takeAll(db: D1Database, takes: Take[]): Promise<{ ok: true; n: number[] } | { ok: false; refused: number }> {
  const early = takes.findIndex((t) => !(t.amount <= t.limit))
  if (early >= 0) return { ok: false, refused: early }
  const res = await db.batch<{ n: number }>(takes.map((t) => db.prepare(QUOTA_SQL.takeUpTo).bind(t.key, t.win, t.exp, t.amount, t.limit)))
  const n = res.map((r) => (r?.results?.[0] ? Number(r.results[0].n) : NaN))
  const refused = n.findIndex((x) => !Number.isFinite(x))
  if (refused < 0) return { ok: true, n }
  const back = takes.filter((_t, i) => Number.isFinite(n[i]))
  if (back.length) await db.batch(back.map((t) => db.prepare(QUOTA_SQL.adjust).bind(t.key, t.win, -t.amount)))
  return { ok: false, refused }
}

/** Adds delta (negative = give back) to counters in one round trip. */
export async function adjustAll(db: D1Database, list: (Counter & { delta: number })[]) {
  const real = list.filter((x) => x.delta !== 0)
  if (real.length) await db.batch(real.map((x) => db.prepare(QUOTA_SQL.adjust).bind(x.key, x.win, Math.trunc(x.delta))))
}

/** A counter's value in its current window (0 when it has none). */
export async function readCount(db: D1Database, key: string, win: number): Promise<number> {
  const r = await db.prepare(QUOTA_SQL.read).bind(key).first<{ n: number; win: number }>()
  return r && r.win === win ? Number(r.n) || 0 : 0
}
