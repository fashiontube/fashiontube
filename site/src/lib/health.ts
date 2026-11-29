// GET /healthz: one address an outside monitor can poll (README, "When something breaks"). Nothing inside the Worker can
// say that the Worker itself is down, so a free uptime monitor polls this every few minutes and alerts on anything but
// 200. One request checks three things:
//   the Worker answers   (any reply at all)
//   D1 answers           (one primary-key read of meta, 1 row; 503 "db" when D1 refuses or fails)
//   the cron runs        (meta.updated_at is written at the end of every daily-update run, every 5 minutes; older than
//                         HEALTH_STALE_MIN minutes, default 30, = 503 "stale"; checked only while INGEST_ENABLED is "1")
// The body is one short line of plain text; never cached; no visitor data, no error text from D1.

export type Health = { status: 200 | 503; body: string }

export const HEALTH_STALE_MIN = 30

/** The verdict from the time of the last daily-update run (meta.updated_at, ISO) and whether the update is on. */
export function healthOf(updatedAt: string | null | undefined, now: number, ingestOn: boolean, staleMin = HEALTH_STALE_MIN): Health {
  if (!ingestOn) return { status: 200, body: 'ok (daily update off)' }
  const at = updatedAt ? Date.parse(updatedAt) : NaN
  if (!Number.isFinite(at)) return { status: 503, body: 'stale: the daily update has not run yet' }
  const min = Math.max(0, Math.floor((now - at) / 60_000))
  if (min > Math.max(1, staleMin)) return { status: 503, body: `stale: the daily update last ran ${min} min ago` }
  return { status: 200, body: `ok (daily update ${min} min ago)` }
}

/** The same verdict, read from D1 (a failed read is "db"). */
export async function checkHealth(db: D1Database, env: { INGEST_ENABLED?: string; HEALTH_STALE_MIN?: string }, now = Date.now()): Promise<Health> {
  let updatedAt: string | null = null
  try {
    updatedAt = (await db.prepare(`SELECT value FROM meta WHERE key = 'updated_at'`).first<{ value: string }>())?.value ?? null
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { status: 503, body: `db: ${/overloaded/i.test(msg) ? 'overloaded' : 'error'}` }
  }
  const stale = Number(env.HEALTH_STALE_MIN)
  return healthOf(updatedAt, now, (env.INGEST_ENABLED ?? '').trim() === '1', Number.isFinite(stale) && stale > 0 ? stale : HEALTH_STALE_MIN)
}
