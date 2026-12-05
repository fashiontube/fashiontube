// What the operator hears about the daily update (through lib/notify.ts: Bark, Telegram). Called by the cron after every run.
// The messages are in English, or in Chinese when REPORT_LANG is "zh" (the maintainers' own deployment): OPERATOR_TEXT.
//   alerts        the run failed; YouTube refused the key; the real YouTube quota ran out; every feed failed for
//                 6 runs in a row (30 min); every labeling request failed for 3 runs in a row; the oldest stored
//                 YouTube data is more than REFRESH_ALERT_DAYS (27) days old, so the 30-day refresh is falling behind
//                 (ingest.ts refreshLag: three index lookups each run; repeated every 6 hours while it lasts).
//   daily report  once per ET day, at the first run after 08:00 ET, for the day before: videos listed and removed,
//                 labeled and what that cost, new Shorts (found, labeled and cost, listed, dropped; when INGEST_SHORTS
//                 is on or any were counted), vectors (the read profile's index, and while the embedding model is
//                 being switched the write profile's too: embed-model.ts), rows refreshed, YouTube units, alerts sent.
//                 Numbers come from ingest_usage (one indexed read) and Vectorize describe(); nothing here scans a table.
// A morning without the report means the cron is not running or Bark is unreachable: the one case this cannot push.
import { etDay } from '../lib/format'
import { alert, notifyOn, push, type NotifyEnv } from '../lib/notify'
import { profileIndex, readProfile, writeProfile, type IndexBindings, type ProfileVars } from '../ai/embed-model'
import { PRICE_IN, PRICE_OUT, REFRESH_ALERT_DAYS, type IngestReport } from './ingest'

const REPORT_HOUR_ET = 8
const RSS_RUNS = 6
const LABEL_RUNS = 3

export type ReportLang = 'en' | 'zh'
/** REPORT_LANG: "zh" = Chinese; anything else, or unset, = English. */
export const reportLang = (env: NotifyEnv): ReportLang => ((env.REPORT_LANG ?? '').trim().toLowerCase() === 'zh' ? 'zh' : 'en')

/** The day before, as the daily report counts it. */
export type ReportFigures = {
  day: string // MM-DD
  written: number
  removed: number
  labeled: number
  usd: number
  shorts: { found: number; labeled: number; usd: number; listed: number; chonly: number; dropped: number } | null
  vectors: number | null // the read profile's index; null = describe() failed
  embedded: number
  switching: { read: string; write: string; vectors: number | null } | null // while AI_EMBED_WRITE differs from the read profile
  plays: number
  playedVideos: number
  watchMinutes: number
  clicks: number
  clicksSearch: number
  clicksRelated: number
  /** the AI's entrances (ai/entry.ts ENTRY_KEYS, summed over the kinds of page): the companion shown / its ready
   *  questions tapped / own questions sent; the Ask button opened / its ready questions tapped / own questions sent; the
   *  ring's label shown / tapped; the page's own questions (and the search page's Ask chips) shown / tapped */
  entries?: { cs: number; cq: number; co: number; fo: number; fq: number; ft: number; fs: number; fl: number; ps: number; pq: number }
  refreshed: number
  ytUnits: number
  alerts: number
}

type OperatorText = {
  report: (f: ReportFigures) => { title: string; lines: string[] }
  /** [title, body] of each alert */
  ingestError: (error: string | undefined) => [string, string]
  ingestCrash: (message: string) => [string, string]
  youtubeApi: (reason: string) => [string, string]
  youtubeQuota: () => [string, string]
  rssOutage: () => [string, string]
  labelDown: () => [string, string]
  refreshBehind: (days: number, oldest: string) => [string, string]
  test: () => [string, string]
}

const count = (n: number | null, none: string) => (n == null ? none : n.toLocaleString('en'))

/** Everything the operator receives, per language. The Chinese is what production has always sent. */
export const OPERATOR_TEXT: Record<ReportLang, OperatorText> = {
  en: {
    report: (f) => ({
      title: `FashionTube daily report ${f.day}`,
      lines: [
        `Listed ${f.written} new, removed ${f.removed}`,
        `Labeled ${f.labeled}, cost $${f.usd.toFixed(2)}`,
        ...(f.shorts ? [`Shorts: found ${f.shorts.found}, labeled ${f.shorts.labeled} ($${f.shorts.usd.toFixed(2)}), listed ${f.shorts.listed}` +
          ` (${f.shorts.chonly} more on the channel page only), dropped ${f.shorts.dropped}`] : []),
        f.switching
          ? `Vectors: ${count(f.vectors, 'unreadable')} (${f.switching.read}, in use); new index ${f.switching.write} ${count(f.switching.vectors, 'unreadable')}, ${f.embedded} added yesterday`
          : `Vectors: ${count(f.vectors, 'unreadable')}, ${f.embedded} added yesterday`,
        `Visitors: ${f.plays} plays (${f.playedVideos} videos, ${f.watchMinutes} min in all), ${f.clicks} clicks (search ${f.clicksSearch}, related ${f.clicksRelated})`,
        ...(f.entries ? [`AI entrances: under videos shown ${f.entries.cs}, ready questions tapped ${f.entries.cq}, own questions ${f.entries.co}; Ask button opened ${f.entries.fo}, ready questions tapped ${f.entries.fq}, own questions ${f.entries.ft}; its label shown ${f.entries.fs}, tapped ${f.entries.fl}; questions in the page shown ${f.entries.ps}, tapped ${f.entries.pq}`] : []),
        `Refreshed ${f.refreshed}`,
        `YouTube quota used: ${f.ytUnits}`,
        `Alerts sent: ${f.alerts}`,
      ],
    }),
    ingestError: (error) => ['FashionTube: the daily update failed', (error ?? 'unknown error').slice(0, 300)],
    ingestCrash: (message) => ['FashionTube: the daily update crashed', message.slice(0, 300)],
    youtubeApi: (reason) => ['FashionTube: YouTube refused the request', `Reason: ${reason}. New videos cannot come in for now.`],
    youtubeQuota: () => ['FashionTube: YouTube quota used up', 'No more new videos today; it resumes by itself at 03:00 ET.'],
    rssOutage: () => ['FashionTube: no feed could be read for 30 minutes', 'Finding new videos is paused; what was missed is caught up once the feeds answer.'],
    labelDown: () => ['FashionTube: the labeling model keeps failing', 'New videos are waiting in the queue, not listed.'],
    refreshBehind: (days, oldest) => ['FashionTube: the 30-day refresh is falling behind',
      `The oldest stored YouTube data is ${days} days old (${oldest.slice(0, 10)}); YouTube's policies ask for it to be refreshed or deleted within 30 days. Check the YouTube units and the refresh pace in POST /admin/ingest?status=1 (INGEST_YT_UNITS_DAY, INGEST_REFRESH_MAX_PER_RUN).`],
    test: () => ['FashionTube test', 'Messages get through. The daily report comes every day at 08:00 ET, and an alert as soon as something fails.'],
  },
  zh: {
    report: (f) => ({
      title: `FashionTube 日报 ${f.day}`,
      lines: [
        `新上线 ${f.written} 条，下架 ${f.removed} 条`,
        `打标 ${f.labeled} 条，花费 $${f.usd.toFixed(2)}`,
        ...(f.shorts ? [`Shorts：新发现 ${f.shorts.found}，打标 ${f.shorts.labeled} 条（$${f.shorts.usd.toFixed(2)}），上线 ${f.shorts.listed} 条` +
          `（另 ${f.shorts.chonly} 条只在频道页），筛掉 ${f.shorts.dropped} 条`] : []),
        f.switching
          ? `向量库 ${count(f.vectors, '读不到')} 条（${f.switching.read}，在用）；新库 ${f.switching.write} ${count(f.switching.vectors, '读不到')} 条，昨天新增 ${f.embedded}`
          : `向量库 ${count(f.vectors, '读不到')} 条，昨天新增 ${f.embedded}`,
        `用户行为：播放 ${f.plays} 次（${f.playedVideos} 条视频，共 ${f.watchMinutes} 分钟），点击 ${f.clicks} 次（搜索 ${f.clicksSearch}、相关 ${f.clicksRelated}）`,
        ...(f.entries ? [`AI 入口：视频下的问题被看到 ${f.entries.cs} 次，点现成问题 ${f.entries.cq}、自己问 ${f.entries.co}；提问按钮打开 ${f.entries.fo} 次，点现成问题 ${f.entries.fq}、自己问 ${f.entries.ft}；按钮旁的问题弹出 ${f.entries.fs} 次、被点 ${f.entries.fl} 次；页面里的问题被看到 ${f.entries.ps} 次、被点 ${f.entries.pq} 次`] : []),
        `数据刷新 ${f.refreshed} 条`,
        `YouTube 配额用了 ${f.ytUnits}`,
        `报警 ${f.alerts} 次`,
      ],
    }),
    ingestError: (error) => ['FashionTube：每日更新出错', (error ?? '未知错误').slice(0, 300)],
    ingestCrash: (message) => ['FashionTube：每日更新崩溃', message.slice(0, 300)],
    youtubeApi: (reason) => ['FashionTube：YouTube 接口拒绝了请求', `原因：${reason}。新片暂时收不进来。`],
    youtubeQuota: () => ['FashionTube：YouTube 配额用尽', '今天不再收新片，美东 03:00 自动恢复。'],
    rssOutage: () => ['FashionTube：订阅源连续 30 分钟读不到', '新片发现暂停，恢复后会自动补上。'],
    labelDown: () => ['FashionTube：打标模型连续失败', '新片在排队，没有上线。'],
    refreshBehind: (days, oldest) => ['FashionTube：30 天刷新落后了',
      `最旧的 YouTube 数据已经 ${days} 天（${oldest.slice(0, 10)}），YouTube 政策要求 30 天内刷新或删除。请看 POST /admin/ingest?status=1 里的配额和刷新进度（INGEST_YT_UNITS_DAY、INGEST_REFRESH_MAX_PER_RUN）。`],
    test: () => ['FashionTube 测试', '推送已接通。日报每天美东 08:00 发，出故障会立刻提醒。'],
  },
}

/** The operator's texts in the deployment's REPORT_LANG. */
export const operatorText = (env: NotifyEnv): OperatorText => OPERATOR_TEXT[reportLang(env)]

/** Consecutive bad runs of one kind (KV alertc:<kind>); a good run clears it. */
async function streak(env: NotifyEnv, kind: string, bad: boolean): Promise<number> {
  const k = `alertc:${kind}`
  const cur = Number((await env.RL.get(k)) ?? 0) || 0
  if (!bad) {
    if (cur) await env.RL.delete(k)
    return 0
  }
  await env.RL.put(k, String(cur + 1), { expirationTtl: 6 * 3600 })
  return cur + 1
}

/** The AI's entrances of one day, per kind (bh_click_day rows k -> n; the Ask button's are per kind of page, summed
 *  here); undefined on a day nothing was counted, so the report keeps its lines as before. */
export function entryTotals(rows: { a: string; b: number }[]) {
  if (!rows.length) return undefined
  const t = { cs: 0, cq: 0, co: 0, fo: 0, fq: 0, ft: 0, fs: 0, fl: 0, ps: 0, pq: 0 }
  for (const r of rows) {
    const k = String(r.a).split(':')[0] as keyof typeof t
    if (k in t) t[k] += Number(r.b) || 0
  }
  return t
}

export async function dailyReport(env: NotifyEnv & IndexBindings & ProfileVars & { INGEST_SHORTS?: string }, now = new Date()): Promise<boolean> {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(now))
  if (hour < REPORT_HOUR_ET) return false
  const k = `report:${etDay(now)}`
  if (await env.RL.get(k)) return false
  const day = etDay(new Date(now.getTime() - 86_400_000))
  const rows = (await env.DB.prepare(`SELECT kind, n FROM ingest_usage WHERE day = ?1`).bind(day).all<{ kind: string; n: number }>()).results ?? []
  const n = (kind: string) => rows.find((r) => r.kind === kind)?.n ?? 0
  const usd = (n('ai_in') * PRICE_IN + n('ai_out') * PRICE_OUT) / 1e6
  // The three data layers, so the operator sees every morning that data is really piling up: labels (above), vectors,
  // and what visitors did yesterday. Both behavior reads are a primary-key range on one day.
  // (the AI's entrances are rows of bh_click_day too, src 'ai': counted apart, not as clicks; the same range of one day)
  const [w, c, e] = await env.DB.batch<{ a: number | null; b: number | null; c: number | null }>([
    env.DB.prepare(`SELECT COUNT(*) AS a, SUM(plays) AS b, SUM(watch_s) AS c FROM bh_video_day WHERE day = ?1`).bind(day),
    env.DB.prepare(`SELECT SUM(CASE WHEN src <> 'ai' THEN n END) AS a, SUM(CASE WHEN src = 'search' THEN n END) AS b, SUM(CASE WHEN src = 'related' THEN n END) AS c FROM bh_click_day WHERE day = ?1`).bind(day),
    env.DB.prepare(`SELECT k AS a, SUM(n) AS b, NULL AS c FROM bh_click_day WHERE day = ?1 AND src = 'ai' GROUP BY k`).bind(day),
  ]).catch(() => [])
  const wr = w?.results?.[0]
  const cr = c?.results?.[0]
  const entries = entryTotals((e?.results ?? []) as unknown as { a: string; b: number }[])
  // vectors: the index queries use; while AI_EMBED_WRITE differs (a model switch), also the one being filled
  const count = async (ix: Vectorize | undefined) => (ix ? await ix.describe().then((d) => (d as { vectorCount?: number }).vectorCount ?? null, () => null) : null)
  const rp = readProfile(env)
  const wp = writeProfile(env)
  const [vec, vecNew] = await Promise.all([count(profileIndex(env, rp)), wp.id !== rp.id ? count(profileIndex(env, wp)) : Promise.resolve(undefined)])
  const embedded = Number((await env.RL.get(`embed:${day}:n`)) ?? 0) || 0 // embed.ts keeps this per ET day for 3 days
  // new Shorts (INGEST_SHORTS): their own counters, so the long-video lines above keep their meaning
  const shortsOn = (env.INGEST_SHORTS ?? '').trim() === '1' || rows.some((r) => r.kind.startsWith('shorts_') && r.n)
  const usdShorts = (n('shorts_ai_in') * PRICE_IN + n('shorts_ai_out') * PRICE_OUT) / 1e6
  const { title, lines } = operatorText(env).report({
    day: day.slice(5),
    written: n('written'),
    removed: n('removed'),
    labeled: n('label_videos'),
    usd,
    shorts: shortsOn
      ? { found: n('shorts_found'), labeled: n('shorts_label'), usd: usdShorts, listed: n('shorts_listed'), chonly: n('shorts_chonly'), dropped: n('shorts_dropped') }
      : null,
    vectors: vec,
    embedded,
    switching: vecNew === undefined ? null : { read: rp.id, write: wp.id, vectors: vecNew },
    plays: wr?.b ?? 0,
    playedVideos: wr?.a ?? 0,
    watchMinutes: Math.round((wr?.c ?? 0) / 60),
    clicks: cr?.a ?? 0,
    clicksSearch: cr?.b ?? 0,
    clicksRelated: cr?.c ?? 0,
    ...(entries ? { entries } : {}),
    refreshed: n('refreshed'),
    ytUnits: n('yt_units'),
    alerts: n('alerts'),
  })
  if (!(await push(env, title, lines.join('\n')))) return false
  await env.RL.put(k, '1', { expirationTtl: 3 * 86_400 })
  return true
}

export async function afterIngest(env: NotifyEnv, rep: IngestReport | undefined): Promise<void> {
  if (!notifyOn(env)) return
  const T = operatorText(env)
  try {
    if (rep && !rep.skipped) {
      if (!rep.ok) await alert(env, 'ingest_error', ...T.ingestError(rep.error))
      const s = rep.stopped ?? ''
      if (s === 'no_key' || s.startsWith('api_')) await alert(env, 'youtube_api', ...T.youtubeApi(s))
      else if (s === 'quota_exhausted') await alert(env, 'youtube_quota', ...T.youtubeQuota(), 20)
      if ((await streak(env, 'rss', rep.rss.aborted)) >= RSS_RUNS) await alert(env, 'rss_outage', ...T.rssOutage())
      // Shorts requests (INGEST_SHORTS) count too: a run that only had Shorts to label still says whether the model answers.
      // A run that sent no request says nothing either way and leaves the streak as it is (sweep 2026-11-25: with retries
      // spaced 1 h / 6 h, quiet runs between failing ones reset it, and the alert came late or never)
      const requests = rep.label.requests + (rep.shorts?.label.requests ?? 0)
      const labelDown = requests > 0 && rep.label.failed_requests + (rep.shorts?.label.failed_requests ?? 0) >= requests
      if (requests > 0 && (await streak(env, 'label', labelDown)) >= LABEL_RUNS) await alert(env, 'label_down', ...T.labelDown())
      // YouTube's policy: stored API data is refreshed or deleted within 30 days (the run measured the lag: ingest.ts)
      const lag = rep.refresh?.age_days
      if (lag != null && lag > REFRESH_ALERT_DAYS) await alert(env, 'refresh_behind', ...T.refreshBehind(Math.floor(lag), rep.refresh.oldest ?? ''))
    }
    await dailyReport(env)
  } catch (err) {
    console.error('report', err instanceof Error ? err.message : String(err))
  }
}
