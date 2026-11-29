// R2 / KV helpers. R2 objects may be plain JSON or the pipeline's gzip bytes uploaded as-is
// (same sniffing as /api/subs and /api/tr in index.tsx).
import { cleanLines, type Line } from './text'

export async function r2GetJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const obj = (await bucket.get(key)) ?? (await bucket.get(`${key}.gz`))
  if (!obj) return null
  let buf = new Uint8Array(await obj.arrayBuffer())
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
  }
  try {
    return JSON.parse(new TextDecoder().decode(buf)) as T
  } catch {
    return null
  }
}

export async function r2PutJson(bucket: R2Bucket, key: string, value: unknown, meta: Record<string, string> = {}) {
  await bucket.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    customMetadata: meta,
  })
}

/** subs/<id>/<lang>.json -> lines (null if the object is missing or empty). */
export async function loadLines(bucket: R2Bucket, id: string, lang: string): Promise<Line[] | null> {
  const doc = await r2GetJson<{ lines?: unknown }>(bucket, `subs/${id}/${lang}.json`)
  const lines = cleanLines(doc?.lines)
  return lines.length ? lines : null
}

/** Translation cache document at tr/<id>/<lang>.json (also served by GET /api/tr/:id/:lang). */
export type TrDoc = {
  video_id: string
  lang: string
  from: string
  source: string // "ai/<provider>/<model>"
  model: string
  created_at: string
  partial?: boolean
  lines: Line[]
}

export const trKey = (id: string, lang: string) => `tr/${id}/${lang}.json`
export const sumKey = (id: string, lang: string) => `sum:${id}:${lang}`
export const SUMMARY_TTL = 60 * 60 * 24 * 30
