#!/usr/bin/env node
// A wider set for the Shorts row only (flaw A): house x season x language, 96 questions, in the questions.json format.
// Run it on the mock model (no paid calls: the Shorts row does not depend on the model):
//   node scripts/cite-eval/gen-season.mjs > /tmp/season.json
//   node scripts/cite-eval/run.mjs --questions /tmp/season.json --base http://127.0.0.1:8861 --out /tmp/season-mock
const HOUSES = [
  ['Chanel', '香奈儿', '香奈兒', 'シャネル'],
  ['Dior', '迪奥', '迪奧', 'ディオール'],
  ['Prada', 'Prada', 'Prada', 'プラダ'],
  ['Louis Vuitton', '路易威登', '路易威登', 'ルイ・ヴィトン'],
  ['Gucci', '古驰', '古馳', 'グッチ'],
  ['Saint Laurent', '圣罗兰', '聖羅蘭', 'サンローラン'],
  ['Miu Miu', 'Miu Miu', 'Miu Miu', 'ミュウミュウ'],
  ['Balenciaga', '巴黎世家', '巴黎世家', 'バレンシアガ'],
]
const SEASONS = [
  { code: 'FW24', en: 'Fall/Winter 2024', zh: '2024 秋冬', ja: '2024年秋冬' },
  { code: 'SS25', en: 'Spring/Summer 2025', zh: '2025 春夏', ja: '2025年春夏' },
  { code: 'FW23', en: 'Fall 2023', zh: '2023 秋冬', ja: '2023年秋冬' },
]
const out = []
let id = 1000
for (const h of HOUSES)
  for (const s of SEASONS) {
    const subj = [[...new Set(h.map((x) => x.toLowerCase()))]]
    out.push({ id: id++, lang: 'en', cat: 'gen+season', season: s.code, subjects: subj, q: `What did ${h[0]} show for ${s.en}?` })
    out.push({ id: id++, lang: 'zh', cat: 'gen+season', season: s.code, subjects: subj, q: `${h[1]} ${s.zh}的秀有什么亮点？` })
    out.push({ id: id++, lang: 'zh-Hant', cat: 'gen+season', season: s.code, subjects: subj, q: `${h[0]} ${s.zh}大秀重點是什麼？` })
    out.push({ id: id++, lang: 'ja', cat: 'gen+season', season: s.code, subjects: subj, q: `${h[3]}の${s.ja}コレクションについて教えて` })
  }
console.log(JSON.stringify(out, null, 1))
