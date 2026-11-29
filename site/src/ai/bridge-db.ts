// Web -> library bridge, the D1 part: look up the terms bridge.ts found (or the final model call named) and say which
// ones the library can show ("Watch in the library") and which it cannot ("Not in the library yet", counted per ET day
// in KV wanted:<day> so the operator can see demand; nothing is ingested automatically).
// Indexed queries only (EXPLAIN QUERY PLAN checked 11-15, no scan of videos):
//   ENTITY_SQL  entities by primary key (json_each of up to ~400 slugs)
//   TAGGED_SQL  video_entities primary-key prefix (slug = ?), at most 40 links
//   TITLE_SQL   video_fts MATCH (a title-only AND of the term's words), videos by primary key, at most 12
import { etDay } from '../lib/format'
import { normQuery } from '../lib/behavior'
import { slugify, termMatch, termSlugs, type BridgeTerm } from './bridge.ts'
import { hydrate, type VideoRow } from './retrieve'

export const ENTITY_SQL = `SELECT slug, type, name, count FROM entities WHERE slug IN (SELECT value FROM json_each(?1)) LIMIT 120`
export const TAGGED_SQL = `SELECT video_id FROM video_entities WHERE slug = ?1 LIMIT ?2`
export const TITLE_SQL = `SELECT v.video_id FROM video_fts JOIN videos v ON v.video_id = video_fts.video_id
  WHERE video_fts MATCH ?1 AND v.channel_only = 0 AND v.is_short = 0
  ORDER BY bm25(video_fts, 0.0, 6.0, 1.0, 3.0, 3.0) LIMIT ?2`

type Ent = { slug: string; type: string; name: string; count: number }
export type BridgeHit = { term: string; kind: BridgeTerm['kind']; rows: VideoRow[] }
export type BridgeOut = { hits: BridgeHit[]; misses: string[] }

/** Entity types a term may resolve to: people only for name-shaped candidates (so a place is never a hit or a miss);
 *  never a house alone (the question's own search covers the house). */
const typeOk = (kind: BridgeTerm['kind'], type: string) =>
  kind === 'person' ? type === 'person' || type === 'designer' : type !== 'house' && type !== 'product' && type !== 'item' && type !== 'material' && type !== 'city' && type !== 'region'

/**
 * Terms -> library videos. Per term: the best entity among its slugs (most videos) and its tagged long videos, plus, for
 * a show or a named term, a title match. A show or a named term keeps only videos whose title names it (an event tag
 * also sits on vlogs from the front row); a person keeps those first, else the newest tagged one. One video per channel,
 * at most `perTerm` per term and `total` overall, never one in `skip` (another term's). Misses: a show, or a named term of
 * two or more words, with nothing at all; a single word or a person candidate the library does not know is just dropped.
 */
export async function lookupTerms(db: D1Database, terms: BridgeTerm[], o: { skip?: Set<string>; perTerm?: number; total?: number } = {}): Promise<BridgeOut> {
  const perTerm = o.perTerm ?? 2
  const total = o.total ?? 6
  if (!terms.length) return { hits: [], misses: [] }
  const slugsOf = new Map(terms.map((t) => [t.term, t.kind === 'person' ? [slugify(t.term)] : termSlugs(t.term)]))
  const all = [...new Set([...slugsOf.values()].flat().filter(Boolean))]
  const ents = all.length ? ((await db.prepare(ENTITY_SQL).bind(JSON.stringify(all)).all<Ent>()).results ?? []) : []
  const bySlug = new Map(ents.map((e) => [e.slug, e]))
  const plan: { t: BridgeTerm; ent: Ent | null; match: string | null }[] = []
  for (const t of terms) {
    const cands = (slugsOf.get(t.term) ?? []).map((s) => bySlug.get(s)).filter((e): e is Ent => !!e && e.count >= 1 && typeOk(t.kind, e.type))
    const ent = cands.sort((a, b) => b.count - a.count)[0] ?? null
    // a named house alone ("Chanel") is not a bridge term
    if (!ent && t.kind !== 'person' && (slugsOf.get(t.term) ?? []).some((s) => ents.some((e) => e.slug === s && e.type === 'house'))) continue
    plan.push({ t, ent, match: t.kind === 'person' ? null : termMatch(t.term) })
  }
  const stmts: D1PreparedStatement[] = []
  for (const p of plan) {
    if (p.ent) stmts.push(db.prepare(TAGGED_SQL).bind(p.ent.slug, 40))
    if (p.match) stmts.push(db.prepare(TITLE_SQL).bind(p.match, 12))
  }
  const res = stmts.length ? await db.batch<{ video_id: string }>(stmts) : []
  const got: { tagged: string[]; titled: string[] }[] = []
  let k = 0
  for (const p of plan) {
    const tagged = p.ent ? (res[k++]?.results ?? []).map((r) => r.video_id) : []
    const titled = p.match ? (res[k++]?.results ?? []).map((r) => r.video_id) : []
    got.push({ tagged, titled })
  }
  const rows = await hydrate(db, got.flatMap((g) => [...g.tagged, ...g.titled]), { listedOnly: true })
  const used = new Set(o.skip ?? [])
  const hits: BridgeHit[] = []
  const misses: string[] = []
  let shown = 0
  plan.forEach((p, i) => {
    const row = (id: string) => rows.get(id)
    const long = (r: VideoRow | undefined): r is VideoRow => !!r && !r.is_short
    const words = (p.ent?.name || p.t.term)
      .toLowerCase()
      .split(/[\s/]+/)
      .filter((w) => w.length >= 3)
    const names = (r: VideoRow) => words.length > 0 && words.every((w) => (r.title ?? '').toLowerCase().includes(w))
    const newest = (a: VideoRow, b: VideoRow) => String(b.published_at ?? '').localeCompare(String(a.published_at ?? ''))
    const tagged = got[i].tagged.map(row).filter(long)
    const titled = got[i].titled.map(row).filter(long)
    let list = [...tagged.filter(names).sort(newest), ...titled]
    if (p.t.kind === 'person' && !list.length) list = tagged.sort(newest).slice(0, 1)
    list = [...new Map(list.map((r) => [r.video_id, r])).values()]
    const chans = new Set<string>()
    const pick: VideoRow[] = []
    for (const r of list) {
      if (pick.length >= perTerm || shown >= total) break
      if (used.has(r.video_id) || chans.has(r.channel_id)) continue
      chans.add(r.channel_id)
      used.add(r.video_id)
      pick.push(r)
      shown++
    }
    if (pick.length) hits.push({ term: p.ent && p.t.kind === 'person' ? p.ent.name : p.t.term, kind: p.t.kind, rows: pick })
    else if (!list.length && !tagged.length && (p.t.kind === 'show' || (p.t.kind === 'named' && p.t.term.trim().split(/\s+/).length >= 2))) misses.push(p.t.term)
  })
  return { hits, misses }
}

export const wantedKey = (day: string) => `wanted:${day}`
const WANTED_MAX = 200

type KV = { get(k: string, t: 'json'): Promise<unknown>; put(k: string, v: string, o?: { expirationTtl?: number }): Promise<void> }

/** Count terms the library could not show, per ET day (KV wanted:<day> = {term: count}, at most 200 terms, 60 days). */
export async function recordWanted(kv: KV, terms: string[], now = Date.now()): Promise<void> {
  if (!terms.length) return
  const key = wantedKey(etDay(new Date(now)))
  const cur = ((await kv.get(key, 'json').catch(() => null)) ?? {}) as Record<string, number>
  for (const t of terms) {
    const term = t.replace(/\s+/g, ' ').trim().slice(0, 80)
    // nothing that could identify someone is kept: the same test the viewing statistics use for search words
    if (!term || normQuery(term) === null) continue
    if (term in cur) cur[term]++
    else if (Object.keys(cur).length < WANTED_MAX) cur[term] = 1
  }
  await kv.put(key, JSON.stringify(cur), { expirationTtl: 60 * 24 * 60 * 60 })
}
