// Page data kept in KV: answered from the stored copy, refreshed behind the response.
//
// Why: D1 runs one query at a time and refuses every query for some seconds once a 10-second window used too much
// CPU and memory ("D1 DB is overloaded"). The edge HTML cache is per data centre and per language, so a heavy page
// (home, a large house, a search) was computed again and again around the world. KV is global: the heavy read runs
// once, every data centre and language renders from its result.
//
//   fresh   (younger than freshS)  -> the stored value, no D1
//   stale   (older, still stored)  -> the stored value now; one refresh behind the response (see `spacing`)
//   missing                        -> load(), stored behind the response
//
// A refresh that fails (D1 busy) leaves the stored value in place: the page keeps working on slightly old data.
export type SwrCtx = { kv: KVNamespace; waitUntil: (p: Promise<unknown>) => void }
export type SwrOpts<T> = {
  /** seconds a stored value is served without a refresh */
  freshS: number
  /** seconds KV keeps it (it stands in while D1 is busy); at least 60 */
  keepS: number
  /** false = do not store this result (e.g. a search whose vector branch timed out) */
  keep?: (v: T) => boolean
  /** Refreshes of stale values that share this name start at most once per `everyS` seconds, everywhere (a KV marker;
   *  KV is eventually consistent, so this is approximate). For reads so heavy that a few in a row overload D1. */
  spacing?: { name: string; everyS: number }
  /** Called before load() when nothing is stored: a visitor's own uncached read, never a refresh behind a response. It
   *  may throw to refuse the work (lib/rate.ts: the exact limits on new searches). */
  miss?: () => Promise<void>
}
type Box<T> = { at: number; v: T }

/** keys this isolate is refreshing -> when it started (plain values: nothing here is awaited across requests).
 *  An entry older than a minute is ignored: its request was cut off before it could clear it. */
const refreshing = new Map<string, number>()
const REFRESH_GIVE_UP_MS = 60_000

const store = <T>(c: SwrCtx, key: string, v: T, keepS: number) =>
  c.kv.put(key, JSON.stringify({ at: Date.now(), v } satisfies Box<T>), { expirationTtl: Math.max(60, keepS) }).catch((err) => console.error('swr put', key.slice(0, 60), String(err).slice(0, 160)))

/** Store a value computed elsewhere (the cron refreshes the home page's data this way). */
export const swrPut = <T>(kv: KVNamespace, key: string, v: T, keepS: number) => store({ kv, waitUntil: () => undefined }, key, v, keepS)

export async function swr<T>(c: SwrCtx, key: string, o: SwrOpts<T>, load: () => Promise<T>): Promise<T> {
  const box = (await c.kv.get(key, 'json').catch(() => null)) as Box<T> | null
  const usable = !!box && typeof box.at === 'number' && 'v' in box
  if (usable && Date.now() - box.at < o.freshS * 1000) return box.v
  if (usable) {
    if (Date.now() - (refreshing.get(key) ?? 0) > REFRESH_GIVE_UP_MS) {
      refreshing.set(key, Date.now())
      c.waitUntil(
        (async () => {
          try {
            if (o.spacing) {
              const mark = `swr:space:${o.spacing.name}`
              const last = Number(await c.kv.get(mark).catch(() => null)) || 0
              if (Date.now() - last < o.spacing.everyS * 1000) return
              await c.kv.put(mark, String(Date.now()), { expirationTtl: Math.max(60, o.spacing.everyS) }).catch(() => undefined)
            }
            const v = await load()
            if (!o.keep || o.keep(v)) await store(c, key, v, o.keepS)
          } catch (err) {
            console.error('swr refresh', key.slice(0, 60), String(err).slice(0, 160))
          } finally {
            refreshing.delete(key)
          }
        })(),
      )
    }
    return box.v
  }
  if (o.miss) await o.miss()
  const v = await load()
  if (!o.keep || o.keep(v)) c.waitUntil(store(c, key, v, o.keepS))
  return v
}

/** A short, stable key part for free text (a search query): the first 16 bytes of its SHA-256 as hex. */
export async function keyHash(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(d).slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
