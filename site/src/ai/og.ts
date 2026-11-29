// Lead images for web source cards: the page's own og:image (sources.ts extractOgImage), read by the Worker from the
// first ~64 KB of the page. At most 4 pages per answer, in parallel, 1.5 s each, https only, never an IP host. Cached
// in KV by URL (og:<sha-256 of the URL>): an image for 7 days, "none" for 1 day (refused, missing, no tag in the first
// 64 KB), "none" for 1 hour after a timeout or a network error. The image is only hotlinked by the browser (<img referrerpolicy="no-referrer">, linked to the page),
// never stored or proxied here; the card drops to text if it does not load.
// Free: no paid service, a few subrequests per web answer. Pages that refuse or are slow simply get no image.
import { extractOgImage, httpsUrl, isIpHost } from './sources.ts'

export const OG_MAX_PAGES = 4
export const OG_TIMEOUT_MS = 1500
export const OG_MAX_BYTES = 64 * 1024
const TTL_HIT = 7 * 24 * 60 * 60
const TTL_MISS = 24 * 60 * 60
const TTL_TRANSIENT = 60 * 60
const UA = 'Mozilla/5.0 (compatible; FashionTube/1.0; +https://fashiontube.org/about)'

type KV = { get(k: string): Promise<string | null>; put(k: string, v: string, o?: { expirationTtl?: number }): Promise<void> }

async function sha(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)]
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}
export const ogKey = async (url: string) => `og:${await sha(url)}`

/** The first `max` bytes of the body as text (stops at </head>, cancels the rest). */
async function headText(resp: Response, max = OG_MAX_BYTES): Promise<string> {
  if (!resp.body) return ''
  const reader = resp.body.getReader()
  const dec = new TextDecoder()
  let out = ''
  let n = 0
  try {
    while (n < max) {
      const { value, done } = await reader.read()
      if (done || !value) break
      n += value.byteLength
      out += dec.decode(value, { stream: true })
      if (/<\/head>/i.test(out)) break
    }
  } finally {
    reader.cancel().catch(() => undefined)
  }
  return out.slice(0, max)
}

/** One page -> its lead image URL, null (none), or undefined (timed out / network error: worth another try later).
 *  Never throws. */
export async function fetchOgImage(pageUrl: string, o: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<string | null | undefined> {
  const url = httpsUrl(pageUrl)
  if (!url || isIpHost(new URL(url).hostname)) return null
  try {
    const resp = await (o.fetch ?? fetch)(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml', range: `bytes=0-${OG_MAX_BYTES - 1}` },
      signal: AbortSignal.timeout(o.timeoutMs ?? OG_TIMEOUT_MS),
    })
    if (!(resp.ok || resp.status === 206) || !/html/i.test(resp.headers.get('content-type') ?? 'text/html')) {
      resp.body?.cancel().catch(() => undefined)
      return null
    }
    return extractOgImage(await headText(resp), resp.url || url)
  } catch {
    return undefined
  }
}

/**
 * Lead images for the first OG_MAX_PAGES cards: KV first, then the pages themselves in parallel. Returns url -> image
 * for the ones that have one. Never throws; a failed page is remembered as "none" for a day.
 */
export async function ogImages(kv: KV, urls: string[], o: { fetch?: typeof fetch; timeoutMs?: number; waitUntil?: (p: Promise<unknown>) => void } = {}): Promise<Record<string, string>> {
  // WEB_OG_TIMEOUT_MS (router.ts) may lengthen the wait in local dev, where pages answer slower than at the edge
  const pages = [...new Set(urls.map((u) => httpsUrl(u)).filter((u): u is string => !!u))].slice(0, OG_MAX_PAGES)
  const out: Record<string, string> = {}
  await Promise.all(
    pages.map(async (u) => {
      const key = await ogKey(u)
      const hit = await kv.get(key).catch(() => null)
      if (hit != null) {
        if (hit !== 'none' && httpsUrl(hit)) out[u] = hit
        return
      }
      const img = await fetchOgImage(u, o)
      if (img) out[u] = img
      const write = kv.put(key, img ?? 'none', { expirationTtl: img ? TTL_HIT : img === null ? TTL_MISS : TTL_TRANSIENT }).catch(() => undefined)
      if (o.waitUntil) o.waitUntil(write)
      else await write
    }),
  )
  return out
}
