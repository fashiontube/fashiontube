// The UI dictionaries (src/i18n/index.ts): one merged dictionary per language, made once and read after; a key a
// language lacks falls back to English. index.ts imports the JSON files without import attributes (bundler style), so
// it is bundled with esbuild (a wrangler dependency) first. Run: node --test src/i18n/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const out = await build({
  stdin: { contents: "export { dictFor, makeT } from './index.ts'\nexport { default as en } from './en.json'\nexport { default as ja } from './ja.json'", resolveDir: here, loader: 'ts' },
  bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent', loader: { '.json': 'json' },
})
const M = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)

test('dictFor: made once per language (not on every request), English under every language, the language over it', () => {
  const ja = M.dictFor('ja')
  assert.equal(M.dictFor('ja'), ja, 'the same object the second time')
  assert.notEqual(M.dictFor('en'), ja)
  for (const k of Object.keys(M.en)) assert.equal(ja[k], M.ja[k] ?? M.en[k], k)
  const t = M.makeT('ja')
  const key = Object.keys(M.ja).find((k) => M.ja[k] !== M.en[k])
  assert.equal(t(key), M.ja[key])
  assert.equal(t('no.such.key'), 'no.such.key')
  assert.equal(M.makeT('en')('no.such.{x}', { x: 1 }), 'no.such.1')
})
