// Subtitle translation: ~40 numbered lines per call so alignment survives, a few calls in parallel,
// missing lines retried once (renumbered), then the original text as a last resort.
import { translatePrompt } from './prompts'
import type { Provider } from './provider'
import { chunk, parseNumbered, type Line } from './text'

export const CHUNK_LINES = 40
export const MAX_LINES = 1600 // 40 calls; longer videos get the first 1600 lines (partial: true, rest t: "")
export const CONCURRENCY = 4

async function pool<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}

export type TranslateResult = { lines: Line[]; partial: boolean; inTokens: number; outTokens: number; fallbacks: number }

/** Throws if a chunk fails after the provider's retry, or if more than 20% of lines could not be aligned. */
export async function translateLines(
  provider: Provider,
  o: { lines: Line[]; lang: string; title: string; channel: string },
  tally: { inTokens: number; outTokens: number },
): Promise<TranslateResult> {
  const work = o.lines.slice(0, MAX_LINES)
  const chunks = chunk(work, CHUNK_LINES)
  let fallbacks = 0
  const call = async (texts: string[], from: number, prev: string[]) => {
    const r = await provider.complete(translatePrompt({ lang: o.lang, title: o.title, channel: o.channel, texts, prev, from, total: work.length }))
    tally.inTokens += r.inTokens
    tally.outTokens += r.outTokens
    return parseNumbered(r.text, texts.length)
  }
  const done = await pool(chunks, CONCURRENCY, async (ch, ci) => {
    const from = ci * CHUNK_LINES
    const prev = work.slice(Math.max(0, from - 2), from).map((l) => l.t)
    const texts = ch.map((l) => l.t)
    const got = await call(texts, from, prev)
    const missing = got.map((g, i) => (g == null ? i : -1)).filter((i) => i >= 0)
    if (missing.length) {
      const again = await call(missing.map((i) => texts[i]), from + missing[0], prev)
      missing.forEach((i, k) => (got[i] = again[k]))
    }
    return got.map((g, i) => {
      if (g != null && g !== '') return g
      if (g == null) fallbacks++
      return g ?? texts[i]
    })
  })
  if (fallbacks > work.length * 0.2) throw new Error(`translation misaligned: ${fallbacks}/${work.length} lines missing`)
  const flat = done.flat()
  const lines = o.lines.map((l, i) => ({ s: l.s, ...(l.d != null ? { d: l.d } : {}), t: i < flat.length ? flat[i] : '' }))
  return { lines, partial: o.lines.length > MAX_LINES, inTokens: tally.inTokens, outTokens: tally.outTokens, fallbacks }
}
