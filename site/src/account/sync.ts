// The synced lists (user_state): what the browser keeps in localStorage (public/state.js ft:v1, public/lab.js ft:lab:v1),
// one row per kind. The server stores what the browser sends after checking its shape and caps (the same caps as the
// browser: 500 / 500 / 300 per map / 60), last write wins per kind; the browser does the merging (public/sync.js).
// For the AI: a signed-in person's profile can be read from here when a request carries none (profileFromState).

export const KINDS = ['later', 'history', 'signals', 'guides', 'lang'] as const
export type Kind = (typeof KINDS)[number]
export const isKind = (k: unknown): k is Kind => typeof k === 'string' && (KINDS as readonly string[]).includes(k)

export const CAPS = { later: 500, history: 500, signals: 300, guides: 60 }
/** One kind's JSON, at most (history at 500 entries is about 25 KB). */
export const MAX_KIND_BYTES = 64 * 1024

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/
const LANG = /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/
const num = (v: unknown) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : 0
}
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

type Later = { id: string; t: number }[]
type History = { id: string; t: number; sec: number }[]
type Sig = Record<string, { n: number; last: number }>
type Signals = { channels: Sig; entities: Sig }
type Guides = { saved: Record<string, unknown>[]; progress: Record<string, { w: string[]; last: string | null; at: number }> }

function list<T extends { id: string; t: number }>(v: unknown, map: (o: Record<string, unknown>) => T, cap: number): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const x of arr(v)) {
    const o = obj(x)
    if (typeof o.id !== 'string' || !VIDEO_ID.test(o.id) || seen.has(o.id)) continue
    seen.add(o.id)
    out.push(map(o))
  }
  return out.sort((a, b) => b.t - a.t).slice(0, cap)
}

function sig(v: unknown, ok: (k: string) => boolean): Sig {
  const entries = Object.entries(obj(v))
    .filter(([k, x]) => ok(k) && x && typeof x === 'object')
    .map(([k, x]) => [k, { n: num(obj(x).n), last: num(obj(x).last) }] as const)
    .sort((a, b) => b[1].last - a[1].last)
    .slice(0, CAPS.signals)
  return Object.fromEntries(entries)
}

function guides(v: unknown): Guides {
  const o = obj(v)
  const saved = arr(o.saved)
    .map(obj)
    .filter((s) => typeof s.q === 'string' && s.q.length > 0 && s.q.length <= 300)
    .slice(0, CAPS.guides)
    .map((s) => ({
      q: s.q as string,
      shape: typeof s.shape === 'string' && /^[a-z]{1,16}$/.test(s.shape) ? s.shape : 'path',
      n: Math.min(500, Math.floor(num(s.n))),
      sec: Math.floor(num(s.sec)),
      thumb: typeof s.thumb === 'string' && /^https:\/\/i\.ytimg\.com\/[\w./-]{1,200}$/.test(s.thumb) ? s.thumb : null,
      at: num(s.at),
      ...(typeof s.href === 'string' && s.href.startsWith('/guides/play?') && s.href.length <= 1200 ? { href: s.href } : {}),
    }))
  const progress = Object.fromEntries(
    Object.entries(obj(o.progress))
      .filter(([k, p]) => k.length > 0 && k.length <= 600 && p && typeof p === 'object')
      .map(([k, p]) => {
        const x = obj(p)
        const w = [...new Set(arr(x.w).filter((id): id is string => typeof id === 'string' && VIDEO_ID.test(id)))].slice(0, 200)
        return [k, { w, last: typeof x.last === 'string' && VIDEO_ID.test(x.last) ? x.last : null, at: num(x.at) }] as const
      })
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, CAPS.guides),
  )
  return { saved, progress }
}

/** One kind as the browser sent it -> the same kind checked and capped, or null when it is not that kind at all. */
export function normalizeKind(kind: Kind, v: unknown): unknown {
  switch (kind) {
    case 'later':
      return Array.isArray(v) ? (list(v, (o) => ({ id: o.id as string, t: num(o.t) }), CAPS.later) satisfies Later) : null
    case 'history':
      return Array.isArray(v) ? (list(v, (o) => ({ id: o.id as string, t: num(o.t), sec: Math.round(num(o.sec) * 10) / 10 }), CAPS.history) satisfies History) : null
    case 'signals': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return null
      const o = obj(v)
      return { channels: sig(o.channels, (k) => CHANNEL_ID.test(k)), entities: sig(o.entities, (k) => k.length > 0 && k.length <= 80) } satisfies Signals
    }
    case 'guides':
      return v && typeof v === 'object' && !Array.isArray(v) ? guides(v) : null
    case 'lang':
      return v === null || (typeof v === 'string' && LANG.test(v)) ? v : null
  }
}

/** The AI's taste profile (ai/tools.ts Profile) from the synced rows, as public/state.js topSignals + history make it:
 *  top 8 channels and 8 topics by recency-weighted count (half-life 14 days), the 10 videos watched last. */
export function profileFromState(rows: { kind: string; data: string }[], now = Date.now()) {
  const by = new Map(rows.map((r) => [r.kind, r.data]))
  const parse = (k: string) => {
    try {
      return JSON.parse(by.get(k) ?? 'null')
    } catch {
      return null
    }
  }
  const s = obj(parse('signals'))
  const top = (m: unknown) =>
    Object.entries(obj(m))
      .map(([k, x]) => [k, num(obj(x).n) * Math.pow(0.5, Math.max(0, now - num(obj(x).last)) / 86_400_000 / 14)] as const)
      .filter(([, w]) => w > 0.01)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
  const channels = top(s.channels)
    .filter(([k]) => CHANNEL_ID.test(k))
    .map(([id, w]) => ({ id, w: Math.round(w * 100) / 100 }))
  const entities = top(s.entities).map(([slug, w]) => ({ slug, w: Math.round(w * 100) / 100 }))
  const recent = arr(parse('history'))
    .map(obj)
    .filter((h) => typeof h.id === 'string' && VIDEO_ID.test(h.id))
    .slice(0, 10)
    .map((h) => h.id as string)
  return channels.length || entities.length || recent.length ? { channels, entities, recent } : null
}
