// Worker entry (wrangler.jsonc "main"): the Hono app for requests + the cron for the embedding job, the daily
// update (src/ingest/ingest.ts: RSS discovery, videos.list, Workers AI labels, D1 rows, 30-day refresh; off until
// INGEST_ENABLED=1) and, after them, the sitemap (src/lib/sitemap.ts; SITEMAP_ENABLED "0" = off) and the name index
// pages (src/lib/name-index.ts; NAME_INDEX_ENABLED "0" = off).
// index.tsx stays a plain Hono app (default export); this file only adds `scheduled`.
// Cron: "*/5 * * * *" in wrangler.jsonc ("triggers"). Each run embeds
// up to AI_EMBED_CRON_N videos (default 250) under the daily cap AI_EMBED_DAILY_MAX with the write profile
// (AI_EMBED_WRITE); without that profile's Vectorize binding (VEC_G256 for g256) and AI it logs
// "unconfigured" and returns without any call.
// Local test: npx wrangler dev --test-scheduled, then curl "http://127.0.0.1:8787/__scheduled?cron=*/5+*+*+*+*"
import app, { refreshHome } from '../index'
import { pruneIngest, scheduledIngest, type IngestEnv } from '../ingest/ingest'
import { afterIngest, operatorText } from '../ingest/report'
import { alert } from '../lib/notify'
import { pruneBehavior } from '../lib/behavior'
import { scheduledEmbed } from './embed'
import { sweepAuth } from '../account/auth'
import { D1_BUSY, scheduledSitemap } from '../lib/sitemap'
import { scheduledNameIndex } from '../lib/name-index'
import type { AiBindings } from './types'

/** The 04:00–04:04 America/New_York cron run also deletes behavior aggregates older than 13 months (and old ingest memory). */
const isPruneRun = (ms: number) => {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(ms))
  const get = (t: string) => Number(p.find((x) => x.type === t)?.value ?? -1)
  return get('hour') === 4 && get('minute') < 5
}

/**
 * D1 read replication (DB_READ_REPLICAS "1"; the database must have read replication enabled). Without a session every
 * query goes to the primary, one instance that runs one query at a time. With one, reads go to the nearest replica
 * (one per region, each with its own capacity) and writes are still forwarded to the primary. A replica can be a
 * moment behind the primary: fine for pages. Admin routes, the cron and the daily update keep the primary (they read
 * what they just wrote). The session is made per request and never kept.
 */
export function forRequest(req: Request, env: AiBindings): AiBindings {
  if ((env.DB_READ_REPLICAS ?? '').trim() !== '1') return env
  const db = env.DB as D1Database & { withSession?: (constraint?: string) => unknown }
  if (typeof db.withSession !== 'function' || new URL(req.url).pathname.startsWith('/admin/')) return env
  return { ...env, DB: db.withSession('first-unconstrained') as unknown as D1Database }
}

export default {
  fetch: (req: Request, env: AiBindings, ctx: ExecutionContext) => app.fetch(req, forRequest(req, env), ctx),
  scheduled: (ctrl: ScheduledController, env: AiBindings, ctx: ExecutionContext) => {
    // sign-in codes and counters past their end (account/auth.ts sweepAuth: indexed deletes of ≤ 500 rows on the accounts
    // database, repeated while a batch comes back full, at most 10 batches; nothing when nothing has ended)
    if (env.USERS) ctx.waitUntil(sweepAuth(env.USERS).catch((err) => console.error('auth sweep', String(err).slice(0, 160))))
    const msgOf = (err: unknown) => (err instanceof Error ? err.message : String(err))
    // the home page's data, computed here so that no visitor's request has to (index.tsx: refreshHome)
    const home = refreshHome(env).then(
      () => null,
      (err) => (console.error('home refresh', msgOf(err)), msgOf(err)),
    )
    ctx.waitUntil(home)
    const embed = scheduledEmbed(env).then(
      (rep) => rep.error ?? null,
      (err) => (console.error('scheduled', msgOf(err)), msgOf(err)),
    )
    ctx.waitUntil(embed)
    // the daily update, then its alerts and the daily report (Bark; off without the BARK_KEY secret)
    const ingest = scheduledIngest(env as IngestEnv)
      .then(async (rep) => (await afterIngest(env, rep), { rep, error: rep?.error ?? null }))
      .catch(async (err) => {
        const msg = msgOf(err)
        console.error('ingest', msg)
        await alert(env, 'ingest_crash', ...operatorText(env).ingestCrash(msg))
        return { rep: undefined, error: msg }
      })
    ctx.waitUntil(ingest)
    // the sitemap (lib/sitemap.ts): a bounded slice, after the daily update's own work and the other jobs of this run;
    // not when one of them met D1 refusing work, the daily update found an earlier run still going, or the run is late.
    // Then the name index pages (lib/name-index.ts), under the same conditions, and not when the sitemap met D1 refusing
    // work: one bounded job on D1 at a time.
    ctx.waitUntil(
      Promise.all([ingest, home, embed]).then(async ([i, homeErr, embedErr]) => {
        const after = {
          startedMs: ctrl.scheduledTime,
          refused: [i.error, homeErr, embedErr].some((m) => !!m && D1_BUSY.test(m)),
          busy: i.rep?.skipped === 'busy',
        }
        const sitemap = await scheduledSitemap(env, after).catch((err) => (console.error('sitemap', msgOf(err).slice(0, 200)), undefined))
        await scheduledNameIndex(env, { ...after, refused: after.refused || (!!sitemap?.error && D1_BUSY.test(sitemap.error)) }).catch((err) =>
          console.error('name index', msgOf(err).slice(0, 200)),
        )
      }),
    )
    if (isPruneRun(ctrl.scheduledTime)) {
      ctx.waitUntil(pruneBehavior(env.DB).catch((err) => console.error('prune', String(err).slice(0, 200))))
      if ((env as IngestEnv).INGEST_ENABLED === '1') ctx.waitUntil(pruneIngest(env.DB).catch((err) => console.error('prune ingest', String(err).slice(0, 200))))
    }
  },
}
