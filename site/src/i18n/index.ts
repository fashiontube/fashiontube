import ar from './ar.json'
import de from './de.json'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import it from './it.json'
import ja from './ja.json'
import ko from './ko.json'
import pt from './pt.json'
import zh from './zh.json'
import zhHant from './zh-Hant.json'
import type { Lang, StringsLang } from './langs'

export { LANGS, WITH_STRINGS, acceptLang, dirOf, htmlLang, isChinese, isLang, matchLang, pickLang, ytHl, type Lang } from './langs'

export type Dict = Record<string, string>
export type T = (key: string, vars?: Record<string, string | number>) => string

/** UI strings per language (WITH_STRINGS); missing keys fall back to en. */
const DICTS: Record<StringsLang, Dict> = { en, 'zh-Hant': zhHant, ja, ko, es, pt, de, fr, it, ar, zh }

/** The merged dictionary of each language, made once per isolate and only read after (a plain value: nothing awaited
 *  crosses requests). Merging the ~800 keys again on every request (langMiddleware runs on each one, edge-cache hits
 *  included) cost about 0.26 ms of CPU per request. */
const merged = new Map<Lang, Dict>()

export function dictFor(lang: Lang): Dict {
  let d = merged.get(lang)
  if (!d) merged.set(lang, (d = { ...(en as Dict), ...((DICTS as Partial<Record<Lang, Dict>>)[lang] ?? {}) }))
  return d
}

export function makeT(lang: Lang): T {
  const d = dictFor(lang)
  return (key, vars) => {
    let s = d[key] ?? key
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v))
    return s
  }
}
