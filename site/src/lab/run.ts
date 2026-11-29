// /lab: from a question to a result (without the one-line reasons), shared by POST /api/lab (streamed) and
// POST /admin/lab-debug (diagnostics). Steps:
//   rules()   parse the question, look its words up in `entities`, decide the shape by rules (logic.decideShape).
//             Runs before the stream (the router needs to know whether a model call can follow: quota, Turnstile).
//   runLab()  the subject: an entity from the question's own words; only when there is none (a group such as the
//             Antwerp Six, a name in Chinese script, a vague idea) and the shape is not a board, ONE small model call
//             (write.ts topicPrompt) names the subject in English and up to 6 related names, and picks the shape when the
//             rules had no signal. Related names are used only if the library has them (verifyNames). Then retrieval and
//             picking (build.ts). At most this one call before the reasons; the dev mock never calls.
import type { Lang } from '../i18n'
import type { Provider } from '../ai/provider'
import type { AiBindings } from '../ai/types'
import { getIndex, vectorFloor } from '../ai/vector'
import { readProfile } from '../ai/embed-model'
import { buildBoard, buildPath, buildSyllabus, type BuildCtx, type Diag, findEntities, type LabResult, pickEntity, toItem, topicOf, verifyNames } from './build'
import { BOARD_TYPES, buildAnchors, decideShape, type EntityHit, nameNeedles, parseQuestion, type Parsed, type Row, type Shape } from './logic'
import { parseTopic, topicPrompt, type TopicReply } from './write'

export type Rules = {
  parsed: Parsed
  ents: Awaited<ReturnType<typeof findEntities>>
  shape: Shape | null
  /** the library entity named by the question's own words (typed for the shape) */
  subject: (EntityHit & { text: string }) | null
  /** no entity for the subject (and not a board): the topic call will be made (real model only) */
  needsTopic: boolean
  /** the shape was asked for (/guides/play?shape=, e.g. from an AI answer's "Play all"); the topic call keeps it */
  forced?: boolean
}

/** `force`: a shape the caller asks for. A board still needs a house or designer the library has; otherwise it is ignored. */
export async function rules(db: D1Database, q: string, force?: Shape | null): Promise<Rules> {
  const parsed = parseQuestion(q)
  const ents = await findEntities(db, parsed)
  const anchor = pickEntity(ents.cands, ents.found, parsed.hint === 'board' || parsed.years || force === 'board' ? 'board' : null, parsed.rest)
  let shape = decideShape(parsed, anchor?.type ?? null)
  const forced = !!force && (force !== 'board' || (!!anchor && BOARD_TYPES.includes(anchor.type)))
  if (forced) shape = force!
  const subject = shape === 'board' ? anchor : pickEntity(ents.cands, ents.found, shape, parsed.rest)
  return { parsed, ents, shape, subject, needsTopic: shape !== 'board' && !subject, forced }
}

export type Hooks = { step?(step: 'read' | 'find', note?: string): Promise<void>; shape?(shape: Shape): Promise<void> }

export type RunOut = { base: LabResult; rows: Row[]; context: string[]; tokens: number; skip: string[]; topicCall: { made: boolean; reason: string; ms?: number; reply?: TopicReply | null; raw?: string } }

export async function runLab(o: {
  env: AiBindings
  host: string
  p: Provider
  q: string
  lang: Lang
  rules: Rules
  hooks?: Hooks
  diag?: Diag
  /** admin debug: use these as the topic call's names and skip the call */
  names?: string[] | null
}): Promise<RunOut> {
  const { env, p, q, lang } = o
  const { parsed, ents } = o.rules
  const t0 = Date.now()
  let tokens = 0
  let shape = o.rules.shape
  let modelTopic = ''
  let names: string[] = []
  let topicCall: RunOut['topicCall'] = { made: false, reason: o.rules.needsTopic ? 'mock provider: no call' : o.rules.shape === 'board' ? 'board: no model call' : 'the library has an entity for the subject' }
  if (o.names) {
    names = o.names
    topicCall = { made: false, reason: 'names given (debug)' }
  } else if (o.rules.needsTopic && p.name !== 'mock') {
    await o.hooks?.step?.('read', 'topic')
    const tc = Date.now()
    try {
      const r = await p.complete(topicPrompt(q))
      tokens += r.inTokens + r.outTokens
      const reply = parseTopic(r.text)
      topicCall = { made: true, reason: 'no library entity for the subject', ms: Date.now() - tc, reply, ...(o.diag ? { raw: r.text.slice(0, 600) } : {}) }
      if (reply) {
        modelTopic = reply.topic
        names = reply.names
        if (parsed.hint == null && !o.rules.forced && reply.shape) shape = reply.shape
      }
    } catch (err) {
      topicCall = { made: true, reason: `call failed: ${err instanceof Error ? err.message : String(err)}`, ms: Date.now() - tc, reply: null }
      console.error('lab topic failed', err instanceof Error ? err.message : String(err))
    }
  }
  shape ??= 'path'
  let entity = shape === 'board' ? pickEntity(ents.cands, ents.found, 'board', parsed.rest) : o.rules.subject ?? pickEntity(ents.cands, ents.found, shape, parsed.rest)
  const guess = topicOf(parsed, entity, q, modelTopic)
  const tv = Date.now()
  const verified = (await verifyNames(env.DB, [guess, ...names]).catch(() => [] as EntityHit[])).filter((e) => e.slug !== entity?.slug)
  if (o.diag) o.diag.timings.verify_names_ms = Date.now() - tv
  if (shape === 'board' && !entity) entity = verified.find((e) => BOARD_TYPES.includes(e.type)) ? { ...verified.find((e) => BOARD_TYPES.includes(e.type))!, text: '' } : null
  if (shape === 'board' && !entity) shape = 'path' // a board needs a house or designer in the library
  const topic = topicOf(parsed, entity && entity.text ? entity : null, q, modelTopic) || entity?.name || guess
  await o.hooks?.shape?.(shape)
  await o.hooks?.step?.('find')

  const related = verified.filter((e) => e.slug !== entity?.slug).slice(0, 6)
  const base: LabResult = {
    v: 2,
    q,
    lang,
    shape,
    topic,
    entity: entity ? { slug: entity.slug, name: entity.name, type: entity.type } : null,
    ...(related.length ? { related: related.map((e) => e.name) } : {}),
    items: [],
    created_at: new Date().toISOString(),
  }
  const emb = readProfile(env) // the embedding profile of every query (AI_EMBED_READ)
  const ctx: BuildCtx = {
    db: env.DB,
    index: getIndex(env, o.host, undefined, emb),
    ai: env.AI,
    usage: { embedTokens: 0 },
    lang,
    now: Date.now(),
    floor: vectorFloor(env, emb),
    margin: emb.margin,
    diag: o.diag,
  }
  let rows: Row[] = []
  const context: string[] = []
  if (shape === 'board' && entity) {
    const b = await buildBoard(env.DB, entity, parsed, ctx.now)
    if (b) {
      base.board = b.board
      rows = b.rows
    }
  } else {
    // the subject's names (the entity, what the viewer typed, the topic call's subject, a related entity that IS the
    // topic, e.g. "Antwerp Six"); the other related names tie more loosely
    const isTopic = (e: EntityHit) => e.name.toLowerCase() === topic.toLowerCase() || e.name.toLowerCase() === modelTopic.toLowerCase()
    // (a house's or designer's distinctive word stands for it, Maison Margiela -> "margiela"; a technique's does not:
    // "pattern" alone is not pattern cutting)
    const short = entity && BOARD_TYPES.includes(entity.type) ? nameNeedles(entity.name) : []
    const anchorNames = [...(entity ? [entity.name, entity.text, ...short] : []), modelTopic, ...related.filter(isTopic).map((e) => e.name)].filter(Boolean)
    const want = {
      topic,
      embedText: topic,
      extraTexts: related.map((e) => e.name).filter((n) => n.toLowerCase() !== topic.toLowerCase()).slice(0, 4),
      tags: [...(entity ? [{ slug: entity.slug, n: 60 }] : []), ...related.map((e) => ({ slug: e.slug, n: 30 }))].slice(0, 7),
      anchors: buildAnchors(topic, anchorNames, related.filter((e) => !isTopic(e)).map((e) => e.name)),
    }
    if (shape === 'syllabus') {
      const s = await buildSyllabus(ctx, want, parsed)
      if (s) {
        base.syllabus = s.syllabus
        rows = s.rows
        const at = new Map<string, string>()
        for (const w of s.syllabus.weeks) for (const d of w.days) for (const id of d.ids) at.set(id, `week ${w.n}, day ${d.n}`)
        rows.forEach((r) => context.push(at.get(r.video_id) ?? ''))
      }
    } else {
      rows = await buildPath(ctx, want)
      rows.forEach((_, i) => context.push(`step ${i + 1} of ${rows.length}`))
    }
  }
  tokens += ctx.usage.embedTokens
  base.items = rows.map(toItem)
  if (o.diag) o.diag.timings.run_ms = Date.now() - t0
  return { base, rows, context, tokens, skip: [topic, entity?.name ?? ''].filter(Boolean), topicCall }
}
