// Checks for lib/format.ts helpers used in page heads. Run: node --test src/lib/*.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { avatarSrc, codeName, previewText, thumb } from './format.ts'

test('previewText: one line for a meta description or link preview', () => {
  // short enough: whitespace collapsed, nothing cut
  assert.equal(previewText('Backstage at the   Spring 2027 show.\n\nFilmed in Paris.'), 'Backstage at the Spring 2027 show. Filmed in Paris.')
  // long: cut at a word, trailing punctuation dropped, an ellipsis
  const long = 'The designer walks through the atelier and explains, piece by piece, how the collection was cut, fitted and finished over nine months of work, from the first toile to the last look on the runway in Paris.'
  const out = previewText(long)
  assert.ok(out.length <= 181, String(out.length))
  assert.ok(out.endsWith('…'))
  assert.ok(long.startsWith(out.slice(0, -1)))
  assert.ok(!/[\s,;:.]…$/.test(out))
  // links carry nothing in a preview; a text of only links (or nearly nothing) gives undefined
  assert.equal(previewText('Shop the look: https://example.com/a?b=1 and follow https://example.com/c'), 'Shop the look: and follow')
  assert.equal(previewText('https://example.com/a https://example.com/b'), undefined)
  assert.equal(previewText(''), undefined)
  assert.equal(previewText(null), undefined)
  assert.equal(previewText('#shorts'), undefined)
  // CJK has no spaces: cut at max
  const zh = '這支影片完整記錄了設計師從第一塊白坯布到最後一套造型的九個月過程'.repeat(8)
  assert.equal(previewText(zh, 60).length, 61)
})

test('thumb: the thumbnail every video has', () => {
  assert.equal(thumb('H34S_TlqUDs'), 'https://i.ytimg.com/vi/H34S_TlqUDs/hqdefault.jpg')
})

test('avatarSrc: a channel picture at 3x the size it is drawn, not the stored 800 px copy', () => {
  const a = 'https://yt3.ggpht.com/ytc/AIdro_lY4BTvsj9r4q0sH1WSXu0kRDgiWphQkpLGGAfrHlYLCz5t=s800-c-k-c0x00ffffff-no-rj'
  assert.equal(avatarSrc(a, 36), 'https://yt3.ggpht.com/ytc/AIdro_lY4BTvsj9r4q0sH1WSXu0kRDgiWphQkpLGGAfrHlYLCz5t=s108-c-k-c0x00ffffff-no-rj')
  assert.equal(avatarSrc('https://yt3.googleusercontent.com/abc=s800', 96), 'https://yt3.googleusercontent.com/abc=s288')
  assert.equal(avatarSrc('https://yt3.ggpht.com/abc=s88-c-k', 400), 'https://yt3.ggpht.com/abc=s800-c-k') // never above the original
  // other hosts and shapes stay as they are
  assert.equal(avatarSrc('https://example.com/a=s800-c', 36), 'https://example.com/a=s800-c')
  assert.equal(avatarSrc('https://yt3.ggpht.com/abc', 36), 'https://yt3.ggpht.com/abc')
})

test('codeName: a language or region code as a name in the reader language, nothing for multi or unknown', () => {
  assert.equal(codeName('it', 'en'), 'Italian')
  assert.equal(codeName('en', 'ja'), '英語')
  assert.equal(codeName('pt-BR', 'en'), 'Brazilian Portuguese')
  assert.equal(codeName('US', 'fr', 'region'), 'États-Unis')
  for (const x of ['multi', 'MULTI', 'und', '', null, undefined, 'zz', 'not a code']) assert.equal(codeName(x, 'en'), undefined, String(x))
})
