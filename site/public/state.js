// Local state: watch later, history, ForYou signals, language. localStorage only (small); IndexedDB can be added if this
// outgrows ~1 MB. Signed out, nothing leaves the browser unless the user exports it. Signed in, public/sync.js also keeps
// each part with the account (snapshot() / replace() below; every write still announces itself with 'ft:state').
const KEY = 'ft:v1'
const MAX_LATER = 500
const MAX_HISTORY = 500
const MAX_SIGNALS = 300
const HALF_LIFE_DAYS = 14

const empty = () => ({ v: 1, later: [], history: [], signals: { channels: {}, entities: {} }, lang: null })
const isId = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{11}$/.test(x)

function normalize(s) {
  const e = empty()
  if (!s || typeof s !== 'object') return e
  const list = (arr) => (Array.isArray(arr) ? arr.filter((x) => x && isId(x.id)).map((x) => ({ id: x.id, t: Number(x.t) || 0, sec: Number(x.sec) || 0 })) : [])
  const sig = (o) => {
    const out = {}
    if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object') out[k] = { n: Number(v.n) || 0, last: Number(v.last) || 0 }
    return out
  }
  return {
    v: 1,
    later: list(s.later).map(({ id, t }) => ({ id, t })),
    history: list(s.history),
    signals: { channels: sig(s.signals?.channels), entities: sig(s.signals?.entities) },
    lang: typeof s.lang === 'string' ? s.lang : null,
  }
}

let cache = null
function read() {
  if (cache) return cache
  try {
    const raw = localStorage.getItem(KEY)
    cache = raw ? normalize(JSON.parse(raw)) : empty()
  } catch {
    cache = empty()
  }
  return cache
}

function trimSignals(map) {
  const keys = Object.keys(map)
  if (keys.length <= MAX_SIGNALS) return
  keys.sort((a, b) => map[a].last - map[b].last).slice(0, keys.length - MAX_SIGNALS).forEach((k) => delete map[k])
}

function write() {
  const s = read()
  s.later = s.later.slice(0, MAX_LATER)
  s.history = s.history.slice(0, MAX_HISTORY)
  trimSignals(s.signals.channels)
  trimSignals(s.signals.entities)
  try {
    localStorage.setItem(KEY, JSON.stringify(s))
  } catch {
    /* storage full or blocked: keep in memory */
  }
  document.dispatchEvent(new CustomEvent('ft:state'))
}

// other tabs
addEventListener('storage', (e) => {
  if (e.key === KEY) {
    cache = null
    document.dispatchEvent(new CustomEvent('ft:state'))
  }
})

const weight = (sig, now) => sig.n * Math.pow(0.5, Math.max(0, now - sig.last) / 86_400_000 / HALF_LIFE_DAYS)

export const state = {
  later: () => read().later.slice(),
  isLater: (id) => read().later.some((x) => x.id === id),
  toggleLater(id) {
    if (!isId(id)) return false
    const s = read()
    const i = s.later.findIndex((x) => x.id === id)
    if (i >= 0) s.later.splice(i, 1)
    else s.later.unshift({ id, t: Date.now() })
    write()
    return i < 0
  },

  history: () => read().history.slice(),
  watchedIds: () => new Set(read().history.map((x) => x.id)),
  /** Called once per watch-page view: history entry + ForYou signals for channel/entities. */
  recordView(id, { channel, entities = [] } = {}) {
    if (!isId(id)) return
    const s = read()
    const now = Date.now()
    const prev = s.history.find((x) => x.id === id)
    s.history = [{ id, t: now, sec: prev?.sec || 0 }, ...s.history.filter((x) => x.id !== id)]
    const bump = (map, k) => {
      if (!k) return
      const cur = map[k] || { n: 0, last: 0 }
      map[k] = { n: cur.n + 1, last: now }
    }
    bump(s.signals.channels, channel)
    for (const e of entities.slice(0, 12)) bump(s.signals.entities, e)
    write()
  },
  addWatchTime(id, sec) {
    const s = read()
    const h = s.history.find((x) => x.id === id)
    if (!h || !(sec > 0)) return
    h.sec = Math.round((h.sec + sec) * 10) / 10
    h.t = Date.now()
    write()
  },
  /** Top-n [key, weight] by recency-weighted count. kind: 'channels' | 'entities'. */
  topSignals(kind, n = 8) {
    const now = Date.now()
    return Object.entries(read().signals[kind] || {})
      .map(([k, v]) => [k, weight(v, now)])
      .filter(([, w]) => w > 0.01)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
  },
  clear(kind) {
    const s = read()
    if (kind === 'later') s.later = []
    if (kind === 'history') {
      s.history = []
      s.signals = { channels: {}, entities: {} }
    }
    write()
  },

  getLang: () => read().lang,
  setLang(lang) {
    read().lang = lang
    write()
  },

  /** A copy of the parts sync.js keeps with an account: {later, history, signals, lang}. */
  snapshot() {
    const s = read()
    return JSON.parse(JSON.stringify({ later: s.later, history: s.history, signals: s.signals, lang: s.lang }))
  },
  /** Puts parts that came from the account in place (only the parts given), checked like anything read from storage. */
  replace(parts) {
    const s = read()
    const n = normalize({ ...s, ...parts })
    for (const k of ['later', 'history', 'signals', 'lang']) if (k in parts) s[k] = n[k]
    write()
  },

  exportJSON: () => JSON.stringify({ app: 'fashiontube', exported_at: new Date().toISOString(), ...read() }, null, 2),
  /** Merge an export into the current state (union by id; newest timestamps win; signal counts add up). */
  importJSON(text) {
    const inc = normalize(JSON.parse(text))
    const s = read()
    const merge = (a, b) => {
      const m = new Map()
      for (const x of [...a, ...b]) {
        const cur = m.get(x.id)
        m.set(x.id, cur ? { ...cur, t: Math.max(cur.t, x.t), ...(x.sec != null ? { sec: Math.max(cur.sec || 0, x.sec || 0) } : {}) } : x)
      }
      return [...m.values()].sort((p, q) => q.t - p.t)
    }
    s.later = merge(s.later, inc.later)
    s.history = merge(s.history, inc.history)
    for (const kind of ['channels', 'entities']) {
      for (const [k, v] of Object.entries(inc.signals[kind])) {
        const cur = s.signals[kind][k] || { n: 0, last: 0 }
        s.signals[kind][k] = { n: cur.n + v.n, last: Math.max(cur.last, v.last) }
      }
    }
    if (!s.lang && inc.lang) s.lang = inc.lang
    write()
  },
}
