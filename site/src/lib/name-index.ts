// The name index pages, the home name shelves' "More" (2026-11-29: the Houses, Designers and seasons shelves had no
// "More" like the video shelves): /names/houses, /names/designers and /names/seasons list every name worth a page
// as the shelves' picture tiles, in pages of INDEX.page, each kind of name under its own chip (?kind=).
//
//   which names  the largest names of each type by entities.count (idx_entities_type), at least INDEX.minVideos listed
//                long videos, as many as PLAN takes; each kind keeps at most INDEX.maxPerKind (8 pages).
//                houses: sorted into kinds by their own videos' labels (brandKind, after home-names.ts houseKind):
//                fashion houses (the home shelf's rule) then the other clothing brands, beauty, sneakers and shoes,
//                watches and jewellery, other brands (eyewear and the odd one out). designers: by count.
//                seasons: every season, newest show first (showMonth), then styles, eras, items, materials and
//                techniques, each by count (the home shelf keeps the first three kinds only, to match its heading).
//   the cover    home-names.ts pickCover, the home shelf's editorial rule; a name without such a picture takes the best
//                other one of its sample (pickCover `loose`: any channel; a designer's still names them in its title)
//                rather than leave the index, and a name with none keeps its tile without a picture (cover ''). No
//                video is the cover of two tiles of one page (index).
//   the reads    only the cron, a slice per run (runNameIndex, after the sitemap: ai/worker.ts), like the sitemap: the
//                candidates of a list in one statement (CANDIDATES), then one bounded sample per name by primary key
//                (db.nameSampleStmt, the home shelves' statement), at most INDEX.runRows rows a run. A new pass starts
//                at most once every INDEX.passEveryMs; a page's value is written when its last list is done, so the
//                pages keep the previous pass's names meanwhile. A visitor's request reads one KV value, never D1.
//   KV (RL)      names:idx:v1:<index> (the page's tiles by kind) and names:idx:v1:state (the pass under way).
import { nameSampleStmt } from './db'
import { catsOf, houseKind, NAME_SAMPLE, type NameCard, type NameRow, type NameSample, pickCover } from './home-names'

/** D1 refused the work (as lib/sitemap.ts reads it; that module imports this one for the pages' addresses). */
const D1_BUSY = /D1 DB is overloaded|D1_ERROR: Network connection lost|D1 DB reset/i

export type IndexKey = 'houses' | 'designers' | 'seasons'
export const INDEX_KEYS: readonly IndexKey[] = ['houses', 'designers', 'seasons']
export const isIndexKey = (v: string): v is IndexKey => (INDEX_KEYS as readonly string[]).includes(v)

/** The chips of each page, in order; the first is the page without ?kind=. A page with one kind has no chips. */
export const INDEX_KINDS: Record<IndexKey, readonly string[]> = {
  houses: ['fashion', 'beauty', 'shoes', 'watches', 'other'],
  designers: ['designer'],
  seasons: ['season', 'style', 'era', 'item', 'material', 'technique'],
}
/** ?kind= as the page reads it: one of the page's other kinds, else undefined (the first kind, no parameter). */
export const kindParam = (index: IndexKey, v: string | null | undefined) => (v && INDEX_KINDS[index].slice(1).includes(v) ? v : undefined)
/** A page's address as every link writes it, which is its canonical: /names/<index>[?kind=…][&page=n]. */
export function indexHref(index: IndexKey, kind?: string, page = 1): string {
  const sp = new URLSearchParams()
  if (kind && kindParam(index, kind)) sp.set('kind', kind)
  if (page > 1) sp.set('page', String(page))
  const qs = sp.toString()
  return `/names/${index}${qs ? `?${qs}` : ''}`
}
/** Every view worth a crawler's time (the sitemap's pages file): each page and each of its chips, first page only. */
export const indexPaths = () => INDEX_KEYS.flatMap((index) => INDEX_KINDS[index].map((kind) => indexHref(index, kind)))

export const INDEX = {
  /** tiles a page: 2, 3, 4, 5 and 6 columns all end on a full row */
  page: 60,
  /** tiles a kind keeps: 8 pages */
  maxPerKind: 480,
  maxPage: 8,
  /** a name is listed from this many listed long videos (entities.count), as in the sitemap */
  minVideos: 5,
  /** rows a run may read (links and video rows of the samples, and a list's candidates) */
  runRows: 24_000,
  /** sample statements in one D1 batch; a run starts no batch smaller than batchMin (unless that is all the list has left) */
  batchMax: 100,
  batchMin: 20,
  /** a new pass starts at most this long after the previous one started */
  passEveryMs: 24 * 3_600_000,
  /** the cron run started more than this long ago: no index work in this run (as the sitemap) */
  lateMs: 180_000,
  /** no new batch this long after the cron run started */
  deadlineMs: 240_000,
  /** after D1 refused one of our statements, no index work for this long */
  refusalPauseMs: 15 * 60_000,
  /** a page's value outlives a stopped cron by this long; then the page falls back to the home shelf's tiles */
  keepS: 14 * 86_400,
} as const

/** The lists a pass computes, in order: the largest `take` names of one type, `sample` links of each read for its kind and
 *  cover (home-names.ts NAME_SAMPLE: a house needs 200, its sample also says what kind of brand it is). On the local copy
 *  (2026-11-29) the 1,200 largest house names (131 videos and up) are 265 fashion houses, 242 clothing labels, 519
 *  beauty, 105 watch and jewellery, 62 sneaker and shoe brands and 7 others; designers from 5 videos are 2,967. */
export const PLAN: readonly { index: IndexKey; type: string; take: number; sample: number }[] = [
  { index: 'houses', type: 'house', take: 1200, sample: NAME_SAMPLE.house },
  { index: 'designers', type: 'designer', take: 480, sample: NAME_SAMPLE.other },
  { index: 'seasons', type: 'season', take: 480, sample: NAME_SAMPLE.other },
  { index: 'seasons', type: 'style', take: 480, sample: NAME_SAMPLE.other },
  { index: 'seasons', type: 'era', take: 480, sample: NAME_SAMPLE.other },
  { index: 'seasons', type: 'item', take: 480, sample: NAME_SAMPLE.other },
  { index: 'seasons', type: 'material', take: 480, sample: NAME_SAMPLE.other },
  { index: 'seasons', type: 'technique', take: 480, sample: NAME_SAMPLE.other },
]

/** One tile (home-names.ts NameCard; cover '' = no picture) and, on the fashion list, `group` 'label' for a clothing brand
 *  that does not show collections (the list draws a heading where they begin). */
export type IndexCard = NameCard & { group?: 'label' }
/** A page's value: its tiles by kind, in page order, and when they were computed. */
export type NameIndex = { v: 1; at: number; kinds: Record<string, IndexCard[]> }

export const indexKey = (index: IndexKey) => `names:idx:v1:${index}`
export const STATE_KEY = 'names:idx:v1:state'

// ---------------------------------------------------------------- what a house name is, and the seasons' order

/** Label categories (v2 `cat`) that make a brand of each kind. */
const KIND_CATS = {
  beauty: new Set(['makeup', 'skincare', 'haircare', 'fragrance', 'nails']),
  shoes: new Set(['footwear']),
  watches: new Set(['watches', 'jewelry']),
} as const

/**
 * A house name's chip, from its sample (the labels of its own videos, nothing written by hand): a fashion house or a
 * clothing label (home-names.ts houseKind: the label comes after the houses, `group` 'label'); otherwise the kind whose
 * categories at least half of the labeled videos carry, the largest share first: beauty (makeup, skincare, hair,
 * fragrance, nails: Charlotte Tilbury, Shiseido, at or near 100 %), shoes (footwear: Nike 98 %, Dr. Martens 94 %; the
 * labels have no sportswear category, so sports clothes brands such as Lululemon are clothing labels), watches
 * (watches or jewellery: Rolex, Cartier, Tiffany & Co.); else 'other' (eyewear: Ray-Ban, Oakley; a share under half).
 */
export function brandKind(sample: NameSample[]): { kind: 'fashion' | 'beauty' | 'shoes' | 'watches' | 'other'; group?: 'label' } {
  const k = houseKind(sample)
  if (k === 'house') return { kind: 'fashion' }
  if (k === 'label') return { kind: 'fashion', group: 'label' }
  const labeled = sample.map(catsOf).filter((c) => c.length)
  if (!labeled.length) return { kind: 'other' }
  let best: { kind: 'beauty' | 'shoes' | 'watches'; share: number } | null = null
  for (const kind of ['beauty', 'shoes', 'watches'] as const) {
    const share = labeled.filter((c) => c.some((x) => KIND_CATS[kind].has(x))).length / labeled.length
    if (!best || share > best.share) best = { kind, share }
  }
  return best && best.share >= 0.5 ? { kind: best.kind } : { kind: 'other' }
}

/** Two-digit years 00–40 are 20xx, the rest 19xx (as search/season.ts reads them). */
const fullYear = (s: string) => (s.length === 4 ? Number(s) : Number(s) <= 40 ? 2000 + Number(s) : 1900 + Number(s))
/**
 * When a season's collection is shown, in months since year 0 (newest first = largest first): SS27 in September 2026,
 * FW26 in February 2026, Couture SS26 in January 2026, Couture FW26 in July 2026, Resort 2027 in May 2026, Pre-Fall 2026
 * in December 2025, Pre-Spring 2026 in June 2025. The way runway calendars list seasons, interleaved by date. null: a
 * season name of no such shape (listed after the dated ones, by count).
 */
export function showMonth(name: string): number | null {
  let m = /^(Couture )?(SS|FW)(\d{2})$/.exec(name)
  if (m) {
    const y = fullYear(m[3])
    if (m[1]) return y * 12 + (m[2] === 'SS' ? 0 : 6)
    return m[2] === 'SS' ? (y - 1) * 12 + 8 : y * 12 + 1
  }
  m = /^(Resort|Pre-Fall|Pre-Spring) (\d{4})$/.exec(name)
  if (m) return (Number(m[2]) - 1) * 12 + (m[1] === 'Resort' ? 4 : m[1] === 'Pre-Fall' ? 11 : 5)
  return null
}

/** A computed tile before the page's lists are made: its chip. */
export type PassCard = IndexCard & { kind: string }

/** A page's value from its computed tiles: each kind in page order (the fashion list: houses, then clothing labels; the
 *  seasons: newest show first; everything else: by count), at most INDEX.maxPerKind each. */
export function buildIndex(index: IndexKey, cards: PassCard[], now = Date.now()): NameIndex {
  const kinds: Record<string, IndexCard[]> = {}
  const byCount = (a: IndexCard, b: IndexCard) => b.count - a.count || (a.slug < b.slug ? -1 : 1)
  for (const kind of INDEX_KINDS[index]) {
    const list = cards.filter((c) => c.kind === kind)
    if (kind === 'fashion') list.sort((a, b) => (a.group === 'label' ? 1 : 0) - (b.group === 'label' ? 1 : 0) || byCount(a, b))
    else if (kind === 'season') list.sort((a, b) => (showMonth(b.name) ?? -1) - (showMonth(a.name) ?? -1) || byCount(a, b))
    else list.sort(byCount)
    kinds[kind] = list.slice(0, INDEX.maxPerKind).map(({ kind: _k, ...c }) => c)
  }
  return { v: 1, at: now, kinds }
}

/** One computed tile: its chip and its cover (the home shelf's editorial rule first, then `loose`, then none). `how`
 *  says which (for the pass's counts; not stored). */
export function indexCard(row: NameRow, sample: NameSample[], used: Set<string>, now = Date.now()): { card: PassCard; how: 'editorial' | 'loose' | 'none' } {
  const kind = row.type === 'house' ? brandKind(sample) : { kind: row.type }
  const editorial = pickCover(sample, row, used, now)
  const cover = editorial ?? pickCover(sample, row, used, now, true) ?? ''
  if (cover) used.add(cover)
  return { card: { slug: row.slug, type: row.type, name: row.name, count: row.count, cover, ...kind }, how: editorial ? 'editorial' : cover ? 'loose' : 'none' }
}

// ---------------------------------------------------------------- reading a page's value (a visitor's request)

/** The page's stored value, or null (none yet, unreadable, or KV failing: the page falls back, index.tsx). */
export async function readIndex(kv: KVNamespace, index: IndexKey): Promise<NameIndex | null> {
  const v = (await kv.get(indexKey(index), 'json').catch(() => null)) as NameIndex | null
  return v && v.v === 1 && v.kinds && typeof v.kinds === 'object' ? v : null
}

/** The page's slice of one kind: `page` clamped to the kind's last page (a later ?page= reads as the last page). */
export function indexPage(list: IndexCard[], page: number): { cards: IndexCard[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(list.length / INDEX.page))
  const p = Math.min(Math.max(1, page), pages)
  return { cards: list.slice((p - 1) * INDEX.page, p * INDEX.page), page: p, pages }
}

// ---------------------------------------------------------------- the cron's pass

/** A list's candidates. Plan, local copy 2026-11-29: SEARCH entities USING INDEX idx_entities_type (type=? AND count>?);
 *  rows read = rows returned (at most 1,200). */
const CANDIDATES = `SELECT slug, type, name, count FROM entities WHERE type = ?1 AND count >= ?2 ORDER BY count DESC LIMIT ?3`

export type IndexEnv = { DB: D1Database; RL: KVNamespace; NAME_INDEX_ENABLED?: string }
export const indexOn = (env: { NAME_INDEX_ENABLED?: string }) => (env.NAME_INDEX_ENABLED ?? '1').trim() !== '0'

type Pass = {
  id: number
  started_at: string
  /** the list under way (PLAN), its candidates once read, how many of them are done, the page's tiles so far */
  step: number
  cands: NameRow[] | null
  at: number
  cards: PassCard[]
  runs: number
  rows: number
  statements: number
  ms: number
  /** per page and kind: tiles kept; covers from the loose rule; tiles without a picture */
  counts: Partial<Record<IndexKey, Record<string, number>>>
  loose: number
  none: number
}
type LastPass = Omit<Pass, 'step' | 'cands' | 'at' | 'cards'> & { finished_at: string }
export type IndexState = {
  v: 1
  pass: Pass | null
  last_pass?: LastPass
  /** when each page's value was last written */
  built?: Partial<Record<IndexKey, string>>
  last_run?: { at: string; ms: number; rows: number; statements: number; slowest_ms: number; steps: string[]; wrote: string[]; error?: string }
  last_refusal?: string
  last_error?: string
}
const emptyState = (): IndexState => ({ v: 1, pass: null })
export async function loadIndexState(kv: KVNamespace): Promise<IndexState> {
  const st = await kv.get<IndexState>(STATE_KEY, 'json').catch(() => null)
  return st && st.v === 1 ? st : emptyState()
}

export type IndexRun = {
  ok: boolean
  skipped?: 'disabled' | 'late' | 'busy' | 'refused' | 'paused' | 'waiting'
  pass?: number
  started?: boolean
  finished?: boolean
  steps: string[]
  rows: number
  statements: number
  slowest_ms: number
  wrote: string[]
  error?: string
  ms: number
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const rowsRead = (res: D1Result<unknown>, fallback: number) => Number((res.meta as { rows_read?: number } | undefined)?.rows_read ?? fallback) || fallback

/** One run: start a pass when one is due, then read candidates and samples while the row budget and the time allow;
 *  a page's value is written as soon as its last list is done. `startedMs` = when the cron run started. */
export async function runNameIndex(env: IndexEnv, o: { startedMs?: number; now?: number } = {}): Promise<IndexRun> {
  const t0 = Date.now()
  const now = o.now ?? t0
  const startedMs = o.startedMs ?? t0
  const out: IndexRun = { ok: true, steps: [], rows: 0, statements: 0, slowest_ms: 0, wrote: [], ms: 0 }
  const done = () => ((out.ms = Date.now() - t0), out)
  if (!indexOn(env)) return ((out.skipped = 'disabled'), done())
  const st = await loadIndexState(env.RL)
  if (st.last_refusal && now - Date.parse(st.last_refusal) < INDEX.refusalPauseMs) return ((out.skipped = 'paused'), done())
  if (!st.pass) {
    if (st.last_pass && now - Date.parse(st.last_pass.started_at) < INDEX.passEveryMs) return ((out.skipped = 'waiting'), done())
    st.pass = { id: (st.last_pass?.id ?? 0) + 1, started_at: iso(now), step: 0, cands: null, at: 0, cards: [], runs: 0, rows: 0, statements: 0, ms: 0, counts: {}, loose: 0, none: 0 }
    out.started = true
  }
  out.pass = st.pass.id
  const timed = async <T>(p: Promise<T>) => {
    const t = Date.now()
    const r = await p
    out.slowest_ms = Math.max(out.slowest_ms, Date.now() - t)
    return r
  }
  try {
    while (st.pass) {
      const pass = st.pass
      const plan = PLAN[pass.step]
      const late = Date.now() - startedMs > INDEX.deadlineMs
      if (!pass.cands) {
        if (out.steps.length && (late || out.rows + plan.take > INDEX.runRows)) break
        const res = await timed(env.DB.prepare(CANDIDATES).bind(plan.type, INDEX.minVideos, plan.take).all<NameRow>())
        pass.cands = res.results ?? []
        pass.at = 0
        out.statements++
        out.rows += rowsRead(res, pass.cands.length)
        out.steps.push(`${plan.type}:candidates`)
        continue
      }
      const left = pass.cands.length - pass.at
      if (left > 0) {
        // a batch of whole samples within the run's budget: each reads at most `sample` links and their video rows
        const fit = Math.floor((INDEX.runRows - out.rows) / (2 * plan.sample))
        const n = Math.min(INDEX.batchMax, left, fit)
        // a few samples left in the budget: the next run takes them with the next batch, not a round trip of their own
        if (n < 1 || late || (out.steps.length && n < Math.min(left, INDEX.batchMin))) break
        const names = pass.cands.slice(pass.at, pass.at + n)
        const res = await timed(env.DB.batch<NameSample>(names.map((e) => nameSampleStmt(env.DB, e.slug, plan.sample))))
        const used = new Set(pass.cards.map((c) => c.cover).filter(Boolean))
        names.forEach((e, i) => {
          const sample = res[i]?.results ?? []
          out.rows += rowsRead(res[i], 2 * sample.length)
          const { card, how } = indexCard(e, sample, used, now)
          if (how === 'none') pass.none++
          else if (how === 'loose') pass.loose++
          pass.cards.push(card)
        })
        out.statements += names.length
        pass.at += n
        out.steps.push(`${plan.type}:${pass.at}/${pass.cands.length}`)
        continue
      }
      // the list is done; its page too when the next list is another page's
      const next = PLAN[pass.step + 1]
      if (!next || next.index !== plan.index) {
        const value = buildIndex(plan.index, pass.cards, now)
        await env.RL.put(indexKey(plan.index), JSON.stringify(value), { expirationTtl: INDEX.keepS })
        pass.counts[plan.index] = Object.fromEntries(Object.entries(value.kinds).map(([k, list]) => [k, list.length]))
        st.built = { ...st.built, [plan.index]: iso(now + (Date.now() - t0)) }
        out.wrote.push(plan.index)
        pass.cards = []
      }
      pass.step++
      pass.cands = null
      if (pass.step >= PLAN.length) {
        out.finished = true
        const { step: _s, cands: _c, at: _a, cards: _d, ...rest } = pass
        st.last_pass = { ...rest, runs: rest.runs + 1, rows: rest.rows + out.rows, statements: rest.statements + out.statements, ms: rest.ms + (Date.now() - t0), finished_at: iso(now + (Date.now() - t0)) }
        st.pass = null
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    out.ok = false
    out.error = msg.slice(0, 300)
    if (D1_BUSY.test(msg)) st.last_refusal = iso(now + (Date.now() - t0))
    else st.last_error = `${iso(now + (Date.now() - t0))} ${out.error}`
  }
  if (st.pass) {
    st.pass.runs++
    st.pass.rows += out.rows
    st.pass.statements += out.statements
    st.pass.ms += Date.now() - t0
  }
  done()
  st.last_run = { at: iso(now), ms: out.ms, rows: out.rows, statements: out.statements, slowest_ms: out.slowest_ms, steps: out.steps, wrote: out.wrote, ...(out.error ? { error: out.error } : {}) }
  await env.RL.put(STATE_KEY, JSON.stringify(st))
  return out
}

/** Cron entry (ai/worker.ts), after the sitemap of the same run, under the same conditions: not when the run is late, when
 *  one of its jobs met D1 refusing work, or when the daily update found an earlier run still going. One log line per run
 *  that did something. */
export async function scheduledNameIndex(env: IndexEnv, o: { startedMs: number; refused?: boolean; busy?: boolean }): Promise<IndexRun | undefined> {
  if (!indexOn(env)) return undefined // kill switch: no read, no write, no log
  let rep: IndexRun
  const skip = (why: IndexRun['skipped']): IndexRun => ({ ok: true, skipped: why, steps: [], rows: 0, statements: 0, slowest_ms: 0, wrote: [], ms: 0 })
  if (Date.now() - o.startedMs > INDEX.lateMs) rep = skip('late')
  else if (o.refused) rep = skip('refused')
  else if (o.busy) rep = skip('busy')
  else rep = await runNameIndex(env, { startedMs: o.startedMs })
  if (rep.skipped !== 'waiting') console.log(JSON.stringify({ evt: 'name_index', ...rep }))
  return rep
}

/** For POST /admin/ingest?status=1: KV only, no D1. */
export async function nameIndexStatus(env: IndexEnv) {
  const st = await loadIndexState(env.RL)
  const p = st.pass
  return {
    enabled: indexOn(env),
    pass: p ? { id: p.id, started_at: p.started_at, at: `${PLAN[p.step]?.type ?? '?'} ${p.at}/${p.cands?.length ?? '?'}`, step: `${p.step + 1}/${PLAN.length}`, runs: p.runs, rows: p.rows } : null,
    last_full_pass: st.last_pass ?? null,
    next_pass_after: !p && st.last_pass ? iso(Date.parse(st.last_pass.started_at) + INDEX.passEveryMs) : null,
    built: st.built ?? {},
    last_run: st.last_run ?? null,
    last_refusal: st.last_refusal ?? null,
    last_error: st.last_error ?? null,
  }
}
