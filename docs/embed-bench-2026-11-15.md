# Embedding models for FashionTube search

Generated 11/15, 18:55 ET by `site/scripts/embed-bench.mjs`. Sample: 3,000 listed long videos from the local D1 copy, 36 queries + 6 off-topic. Judgments: 880 pairs by `@cf/deepseek-ai/deepseek-v4.1-flash-1017`. Model spend recorded in this folder: $0.08 (all runs).

## Summary

| config | rel@8 (0–2) | P@8 | top-1 relevant | nDCG@8 | Δ rel@8 vs qwen3-0.6b@256 [95% CI] | query p50 ms (last run) | floor (full-index est.) | Vectorize $/mo (1.07M) | re-embed $ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **qwen3-0.6b@1024** | 0.90 | 66% | 86% | 0.67 | +0.09 [0.05, 0.14] | 1185 | 0.40 | $12.59 | $1.64 |
| **qwen3-0.6b@512** | 0.88 | 63% | 89% | 0.65 | +0.06 [0.02, 0.10] | 1185 | 0.47 | $6.04 | $1.64 |
| **qwen3-0.6b@256** | 0.81 | 58% | 86% | 0.62 | — | 1185 | 0.55 | $2.77 | $1.64 |
| **bge-m3@1024** | 0.93 | 67% | 75% | 0.64 | +0.12 [0.02, 0.21] | 370 | 0.47 | $12.59 | $2.54 |
| **gemma-300m@768** | 1.05 | 73% | 92% | 0.75 | +0.23 [0.14, 0.33] | 481 | 0.26 | $9.32 | $3.62 |
| **gemma-300m@256** | 0.98 | 70% | 86% | 0.69 | +0.17 [0.08, 0.25] | 481 | 0.42 | $2.77 | $3.62 |
| **gemma-2@768** | 1.04 | 75% | 92% | 0.74 | +0.23 [0.15, 0.31] | 691 | 0.71 | $9.32 | $0.23 |
| **gemma-2@512** | 1.05 | 75% | 94% | 0.74 | +0.23 [0.15, 0.32] | 691 | 0.72 | $6.04 | $0.23 |
| **gemma-2@256** | 0.98 | 71% | 92% | 0.70 | +0.17 [0.08, 0.26] | 691 | 0.73 | $2.77 | $0.23 |

rel@8 = mean judge score of the top 8 (0 unrelated, 1 related, 2 exactly what was asked); P@8 = share of the top 8 judged related or better; top-1 relevant = share of queries whose first hit is related or better; nDCG@8 against the best 8 judged videos for the query. The CI is a paired bootstrap over the 36 queries: an interval that contains 0 means the sample cannot tell the two apart.

## Recommendation (written 11-15 19:00 ET from the numbers in this report)

**Switch to `@cf/google/embeddinggemma-2` at 256 dimensions.** Storage cost stays where it is today, results get better, query embeddings are faster, and the model is 7x cheaper per token. Don't wait to see whether qwen3's latency recovers: the quality gain is enough reason on its own.

- **Quality** (same 3,000 videos, 36 queries, same judge). Mean relevance of the top 8 is 0.98 vs 0.81 for today's qwen3 @256 (+0.17, 95% CI +0.08 to +0.26). The first hit is relevant for 92% of queries vs 86%. gemma-2 won 23 queries, lost 6 and tied 7. Its losses were small (–0.13 to –0.50: French seam, Pillow Talk, cheap clothes and the planet, 日本的古著文化, コム デ ギャルソン, きれいめ). The biggest gains are where qwen3 @256 is weakest: Traditional Chinese 0.81 vs 0.63, cross-language queries 0.75 vs 0.58, conceptual queries 0.97 vs 0.79. English: 1.04 vs 0.88.
- **Latency** (REST API from this machine, two runs 38 min apart). A single query takes 0.55–0.69 s (p50) vs 1.19–1.61 s for qwen3. Without this machine's network, 0 of 40 gemma-2 calls would miss the 2 s search timeout, vs 10 of 40 qwen3 calls. A batch of 32 takes 1.4–1.5 s vs 4.3–4.5 s for qwen3.
- **One-time cost to re-embed 1,075,000 videos.** Model calls come to about $0.23 (124 tokens per video at $0.0017 per M), plus about $1 of D1 row writes. At today's production rate that is 10–14 h; gemma-2 batches are about 3x faster than qwen3's, so likely less. Raise AI_EMBED_DAILY_MAX for that run, or the 60,000-a-day cap stretches it to 18 days.
- **Monthly.** No change: Vectorize at 256 dims costs $2.20 for 862k vectors, or $2.77 with the 213k Shorts.
- **Bigger options for comparison.** gemma-2 @512 scores a little higher (1.05, first hit 94%) for about $3 more a month ($6.04 with Shorts), but on 36 queries the step from 256 to 512 is within the noise. qwen3 @1024 (+0.09) and bge-m3 (+0.12, 1024 dims only) cost $10–13 a month and still score below gemma-2 @256.
- **Not embeddinggemma-300m.** The live catalog lists it as deprecated on 2026-11-20 (in 5 days), and it billed the most per video of the four models.

What the switch involves (for whoever implements it; nothing was changed here):
- `embed-model.ts`:
  - Model `@cf/google/embeddinggemma-2`, input `{input: [...], dimensions: 256}`. The server-side 256 cut is identical to cutting the 768-dim vector locally (cosine 1.0000).
  - Prefixes replace the qwen3 instruction: `task: search result | query: ` for queries, `title: none | text: ` for videos.
  - Output is OpenAI-style `data[i].embedding`, so `parseEmbeddings` has to read `.embedding`. `usage.prompt_tokens` is reported.
  - No documented batch limit; 32 and 200 both worked.
- New Vectorize index (256 dims, cosine, same metadata indexes) built next to the old one. Reset `embedded_at`, then point search at the new index. Hybrid search covers the gap with keywords while the new index fills.
- **Relevance floor ≈ 0.73** instead of 0.55. gemma-2 scores sit higher and closer together, and three estimates agree:
  - off-topic peak in the sample: 0.71
  - best single cut: 0.73
  - full-index estimate: 0.73

  The floor separates relevant from unrelated hits about as well as today's (Youden J 0.51 vs 0.49), but at 0.73 it keeps about 73% of relevant hits vs 84% for qwen3 at 0.55. Check it with `/admin/search-debug` after the switch.
- The query-vector edge cache already includes the model and dims in its key, so it won't serve stale vectors.
- Shorts vectors (being added separately) should go straight to the new model. Otherwise they will have to be embedded twice.

If re-embedding has to wait until after the 11-19 launch: run `node scripts/embed-bench.mjs latency --out <dir>` again on 11-16 and 11-17.
- If qwen3 still has calls over 2 s net (10 of 40 today), first-time searches keep falling back to keywords: switch then.
- If qwen3 is back near 0.9 s (the 11-14 level), keeping it until after launch is fine. The quality gap remains either way.

Limits of this test:
- **Sample.** 3,000 videos, plus keyword pools so that every query has candidates.
- **Judge.** One model, DeepSeek V4.1 Flash, judged all 880 pairs. On a 60-pair sample, a second judge (Mistral Small 3.1) gave the same relevant/unrelated call 78% of the time; DeepSeek re-judging itself in a different grouping matched 88%. Single scores are noisy. The gemma-2 lead held in every language and query-type split, so it is unlikely to come from the judge, but the full set was not re-judged.

## 1. Catalog (live)

Fetched 11/15, 18:04 ET from `/ai/models/search` and `/ai/models/schema` on the account; Matryoshka and language notes from the model pages.

| model | task | $ / M input tokens | context | dims | Matryoshka | input / max batch | languages | status | benched |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `@cf/baai/bge-base-en-v1.5` | Text Embeddings | 0.0666 | 153600 | 768 | ? | text, pooling; max 100 | English only | GA | no |
| `@cf/baai/bge-large-en-v1.5` | Text Embeddings | 0.204 | 512 | 1024 | ? | text, pooling; max 100 | English only | GA | no |
| `@cf/baai/bge-m3` | Text Embeddings | 0.0118 | 60000 | 1024 | no (fixed 1024-dim dense vector; not trained for truncation) | query, contexts, truncate_inputs, text; max 100 | 100+ (BGE-M3 paper) | GA | yes |
| `@cf/baai/bge-small-en-v1.5` | Text Embeddings | 0.0202 | 512 | 384 | ? | text, pooling; max 100 | English only | GA | no |
| `@cf/google/embeddinggemma-2` | Multimodal Embeddings | 0.0017 | ? | 768 (param: 128/256/512/768) | yes, trained; dimensions param 128/256/512/768 (checked 11-15: server 256 = our cut of 768, cosine 1.0000) | input, dimensions, encoding_format, messages | 100+ (Google); multimodal (text, image, video, audio) | GA | yes |
| `@cf/google/embeddinggemma-300m` | Text Embeddings | ? | ? | 768 | yes, trained (768/512/256/128, model card); no dimensions parameter, we cut | text; max 100 | 100+ (model page) | deprecates 2026-11-20, beta | yes |
| `@cf/pfnet/plamo-embedding-1b` | Text Embeddings | 0.0186 | ? | ? | ? | text | Japanese | GA | no |
| `@cf/qwen/qwen3-embedding-0.6b` | Text Embeddings | 0.0118 | 8192 | 1024 | yes, trained (Qwen3-Embedding: custom output size 32–1024); no dimensions parameter, we cut | queries, instruction, documents, text; max 32 | 100+ (Qwen3 model card) | GA | yes |

Not benched: the `bge-*-en-v1.5` models are English-only and 512-token; `plamo-embedding-1b` is Japanese-only. A new model is added with `--models <key or @cf id>` (unknown ids get an adapter from their schema).

## 2. Latency (REST API from this machine)

Each run: 20 rounds; in each round one call per target in random order, about 1.5 s apart (so each model is called every ~8–15 s); then 5 batch calls of 32 sample documents per model. Every query text is unique (a 3-digit suffix), so no cache can answer. `edge` = unauthenticated GET on api.cloudflare.com (network + this machine's proxy); `api` = a trivial authenticated API call (`/ai/models/search?per_page=1`, network + proxy + API gateway + a catalog lookup; it came out slower than some model calls, so it is shown but not subtracted). **net = model time − edge p50** is the closest this machine gets to what a Worker sees (a Worker skips this machine's network and the public API gateway). Connection warmed up before measuring. `net > 2 s` counts single-query calls (or errors) that would miss the 2 s vector timeout of the /search page (SEARCH_VECTOR_TIMEOUT_MS) even without this machine's network, i.e. first-time searches that fall back to keywords only.

**Run 11/15, 18:05 ET** — edge p50 307 ms (p90 325, max 329); api p50 437 ms (p90 530, max 627)

| model | query n | err | p50 | p90 | max | net p50 | net > 2 s | batch-32 n | err | p50 | p90 | max |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gemma-300m | 20 | 0 | 466 | 667 | 907 | 159 | 0/20 | 5 | 0 | 1605 | 2027 | 2027 |
| gemma-2 | 20 | 0 | 552 | 852 | 879 | 245 | 0/20 | 5 | 0 | 1352 | 1480 | 1480 |
| bge-m3 | 20 | 0 | 354 | 431 | 501 | 47 | 0/20 | 5 | 0 | 994 | 2788 | 2788 |
| qwen3-0.6b | 20 | 0 | 1607 | 5154 | 6783 | 1300 | 7/20 | 5 | 1 | 4458 | 5939 | 5939 |

Errors: qwen3-0.6b: 400 AiError: AiError: input too big (04eee175-c001-498b-a2ed-b0c15b37b7df)

**Run 11/15, 18:43 ET** — edge p50 327 ms (p90 339, max 344); api p50 408 ms (p90 450, max 547)

| model | query n | err | p50 | p90 | max | net p50 | net > 2 s | batch-32 n | err | p50 | p90 | max |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bge-m3 | 20 | 0 | 370 | 484 | 495 | 42 | 0/20 | 5 | 0 | 891 | 2137 | 2137 |
| gemma-300m | 20 | 0 | 481 | 582 | 1152 | 153 | 0/20 | 5 | 0 | 1683 | 2133 | 2133 |
| gemma-2 | 20 | 0 | 691 | 912 | 1821 | 364 | 0/20 | 5 | 0 | 1463 | 1699 | 1699 |
| qwen3-0.6b | 20 | 0 | 1185 | 2473 | 3273 | 858 | 3/20 | 5 | 0 | 4265 | 8293 | 8293 |

## 3. Retrieval quality

By language of the query:

| config | English (n=18) rel@8 / top-1 | Trad. Chinese (n=8) rel@8 / top-1 | Japanese (n=5) rel@8 / top-1 | French (n=3) rel@8 / top-1 | Korean (n=2) rel@8 / top-1 | all non-English (n=18) rel@8 / top-1 |
| --- | --- | --- | --- | --- | --- | --- |
| qwen3-0.6b@1024 | 0.95 / 89% | 0.66 / 63% | 1.02 / 100% | 1.04 / 100% | 0.94 / 100% | 0.85 / 83% |
| qwen3-0.6b@512 | 0.94 / 89% | 0.61 / 75% | 1.00 / 100% | 0.92 / 100% | 0.94 / 100% | 0.81 / 89% |
| qwen3-0.6b@256 | 0.88 / 94% | 0.63 / 75% | 0.88 / 60% | 0.83 / 100% | 0.81 / 100% | 0.75 / 78% |
| bge-m3@1024 | 1.01 / 83% | 0.56 / 38% | 0.93 / 100% | 1.13 / 67% | 1.44 / 100% | 0.85 / 67% |
| gemma-300m@768 | 1.10 / 100% | 0.67 / 75% | 1.32 / 80% | 1.00 / 100% | 1.44 / 100% | 0.99 / 83% |
| gemma-300m@256 | 1.03 / 89% | 0.81 / 75% | 0.93 / 80% | 1.00 / 100% | 1.25 / 100% | 0.92 / 83% |
| gemma-2@768 | 1.06 / 94% | 0.86 / 75% | 1.15 / 100% | 1.04 / 100% | 1.25 / 100% | 1.01 / 89% |
| gemma-2@512 | 1.07 / 94% | 0.88 / 88% | 1.20 / 100% | 1.00 / 100% | 1.19 / 100% | 1.02 / 94% |
| gemma-2@256 | 1.04 / 94% | 0.81 / 88% | 0.97 / 80% | 0.96 / 100% | 1.19 / 100% | 0.92 / 89% |

Named (designer, house + season, technique, garment) vs conceptual, and cross-language (query language differs from most of the videos that answer it):

| config | named (n=18) rel@8 / top-1 | conceptual (n=18) rel@8 / top-1 | cross-language (n=8) rel@8 / top-1 |
| --- | --- | --- | --- |
| qwen3-0.6b@1024 | 0.92 / 83% | 0.88 / 89% | 0.67 / 63% |
| qwen3-0.6b@512 | 0.88 / 89% | 0.88 / 89% | 0.59 / 75% |
| qwen3-0.6b@256 | 0.83 / 83% | 0.79 / 89% | 0.58 / 88% |
| bge-m3@1024 | 0.92 / 78% | 0.94 / 72% | 0.69 / 50% |
| gemma-300m@768 | 1.01 / 89% | 1.08 / 94% | 0.73 / 88% |
| gemma-300m@256 | 0.92 / 83% | 1.03 / 89% | 0.81 / 88% |
| gemma-2@768 | 1.08 / 89% | 0.99 / 94% | 0.84 / 75% |
| gemma-2@512 | 1.08 / 94% | 1.01 / 94% | 0.83 / 88% |
| gemma-2@256 | 0.99 / 94% | 0.97 / 89% | 0.75 / 88% |

Per-language cells are small (French 3, Korean 2 queries): read them as anecdotes. Judge checks on a fixed random subset: 60 pairs first rated by `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, rated again by `@cf/mistralai/mistral-small-3.1-24b-instruct`: same score 68%, same relevant/unrelated call 78% (mean score 0.67 vs 0.72); 60 pairs first rated by `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, rated again by `@cf/deepseek-ai/deepseek-v4.1-flash-1017` in a different grouping: same score 77%, same relevant/unrelated call 88% (mean score 0.67 vs 0.73).

### Where the models disagree most

**"コム デ ギャルソン"** (ja, named; spread of rel@8 1.25). Cells: [judge score] title · channel

| config | rel@8 | #1 | #2 | #3 |
| --- | --- | --- | --- | --- |
| qwen3-0.6b@1024 | 1.25 | [2] 【高級服の裏側大公開！】ついに、リメイクのためにバラバラにしちゃいました( ；∀；)｜YouTubeで学ぶ洋裁教室 · ただ服をつくる \| おうちで楽しむ洋裁教室 | [2] Comme Des Garcons x Nike Vapormax Unboxing / Review · The Sole Supplier | [1] 【6選】オシャレリュックのマストバイはこれだ！ギャルソン、シュプリーム、ポーターなど全部買って紹介！ · まとめ \| CTHY |
| qwen3-0.6b@512 | 0.75 | [2] 【高級服の裏側大公開！】ついに、リメイクのためにバラバラにしちゃいました( ；∀；)｜YouTubeで学ぶ洋裁教室 · ただ服をつくる \| おうちで楽しむ洋裁教室 | [0] LOOKBOOK SS20 El Ganso 📽 TWENTY.TWENTY , The movie. · El Ganso | [0] Giles Fashion Show London Spring Summer 2015 · Trendstop |
| qwen3-0.6b@256 | 0.88 | [0] ミハラとダブレット デザイナー2人と振り返るデジタルコレクション【着点（きてん）】【生配信】 · WWDJAPAN | [0] Perfumer Reviews 'Chanel Allure Homme Edition Blanche' · Aaron Terence Hughes | [2] Comme Des Garcons x Nike Vapormax Unboxing / Review · The Sole Supplier |
| bge-m3@1024 | 1.00 | [2] 【高級服の裏側大公開！】ついに、リメイクのためにバラバラにしちゃいました( ；∀；)｜YouTubeで学ぶ洋裁教室 · ただ服をつくる \| おうちで楽しむ洋裁教室 | [2] #ELLETeam: Cum porți sacoul Comme des Garçons în două feluri diferite · ELLE Romania | [2] Comme Des Garcons x Nike Vapormax Unboxing / Review · The Sole Supplier |
| gemma-300m@768 | 1.50 | [1] 가디건이 이렇게 이쁘다고..? 가디건 추천! [패션유튜버 피로] · 피로(PIRO) | [2] Comme Des Garcons x Nike Vapormax Unboxing / Review · The Sole Supplier | [2] 【高級服の裏側大公開！】ついに、リメイクのためにバラバラにしちゃいました( ；∀；)｜YouTubeで学ぶ洋裁教室 · ただ服をつくる \| おうちで楽しむ洋裁教室 |
| gemma-300m@256 | 0.38 | [0] [Beauty Editors' Pick] 코스모 뷰티 에디터들이 소개하는 핫한 뷰티 스폿들 · COSMOPOLITAN Korea | [0] Cosmo's 15 Hottest Hunks Ever! · COSMOPOLITAN PHILIPPINES | [2] 【渋谷 古着】服好きの“聖地”！中川大輔が「Kame」で購入したものは？ · MEN'S NON-NO メンズノンノ【公式】 |
| gemma-2@768 | 1.63 | [1] 【激レア】スニーカーハンターが選ぶ“ツチノコ級”のレアモノ3選 · OCEANS | [2] 【古着 代々木上原】まるで衣裳部屋。ヘルムート ラング、アニエスベー…スタイリストのオーナーが営む古着店「ソルト」 · MEN'S NON-NO メンズノンノ【公式】 | [2] 【渋谷 古着】服好きの“聖地”！中川大輔が「Kame」で購入したものは？ · MEN'S NON-NO メンズノンノ【公式】 |
| gemma-2@512 | 1.50 | [2] 【古着 代々木上原】まるで衣裳部屋。ヘルムート ラング、アニエスベー…スタイリストのオーナーが営む古着店「ソルト」 · MEN'S NON-NO メンズノンノ【公式】 | [1] 【激レア】スニーカーハンターが選ぶ“ツチノコ級”のレアモノ3選 · OCEANS | [1] 튀어나온 실밥이 높은 가격의 이유가 되는 브랜드, 마르지엘라 이야기 · 다나옷 |
| gemma-2@256 | 0.75 | [1] 【激レア】スニーカーハンターが選ぶ“ツチノコ級”のレアモノ3選 · OCEANS | [0] GARDE COLLECTIVE 2006 S/S Collection \| JAPAN FASHION WEEK TOKYO 2006 … · Rakuten Fashion Week TO… | [2] 【古着 代々木上原】まるで衣裳部屋。ヘルムート ラング、アニエスベー…スタイリストのオーナーが営む古着店「ソルト」 · MEN'S NON-NO メンズノンノ【公式】 |

**"山本耀司 訪談"** (zh, named, cross-language; spread of rel@8 1.00). Cells: [judge score] title · channel

| config | rel@8 | #1 | #2 | #3 |
| --- | --- | --- | --- | --- |
| qwen3-0.6b@1024 | 0.38 | [0] 東京のおしゃれな人たちの私服調査｜D.LEAGUEダンサー・美容師・アパレル店員【Street Style Tokyo】【ストリートスナッ… · JAPAN STREET STYLE【ジャパン… | [0] アート・ファッション・演技。SEKAI NO OWARI・Fukaseがあえて"苦手"に挑戦する理由。\| Inside VOGUE JAP… · VOGUE JAPAN | [0] 【東京の服の値段】月10万円以上使う人たちの購入額がすごい【ストリートスナップ / ファッションスナップ】 · JAPAN STREET STYLE【ジャパン… |
| qwen3-0.6b@512 | 0.25 | [0] アート・ファッション・演技。SEKAI NO OWARI・Fukaseがあえて"苦手"に挑戦する理由。\| Inside VOGUE JAP… · VOGUE JAPAN | [0] 東京のおしゃれな人たちの私服調査｜D.LEAGUEダンサー・美容師・アパレル店員【Street Style Tokyo】【ストリートスナッ… · JAPAN STREET STYLE【ジャパン… | [0] ゆうたろうが語る“好きなビューティ＆ファッション” ゆうたろう×向千鶴「WWDジャパン」編集長の対談 · WWDJAPAN |
| qwen3-0.6b@256 | 0.38 | [2] SNAPSHOTS - YOHJI YAMAMOTO · Woolmark | [0] アート・ファッション・演技。SEKAI NO OWARI・Fukaseがあえて"苦手"に挑戦する理由。\| Inside VOGUE JAP… · VOGUE JAPAN | [0] 【東京の服の値段】月10万円以上使う人たちの購入額がすごい【ストリートスナップ / ファッションスナップ】 · JAPAN STREET STYLE【ジャパン… |
| bge-m3@1024 | 0.00 | [0] 【interview】Eisuke Yamashita of Men's Precious creative director vol.3 · RING JACKET | [0] Pre-Fall 2019 Men's Show - Interview with Kim Jones · Christian Dior | [0] How Bobby Solez Blew Up on TikTok and YouTube · The Shoes Off Podcast |
| gemma-300m@768 | 1.00 | [2] SNAPSHOTS - YOHJI YAMAMOTO · Woolmark | [1] Behind-the-Scenes with SHISHIDO KAVKA for #Ys1972 - Portrait \| Y's · Y's Official | [1] Y’s OMOTESANDO SHOWCASE: Yohji Yamamoto HOMME A/W2020-21 Collection · Y's Official |
| gemma-300m@256 | 0.75 | [2] SNAPSHOTS - YOHJI YAMAMOTO · Woolmark | [1] Behind-the-Scenes with SHISHIDO KAVKA for #Ys1972 - Portrait \| Y's · Y's Official | [0] 【interview】Eisuke Yamashita of Men's Precious creative director vol.3 · RING JACKET |
| gemma-2@768 | 0.75 | [0] 【interview】Eisuke Yamashita of Men's Precious creative director vol.3 · RING JACKET | [1] HOW TO PRONOUNCE YAMAMOTO YOHJI CORRECTLY · Super Dacob | [2] SNAPSHOTS - YOHJI YAMAMOTO · Woolmark |
| gemma-2@512 | 0.75 | [0] 【interview】Eisuke Yamashita of Men's Precious creative director vol.3 · RING JACKET | [1] HOW TO PRONOUNCE YAMAMOTO YOHJI CORRECTLY · Super Dacob | [2] SNAPSHOTS - YOHJI YAMAMOTO · Woolmark |
| gemma-2@256 | 0.75 | [0] 【interview】Eisuke Yamashita of Men's Precious creative director vol.3 · RING JACKET | [1] HOW TO PRONOUNCE YAMAMOTO YOHJI CORRECTLY · Super Dacob | [1] Y's TIPS FOR Y's A/W 2026-2027 · Y's Official |

**"旗袍"** (zh, named; spread of rel@8 0.88). Cells: [judge score] title · channel

| config | rel@8 | #1 | #2 | #3 |
| --- | --- | --- | --- | --- |
| qwen3-0.6b@1024 | 0.38 | [1] BLUE CHIFFON WITH BLUE SATIN LOOSE FITTED OFF CENTERED MANDARIN COLLA… · Melinda Looi | [0] 陳匡怡 秋冬格紋穿搭必勝術 Talking Fashion · VOGUE Taiwan | [0] Pitti Filati 86 \| 22-24 January 2020 · pittimmagine |
| qwen3-0.6b@512 | 0.63 | [1] BLUE CHIFFON WITH BLUE SATIN LOOSE FITTED OFF CENTERED MANDARIN COLLA… · Melinda Looi | [2] 📢 品牌秀 RUNWAY ▶ JENN LEE · Taipei Fashion Week 臺北時… | [0] 陳匡怡 秋冬格紋穿搭必勝術 Talking Fashion · VOGUE Taiwan |
| qwen3-0.6b@256 | 0.50 | [0] 景甜登《时装L'OFFICIEL》十二月刊封面 国语 · L'Officiel China | [0] 新年挑新衣！許光漢幫《想見你》李子維、王詮勝挑新行頭～ · Marie Claire Taiwan美麗佳人 | [1] BLUE CHIFFON WITH BLUE SATIN LOOSE FITTED OFF CENTERED MANDARIN COLLA… · Melinda Looi |
| bge-m3@1024 | 0.00 | [0] Flower In VOGUE 當花色蔓延成詩，終將盛放出溫潤花音 · VOGUE Taiwan | [0] VLOG \| Outfits I've Worn & Books I've Read · Brittany Bathgate | [0] Dior 2002: How John Galliano Reinvented Hollywood Glamour · One Fashion Question |
| gemma-300m@768 | 0.25 | [0] Live - 1920s Princess Petticoat and Dressing Coat - Vintage Pattern … · The Nora Show | [1] DIY Hooded Embroidered Cape + Personal Video Previews · Yumi King | [0] 服裝單元 摩登民族風 · VOGUE Taiwan |
| gemma-300m@256 | 0.50 | [0] Live - 1920s Princess Petticoat and Dressing Coat - Vintage Pattern … · The Nora Show | [1] BLUE CHIFFON WITH BLUE SATIN LOOSE FITTED OFF CENTERED MANDARIN COLLA… · Melinda Looi | [1] [ 아리랑 TV 패션쇼] 창덕궁 후원 Hello Mr.K 행사 · 박술녀한복 [Hanbok] |
| gemma-2@768 | 0.75 | [2] 📢 品牌秀 RUNWAY ▶ JENN LEE · Taipei Fashion Week 臺北時… | [2] Fashion Battle, Trendy Style in Hongkong · COSMOPOLITAN Korea | [1] I tried to respect my culture ("ancestors, hear my plea") \| WITHWENDY · withwendy |
| gemma-2@512 | 0.88 | [2] 📢 品牌秀 RUNWAY ▶ JENN LEE · Taipei Fashion Week 臺北時… | [2] Fashion Battle, Trendy Style in Hongkong · COSMOPOLITAN Korea | [1] I Was Invited To be A Lolita Model! Chinese Style Qi Lolita Fashion! · Yumi King |
| gemma-2@256 | 0.88 | [2] 📢 品牌秀 RUNWAY ▶ JENN LEE · Taipei Fashion Week 臺北時… | [2] Fashion Battle, Trendy Style in Hongkong · COSMOPOLITAN Korea | [1] I tried to respect my culture ("ancestors, hear my plea") \| WITHWENDY · withwendy |

**"제니 샤넬"** (ko, named, cross-language; spread of rel@8 0.88). Cells: [judge score] title · channel

| config | rel@8 | #1 | #2 | #3 |
| --- | --- | --- | --- | --- |
| qwen3-0.6b@1024 | 0.50 | [2] BLACKPINK Jennie 제니 首次登上Met Gala！著90年代經典Chanel洋裝現身紅毯｜Getting Ready Wi… · VOGUE Taiwan | [1] JACQUEMUS: HIS NEW FASHION SHOW! WITH BLACKPINK JENNIE! 김제니! Par Loïc… · Loic Prigent | [1] シャネル2018/19年秋冬 シューズコレクション · 装苑ONLINE |
| qwen3-0.6b@512 | 0.50 | [2] BLACKPINK Jennie 제니 首次登上Met Gala！著90年代經典Chanel洋裝現身紅毯｜Getting Ready Wi… · VOGUE Taiwan | [1] JACQUEMUS: HIS NEW FASHION SHOW! WITH BLACKPINK JENNIE! 김제니! Par Loïc… · Loic Prigent | [1] シャネル2018/19年秋冬 シューズコレクション · 装苑ONLINE |
| qwen3-0.6b@256 | 0.25 | [2] BLACKPINK Jennie 제니 首次登上Met Gala！著90年代經典Chanel洋裝現身紅毯｜Getting Ready Wi… · VOGUE Taiwan | [0] Sephora Gente: Black Eyeliner and Lipstick Look \| Sephora · Sephora | [0] 【ELLE TV JAPAN】ケンゾー 秋冬 2011-12 · ELLE Japan（エル・ジャパン） |
| bge-m3@1024 | 1.13 | [2] BLACKPINK Jennie 제니 首次登上Met Gala！著90年代經典Chanel洋裝現身紅毯｜Getting Ready Wi… · VOGUE Taiwan | [2] The CHANEL 22 Bag Campaign — CHANEL Handbags · CHANEL | [1] CHANEL Spring Summer 2027 Show — CHANEL Shows · CHANEL |
| gemma-300m@768 | 0.88 | [2] BLACKPINK Jennie 제니 首次登上Met Gala！著90年代經典Chanel洋裝現身紅毯｜Getting Ready Wi… · VOGUE Taiwan | [2] CHANEL! EXTASE ET DÉTAILS DE LA HAUTE COUTURE! Avec KYLIE & JENNIE! P… · Loic Prigent | [2] The CHANEL 22 Bag Campaign — CHANEL Handbags · CHANEL |
| gemma-300m@256 | 0.75 | [2] BLACKPINK Jennie 제니 首次登上Met Gala！著90年代經典Chanel洋裝現身紅毯｜Getting Ready Wi… · VOGUE Taiwan | [2] CHANEL! EXTASE ET DÉTAILS DE LA HAUTE COUTURE! Avec KYLIE & JENNIE! P… · Loic Prigent | [2] The CHANEL 22 Bag Campaign — CHANEL Handbags · CHANEL |
| gemma-2@768 | 0.88 | [2] BLACKPINK Jennie 제니 首次登上Met Gala！著90年代經典Chanel洋裝現身紅毯｜Getting Ready Wi… · VOGUE Taiwan | [1] JACQUEMUS: HIS NEW FASHION SHOW! WITH BLACKPINK JENNIE! 김제니! Par Loïc… · Loic Prigent | [1] [DAZED FILM] Dazed x BLACKPINK 'Jennie' · DAZED KOREA |
| gemma-2@512 | 0.88 | [2] BLACKPINK Jennie 제니 首次登上Met Gala！著90年代經典Chanel洋裝現身紅毯｜Getting Ready Wi… · VOGUE Taiwan | [1] [DAZED FILM] Dazed x BLACKPINK 'Jennie' · DAZED KOREA | [1] JACQUEMUS: HIS NEW FASHION SHOW! WITH BLACKPINK JENNIE! 김제니! Par Loïc… · Loic Prigent |
| gemma-2@256 | 0.88 | [2] BLACKPINK Jennie 제니 首次登上Met Gala！著90年代經典Chanel洋裝現身紅毯｜Getting Ready Wi… · VOGUE Taiwan | [1] 제니도 반한 가장 핫한 패션 유행 트렌드 알려줌!💖 ブl억ㄴr니? 또르르..★ · AliceFunk 앨리스펑크 | [0] 2019 FW 트렌드/ 컬렉션 소개하다 어이없는걸 봤어! (뜨는유행, 지는 유행 총정리) · 옆집언니 최실장 stylist unnie |

**"what to wear to the office when it is hot"** (en, concept; spread of rel@8 0.75). Cells: [judge score] title · channel

| config | rel@8 | #1 | #2 | #3 |
| --- | --- | --- | --- | --- |
| qwen3-0.6b@1024 | 1.00 | [2] Shop Your Closet: Summer Work Wear \| What to Wear to the Office Outfi… · Alyssa Beltempo | [1] What to Wear in Hot Weather \| Summer 2026 Fashion Trends · Girl Talk With Ju | [0] The perfect Independence look for office · StyleBuddy - Personal S… |
| qwen3-0.6b@512 | 0.88 | [2] Shop Your Closet: Summer Work Wear \| What to Wear to the Office Outfi… · Alyssa Beltempo | [1] What to Wear in Hot Weather \| Summer 2026 Fashion Trends · Girl Talk With Ju | [0] The perfect Independence look for office · StyleBuddy - Personal S… |
| qwen3-0.6b@256 | 0.75 | [2] Shop Your Closet: Summer Work Wear \| What to Wear to the Office Outfi… · Alyssa Beltempo | [0] The perfect Independence look for office · StyleBuddy - Personal S… | [1] What to Wear in Hot Weather \| Summer 2026 Fashion Trends · Girl Talk With Ju |
| bge-m3@1024 | 1.25 | [2] Shop Your Closet: Summer Work Wear \| What to Wear to the Office Outfi… · Alyssa Beltempo | [2] Summer Fashion Trends \| Office & Casual Wears / Jessy Styles · Jessy Styles | [1] 일주일 직장인 출근룩💼 아침은 춥고 낮엔 더운 요즘 추천하는 가을 코디 추천! · 혜인 HEYNEE |
| gemma-300m@768 | 1.38 | [2] Shop Your Closet: Summer Work Wear \| What to Wear to the Office Outfi… · Alyssa Beltempo | [2] Summer Fashion Trends \| Office & Casual Wears / Jessy Styles · Jessy Styles | [0] The perfect Independence look for office · StyleBuddy - Personal S… |
| gemma-300m@256 | 1.38 | [2] Summer Fashion Trends \| Office & Casual Wears / Jessy Styles · Jessy Styles | [2] Shop Your Closet: Summer Work Wear \| What to Wear to the Office Outfi… · Alyssa Beltempo | [0] The perfect Independence look for office · StyleBuddy - Personal S… |
| gemma-2@768 | 1.50 | [2] Shop Your Closet: Summer Work Wear \| What to Wear to the Office Outfi… · Alyssa Beltempo | [2] Summer Fashion Trends \| Office & Casual Wears / Jessy Styles · Jessy Styles | [2] SUMMER WORK WEAR HAUL \| summer work outfit ideas 2022 \| business casu… · Miss Louie |
| gemma-2@512 | 1.38 | [2] Shop Your Closet: Summer Work Wear \| What to Wear to the Office Outfi… · Alyssa Beltempo | [2] Summer Fashion Trends \| Office & Casual Wears / Jessy Styles · Jessy Styles | [2] SUMMER WORK WEAR HAUL \| summer work outfit ideas 2022 \| business casu… · Miss Louie |
| gemma-2@256 | 1.38 | [2] Shop Your Closet: Summer Work Wear \| What to Wear to the Office Outfi… · Alyssa Beltempo | [2] Summer Fashion Trends \| Office & Casual Wears / Jessy Styles · Jessy Styles | [2] SUMMER WORK WEAR HAUL \| summer work outfit ideas 2022 \| business casu… · Miss Louie |

**"what people wear on the street during fashion week"** (en, concept; spread of rel@8 0.75). Cells: [judge score] title · channel

| config | rel@8 | #1 | #2 | #3 |
| --- | --- | --- | --- | --- |
| qwen3-0.6b@1024 | 1.13 | [2] Here's What London Wore for Men's Fashion Week FW17 · Highsnobiety | [1] ROPA que SI y NO debes VESTIR "FashionWeek" #FashionTalk \| JR Style … · José Reynel \| JR STYLE | [0] What You Should Wear To Work And On The Weekend \| 2022 Express Try O… · Parke Avenue |
| qwen3-0.6b@512 | 1.38 | [2] Here's What London Wore for Men's Fashion Week FW17 · Highsnobiety | [1] ROPA que SI y NO debes VESTIR "FashionWeek" #FashionTalk \| JR Style … · José Reynel \| JR STYLE | [0] What You Should Wear To Work And On The Weekend \| 2022 Express Try O… · Parke Avenue |
| qwen3-0.6b@256 | 1.00 | [2] Here's What London Wore for Men's Fashion Week FW17 · Highsnobiety | [1] ROPA que SI y NO debes VESTIR "FashionWeek" #FashionTalk \| JR Style … · José Reynel \| JR STYLE | [0] What You Should Wear To Work And On The Weekend \| 2022 Express Try O… · Parke Avenue |
| bge-m3@1024 | 1.25 | [1] Early Fall Outfit Inspiration for Men \| What I Wore This Week #32 · One Dapper Street | [1] Spring/Summer 2013 Fashion Week: New York, London, Paris, Milan \| Fas… · FashionTV | [1] WHAT EVERYONE IS WEARING IN NEW YORK \| SUMMER TRENDS 2021 · KarenBritChick |
| gemma-300m@768 | 1.50 | [2] Here's What London Wore for Men's Fashion Week FW17 · Highsnobiety | [0] Paul Smith Spring/Summer 2013 - Videofashion · Videofashion | [2] Style ID: Copenhagen S/S 18 · WGSN |
| gemma-300m@256 | 1.50 | [2] Here's What London Wore for Men's Fashion Week FW17 · Highsnobiety | [2] VLOG: Cobrimos a Paris Fashion Week · STEAL THE LOOK | [2] Anna Dello Russo : Crazy Day during Milan Fashion Week \| #VogueFollo… · Vogue France |
| gemma-2@768 | 1.50 | [2] Street Style Неделя Моды в Париже Часть II · World Fashion Channel | [2] Street Style Milan Part 3 · World Fashion Channel | [1] ROPA que SI y NO debes VESTIR "FashionWeek" #FashionTalk \| JR Style … · José Reynel \| JR STYLE |
| gemma-2@512 | 1.75 | [1] ROPA que SI y NO debes VESTIR "FashionWeek" #FashionTalk \| JR Style … · José Reynel \| JR STYLE | [2] Street Style Milan Part 3 · World Fashion Channel | [2] Street Style Неделя Моды в Париже Часть II · World Fashion Channel |
| gemma-2@256 | 1.50 | [1] ROPA que SI y NO debes VESTIR "FashionWeek" #FashionTalk \| JR Style … · José Reynel \| JR STYLE | [2] Street Style Milan Part 3 · World Fashion Channel | [2] Street Style Неделя Моды в Париже Часть II · World Fashion Channel |

## 4. Relevance floor

Cosine of the top-8 hits, by judge score, and of the top-8 hits of the 6 off-topic queries ("bitcoin price prediction", "kubernetes tutorial for beginners", "iphone 17 pro camera review", "how to fix a leaking kitchen faucet", "比特幣價格走勢", "qzxv wplk mrtg"). In a 3,000-video sample the nearest neighbour of a nonsense query scores lower than in the 862k index (fewer near misses), so the sample's off-topic peak understates the floor. **Full-index estimate**: the current floor 0.55 for qwen3-0.6b@256 sits z = 3.69 standard deviations above the mean cosine of off-topic queries against all sample videos; the same z on each model's own distribution gives its estimate. Verify any new floor with `POST /admin/search-debug` after a switch.

| config | exact (2) p10 / p50 | related (1) p10 / p50 | unrelated (0) p50 / p90 | off-topic p50 / max | sample-peak floor | Youden cut | full-index floor | kept at that floor: relevant / exact / unrelated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| qwen3-0.6b@1024 | 0.445 / 0.588 | 0.468 / 0.522 | 0.487 / 0.565 | 0.326 / 0.451 | 0.46 | 0.49 | **0.40** | 98% / 97% / 92% |
| qwen3-0.6b@512 | 0.505 / 0.611 | 0.503 / 0.565 | 0.520 / 0.580 | 0.358 / 0.508 | 0.51 | 0.52 | **0.47** | 94% / 92% / 79% |
| qwen3-0.6b@256 | 0.536 / 0.636 | 0.524 / 0.598 | 0.561 / 0.626 | 0.416 / 0.597 | 0.60 | 0.57 | **0.55** | 84% / 90% / 55% |
| bge-m3@1024 | 0.501 / 0.587 | 0.467 / 0.558 | 0.527 / 0.589 | 0.443 / 0.507 | 0.51 | 0.53 | **0.47** | 91% / 93% / 74% |
| gemma-300m@768 | 0.380 / 0.449 | 0.339 / 0.404 | 0.369 / 0.456 | 0.203 / 0.311 | 0.32 | 0.38 | **0.26** | 97% / 97% / 92% |
| gemma-300m@256 | 0.448 / 0.515 | 0.395 / 0.462 | 0.431 / 0.516 | 0.288 / 0.418 | 0.42 | 0.42 | **0.42** | 85% / 98% / 56% |
| gemma-2@768 | 0.699 / 0.744 | 0.686 / 0.718 | 0.699 / 0.725 | 0.602 / 0.686 | 0.69 | 0.71 | **0.71** | 68% / 83% / 27% |
| gemma-2@512 | 0.698 / 0.746 | 0.691 / 0.721 | 0.702 / 0.733 | 0.605 / 0.693 | 0.70 | 0.71 | **0.72** | 62% / 76% / 24% |
| gemma-2@256 | 0.719 / 0.768 | 0.711 / 0.742 | 0.724 / 0.753 | 0.624 / 0.705 | 0.71 | 0.73 | **0.73** | 73% / 84% / 35% |

## 5. Cost

Re-embedding 1,075,000 videos (862k long + 213k Shorts). Tokens per video measured on the sample (each model's own tokenizer; Gemma counts include the "title: none | text: " prefix). Time at the production rate of 1300–1800 videos/min (measured with qwen3; the batch-32 latency above shows whether another model would be slower), and the default daily cap AI_EMBED_DAILY_MAX 60,000 would stretch it to 18 days unless raised.

| model | tokens / video | source | $ / M tokens | one-time re-embed $ (tokens x price) | (neurons x $0.011/1k) | hours at prod rate |
| --- | --- | --- | --- | --- | --- | --- |
| qwen3-0.6b | 129 | billed (usage) | 0.0118 | $1.64 | $1.64 | 10–14 h |
| bge-m3 | 201 | billed (usage) | 0.0118 | $2.54 | $2.55 | 10–14 h |
| gemma-300m | 125 | estimate (estTokens) | not listed | – | $3.62 | 10–14 h |
| gemma-2 | 124 | billed (usage) | 0.0017 | $0.23 | $0.22 | 10–14 h |

Vectorize per month (pricing page formula, Workers Paid included amounts subtracted), at 150,000 queries a month (the SEARCH_VECTOR_DAILY_MAX cap of 5,000/day):

| dims | 862,173 vectors (today) | 1,075,000 vectors |
| --- | --- | --- |
| 256 | $2.20 | $2.77 |
| 512 | $4.90 | $6.04 |
| 768 | $7.60 | $9.32 |
| 1024 | $10.30 | $12.59 |

Query embeddings are negligible at any of these prices (~25 tokens each). A full re-embed also stamps every row in D1 (about 1.07M row writes, ~$1 at $1/M rows written) and needs a new Vectorize index next to the old one until the switch.

## 6. Method and limits

- **Sample.** 3,000 of the listed long videos (is_short = 0, channel_only = 0) in the local D1 copy, seed `fashiontube-1`. 287 come from per-query keyword pools (up to 8 random FTS matches per query, so each query has candidates; the FTS expressions are in the script) and the rest are stratified: kind (content_type, beauty = tiers I/Y) by square root of its size, language by a fixed mix (45% English). Same corpus for every model. Kinds: beauty 453, campaign 403, review 401, runway 358, tutorial 340, interview 222, history 218, vlog 173, street 173, other 133, news 126. Languages: en 1375, ja 320, zh 225, ko 212, other 148, fr 144, es 140, multi 124, it 86, de 86, pt 85, ru 55.
- **Text.** `buildEmbedText` imported from `src/ai/embed-text.ts` (not a port), fed the same columns as `selectTodo` in `src/ai/embed.ts` (description cut to 1,500 chars first). qwen3 requests are built by `documentInput` / `queryInput` from `src/ai/embed-model.ts` (instruction: "Given a fashion video search query, retrieve videos whose title and description match it"). bge-m3: plain text both sides. Gemma: Google's prompts, "task: search result | query: …" for queries and "title: none | text: …" for videos.
- **Dimensions.** Matryoshka cuts take the first d components of the native vector and re-normalize (same as `truncateNormalize`). bge-m3 is not trained for truncation, so only native 1024 is tested.
- **Judge.** A chat model with reasoning off, 10–20 videos per call (20 now), all from one query, at most 6 calls a minute, one at a time, shown the same text the models embed (cut to 600 chars), never told which model found them. It is a model, not a person: the side-by-side titles above are there to check it.
- **What this cannot show.** Absolute numbers on 862k videos (more near neighbours, higher scores, more competition for the top 8); 36 queries give wide intervals (see the CI column); latency from this machine is not latency from a Worker. Relative differences between models on the same corpus, queries and judge are what this measures.

Raw data (not in the repository): `results.json` (per-query hits with titles, scores, judgments; metrics; floors; costs) and `latency.jsonl` (every latency call), written to the script's `--out` directory.
