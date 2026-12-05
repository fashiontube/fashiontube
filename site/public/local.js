// /foryou, /later, /history: render from local state; the server only hydrates cards by id.
import { state } from './state.js'
import { t, relTime } from './i18n.js'

const root = document.querySelector('[data-local]')
const kind = root?.dataset.local
const list = document.getElementById('local-list')
const empty = document.getElementById('local-empty')
const status = document.getElementById('local-status')

async function cardsHTML(url) {
  const r = await fetch(url, { headers: { Accept: 'text/html' } })
  // busy (503), over a limit (429), a server error: not an empty list (render says the cards could not be loaded)
  if (!r.ok) throw new Error(String(r.status))
  return r.text()
}

async function cardsByIds(ids) {
  const chunks = []
  for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50))
  const parts = await Promise.all(chunks.map((c) => cardsHTML(`/api/videos?format=html&ids=${c.join(',')}`)))
  return parts.join('')
}

// The note under the title ("Saved in this browser. Sign in to keep it on every device …") is the same for everyone in
// the page's HTML; someone signed in reads that the list is kept with their account. Signed in = the browser's own note
// from account.js (localStorage ft:acct:v1, written at sign-in, cleared at sign-out; not a credential).
const note = kind === 'later' || kind === 'history' ? root.querySelector('.page-head__meta') : null
function paintNote() {
  if (!note) return
  let signedIn = false
  try {
    const h = JSON.parse(localStorage.getItem('ft:acct:v1') || 'null')
    signedIn = !!(h && typeof h.uid === 'string')
  } catch {
    /* no storage: the note for everyone stays */
  }
  note.textContent = t(signedIn ? 'local.stored_note_in' : 'local.stored_note')
}
paintNote()
addEventListener('storage', (e) => e.key === 'ft:acct:v1' && paintNote()) // signed in or out in another tab

// nothing to act on: Clear (this list) and Export (everything this browser keeps) wait until there is something
const exportBtn = document.querySelector('[data-export]')
const clearBtn = document.querySelector('[data-clear]')
function tools(listEmpty) {
  if (clearBtn) clearBtn.disabled = listEmpty
  if (exportBtn) exportBtn.disabled = !state.later().length && !state.history().length
}

function done(hasItems) {
  empty.hidden = hasItems
  tools(!hasItems)
  list.removeAttribute('aria-busy')
  document.dispatchEvent(new CustomEvent('ft:content'))
}

/** The list; when its cards could not be fetched (the site busy, a limit, offline) a line saying so, never "Nothing saved
 *  yet" over a list this browser still has, and never a list left busy (audit 2026-12-04). */
let loadFailed = false
async function render() {
  try {
    await paint()
    if (loadFailed) status.textContent = ''
    loadFailed = false
  } catch {
    loadFailed = true
    list.innerHTML = ''
    empty.hidden = true
    tools(!(kind === 'later' ? state.later().length : kind === 'history' ? state.history().length : 0))
    list.removeAttribute('aria-busy')
    status.textContent = t('local.load_failed')
  }
}

async function paint() {
  list.setAttribute('aria-busy', 'true')
  if (kind === 'later') {
    const ids = state.later().map((x) => x.id)
    list.innerHTML = ids.length ? await cardsByIds(ids) : ''
    return done(list.children.length > 0)
  }
  if (kind === 'history') {
    const hist = state.history().slice(0, 200)
    list.innerHTML = hist.length ? await cardsByIds(hist.map((x) => x.id)) : ''
    const when = new Map(hist.map((x) => [x.id, x.t]))
    for (const card of list.querySelectorAll('[data-video-id]')) {
      const note = document.createElement('p')
      note.className = 'card__note'
      note.textContent = t('local.watched', { when: relTime(when.get(card.dataset.videoId)) })
      card.querySelector('.card__meta')?.append(note)
    }
    return done(list.children.length > 0)
  }
  // foryou
  const enc = (pairs) => pairs.map(([k, w]) => `${encodeURIComponent(k)}:${w.toFixed(2)}`).join(',')
  const ch = state.topSignals('channels', 8)
  const en = state.topSignals('entities', 8)
  const personal = ch.length + en.length > 0
  const html = await cardsHTML(`/api/foryou?format=html&channels=${enc(ch)}&entities=${enc(en)}`)
  list.innerHTML = html
  const watched = state.watchedIds()
  let kept = 0
  for (const card of [...list.querySelectorAll('[data-video-id]')]) {
    if ((personal && watched.has(card.dataset.videoId)) || kept >= 24) card.remove()
    else kept++
  }
  empty.hidden = personal
  tools(true)
  list.removeAttribute('aria-busy')
  document.dispatchEvent(new CustomEvent('ft:content'))
}

// ---------------------------------------------------------------- export / import / clear
const say = (msg) => {
  status.textContent = msg
  setTimeout(() => (status.textContent = ''), 4000)
}
exportBtn?.addEventListener('click', () => {
  const blob = new Blob([state.exportJSON()], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `fashiontube-${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
})
// "Import" is a button that opens the hidden file input (src/views/pages.tsx LocalPage)
const importInput = document.querySelector('[data-import]')
document.querySelector('[data-import-btn]')?.addEventListener('click', () => importInput?.click())
importInput?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0]
  if (!file) return
  try {
    state.importJSON(await file.text())
    say(t('local.imported'))
    render()
  } catch {
    say(t('local.import_failed'))
  }
  e.target.value = ''
})
clearBtn?.addEventListener('click', (e) => {
  if (!confirm(t('local.confirm_clear'))) return
  state.clear(e.currentTarget.dataset.clear)
  render()
})

render()
