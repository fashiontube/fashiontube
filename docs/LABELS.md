# Video labels (label_videos.py)

## Current: v2

The site now uses **v2 labels**, and the prompt itself is their definition: [`pipeline/prompts/label_v2.md`](../pipeline/prompts/label_v2.md) (the fields, values and rules are all written there). [`LABELS-v2.md`](LABELS-v2.md) describes them. In short:

- Only objective facts that the text states or plainly shows are recorded, and a field the text says nothing about is left out. Quality and taste are not judged (quality is to come later from what people do on the site).
- Required: `fmt` (format), `rel` (share of fashion and beauty, 0–3), `com` (none / selling / sponsored / brand_ad), `use`, `lvl`, `time` (breaking / seasonal / timeless), `gen`. The rest are optional: categories, names (houses, designers, people, seasons, events, items, credits), materials, techniques, styles, eras, and flags such as `reup` and `nsfw`.
- Who labels: the back catalog of long videos and Shorts is labeled with `pipeline/label_batch.py` (Claude Message Batches API, `prompt_version` `v2` / `v2s`); new videos are labeled by the Worker's daily update with the same prompt (Workers AI, `v2`), and new Shorts with the shorter `site/src/ingest/label-shorts.ts` (`v2sw`).
- How the site uses them (`label_view` in `export_d1.py`, copied in the Worker's `label.ts`): `com` = selling or `rel` = 0 is not listed; `rel` = 1, chat and live-shopping streams, and `nsfw` appear only on the channel page and in search; the home shelves are decided by `fmt`, `time` and `cat`; the names make the entity pages and the facts line that search and the AI use. When a video has both, v2 wins over v1.
- v2 has labels online, so its prompt is frozen (a test keeps the Worker's copy identical byte for byte). To change it, copy it to `label_v3.md`.

The sections below describe **v1** (`label_v1.md`; 192 old labels remain) and how `label_videos.py` is used, its estimates and its adapters. The batch script for v2 is described at the top of `label_batch.py`.

## v1

For each long video the model reads the channel information, the title, the description and the start of the subtitles once, and returns a JSON label: the content type, whether the video sells something, three scores from 0 to 3, summaries in English and Chinese, and entities (houses, designers, people, seasons, eras, garments, techniques).
The site uses it to leave videos out (selling), to rank them (evergreen, quality), and for entity pages and search.

Files: `pipeline/label_videos.py` (the main program), `pipeline/llm.py` (model adapters), `pipeline/prompts/label_v1.md` (prompt v1).

## How to run

```bash
# progress (read-only)
python3 pipeline/label_videos.py --status

# mock: no network, fake labels, to run the whole flow (the default mode)
python3 pipeline/label_videos.py --sample 200          # draw a stratified sample of 200 and give it mock labels
python3 pipeline/label_videos.py --limit 500           # or the first 500 by channel priority
python3 pipeline/label_videos.py --purge-mock          # delete every mock label

# estimate (no API call): the sample, extrapolated to every video that can be labeled
python3 pipeline/label_videos.py --sample 200 --estimate --price-in <USD per million in> --price-out <USD per million out>

# the prompt actually sent for one video
python3 pipeline/label_videos.py --show-prompt <video_id>

# a live run (paid: estimate the cost with --estimate first)
export ANTHROPIC_API_KEY=… ANTHROPIC_MODEL=…            # or OPENAI_COMPAT_BASE_URL / _API_KEY / _MODEL
python3 pipeline/label_videos.py --live --provider anthropic --sample 200 --max-usd 1 \
    --price-in <price in> --price-out <price out> --concurrency 4 --rate 60
```

- **Can be labeled** = `is_short=0 AND is_live=0 AND detail_fetched=1`, and no label from this prompt version yet (nor an entry in `label_errors`, unless `--retry-errors` is given).
- **Sample**: stratified by band (featured / listed / reserve) × A–Z, at least 1 per stratum, the rest in proportion to each stratum's videos. The seed is fixed (default `--seed 20261103`) and the sample is written to `data/label_sample.json`. A run with the same N and seed reuses that file, so the 200 videos a mock run labeled are the 200 a live run labels. A different N or `--resample` draws again, and the old file is kept as `label_sample.prev-<time>.json`.
- **Resume**: every result is written to the database at once. Ctrl-C stops sending, waits for the requests in flight, saves and exits. A re-run skips what is done.
- `--db PATH` uses another database (for tests). The subtitle directory then defaults to `<the database's directory>/subs`, and the sample file and the log go there too.

### The gates of --live

When any of these is missing it refuses to start (exit code 2) and sends no request: `--provider`, `--sample N`, `--max-usd X`, `--price-in`/`--price-out`, the matching environment variables. `--live` does not accept `--limit`/`--all`: a sample has to be accepted before everything is labeled.

Cost control: before each call it reserves "estimated input × 1.25 + the full `max_tokens` of output", and after the call it settles at the real usage. When the amount spent, plus the reservations in flight, plus this one would pass `--max-usd`, it stops sending, so the limit is never passed. Five API errors in a row, or a 401/403, stop the whole run.

## Fields

| Field | Type | Meaning |
|---|---|---|
| `content_type` | enum | `runway` runway show · `review` review or critique · `interview` · `documentary` · `tutorial` (making, sewing, styling, makeup, care) · `history` history explained · `haul` shopping haul · `try-on` · `vlog` · `news` news of the moment · `podcast` · `lookbook` · `campaign` brand advertising film · `other` |
| `is_commercial` | bool | Mainly selling: hauls, unboxings, "shop my favourites", affiliate links or discount codes, a sponsorship that dominates the video, new-product promotion, live shopping. A brand's runway show, an advertising film, a documentary or a craft video does not count in itself, nor does a review that names products. **A video with true is left off the site.** |
| `fashion_relevance` | 0–3 | 0 nothing to do with fashion or beauty · 1 in passing · 2 a main part · 3 the whole video. Beauty counts as fashion |
| `evergreen` | 0–3 | 0 useful only this week (launches, sales, news flashes) · 1 dated within a year · 2 still useful in a few years · 3 a lasting reference (history, craft, archive shows, in-depth portraits) |
| `quality` | 0–3 | How much substance the text shows: 0 junk, clickbait or almost empty · 1 thin · 2 solid · 3 professional and authoritative, or outstanding production |
| `summary_en` | string | at most 60 words, plain, says what the viewer gets |
| `summary_zh` | string | at most 80 characters (whitespace not counted), natural Simplified Chinese written for Chinese readers, with brand and personal names in Latin spelling |
| `topics` | string[] | 2–6 lowercase topics of 1–3 words: `quiet luxury`, `red carpet` |
| `houses` | string[] | fashion houses, brands and retailers (not magazines), by the canonical name of the parent brand |
| `designers` | string[] | people who appear as designers or creative directors, full names |
| `people` | string[] | other people (celebrities, models, hosts, guests, experts) |
| `seasons` | string[] | the collection seasons the video shows, see below |
| `eras` | string[] | decades: `1990s`; before 1900, centuries: `18th century`; a few named historical periods |
| `garments` | string[] | lowercase singular items: `trench coat`, `corset`, `lipstick` |
| `techniques` | string[] | lowercase methods of making: `draping`, `pattern drafting`, `hand embroidery` |

Entities are taken only when the input names them or plainly shows them, never filled in from general knowledge; at most 10 per list, no duplicates, the important ones first.

### Normalization (asked for in the prompt, and applied again in code before storing)

- **houses**: `Christian Dior`/`Dior Beauty` → `Dior`; `YSL`/`Yves Saint Laurent` → `Saint Laurent`; `LV` → `Louis Vuitton`; `Margiela` → `Maison Margiela`; `CDG` → `Comme des Garçons`; `Hermes` → `Hermès`; `D&G` → `Dolce & Gabbana`; brand names in capitals get an initial capital only (`CHANEL` → `Chanel`). The alias table is `HOUSE_ALIASES` in `label_videos.py`: add new spellings there. Personal names (Christian Dior, Yves Saint Laurent) go in `designers`.
- **seasons**: four forms only: `SS25` / `FW24` / `Resort 2025`, `Pre-Fall 2025` / `Couture SS24`. Spring/Summer → SS, Fall/Autumn/Winter (AW included) → FW, Cruise → Resort, `Fall/Winter 2024/25` → `FW24`; words for menswear, womenswear or ready-to-wear are removed. What cannot be read (such as `Holiday 2024`) is dropped and recorded in `input_meta.dropped`.
- **eras**: `90s`/`'90s`/`1990's`/a single year `1997` → `1990s`; `00s`/`10s` → 2000s/2010s, `20s`–`90s` → 19xx; `18th-century` → `18th century`; an allow-list of period names (Victorian, Edwardian, Regency, Belle Époque, Art Deco, Y2K and others). Anything else is dropped and recorded.
- **topics / garments / techniques** are lowercased; every list is deduplicated, ignoring case.

## How the prompt works

`pipeline/prompts/label_v1.md` has two parts: `=== SYSTEM ===` (fixed, about 3,800 characters ≈ 940 tokens) and `=== USER ===` (slots filled for each video).

USER slots:

| Slot | Source |
|---|---|
| `channel_name` `tier` `tier_name` `band` `region` `language` | the channels table. `tier_name` is the tier's name as the first labels were made with it, in Chinese (`TIERS` in `pipeline/verify_channels.py`; the Worker's labeling uses the same names). The band goes in the same form: the working list's Chinese band name, a slash and its English name (`BAND_EN` in `label_videos.py`), whichever spelling the list stores |
| `published` `duration` | the videos table |
| `title` | videos.title |
| `description` | URLs are first replaced by `[domain]` (fewer tokens, and selling signals such as `amzn.to` and `liketk.it` stay), blank lines are merged, and it is cut to 1500 characters |
| `transcript_info` `transcript` | subtitles: the original language first (`default_audio_language` → `default_language` → the channel's language), then English; manual subtitles before automatic ones. The subtitles table is read first (status=ok), then `data/subs/<id>/*.json.gz`. The `lines[].t` are joined: the first 1200 words for English and other spaced languages, the first 1500 characters for Chinese, Japanese and Korean (written without spaces). Without subtitles: `not available` |

After the model replies: code fences are removed → the text from the first `{` to the last `}` is taken → strict validation (missing keys, enums, booleans, integers 0–3, summary lengths, summary_zh must contain Chinese, list types). What can be fixed without loss is fixed (`"true"` → true, `"2"` → 2, `Try On` → `try-on`, extra keys dropped). When validation fails, the model is **asked once more, with the specific errors** (repair); when that fails too, the reply goes to `label_errors`, not to `labels`.

No assistant prefill (the newer Claude models do not support it): the prompt, the validation and one repair do the work.

### Versions

Once v1 has live labels it does not change. To change the prompt, copy it to `label_v2.md` and run with `--prompt-version v2`. The primary key of labels is `(video_id, prompt_version)`, so the two versions live side by side and can be compared before switching.

## Storage

- `labels`: `json` is the full object above; `model` reads like `anthropic:<model>` / `openai-compat:<model>` / `mock`; `in_tokens`/`out_tokens` include the repair call.
- **Mock labels are stored with `prompt_version = 'v1-mock'`**, so they never block or mix with real labels. The site export only takes versions without `-mock`.
- Added (by `migrate()`, automatically):
  - `labels.input_meta TEXT`: JSON with `orig_lang`, `transcript_lang`, `transcript_auto`, `transcript_used/total/unit`, `desc_chars`, `prompt_chars`, `calls` (1 or 2) and `dropped` (the values normalization dropped).
  - the table `label_errors(video_id, prompt_version, model, error, raw, in_tokens, out_tokens, created_at)`, primary key `(video_id, prompt_version)`: replies still invalid after the repair, `raw` cut to 4000 characters.
- Log: `data/label.log`, one line per video (never a key).

## Estimates

`--estimate` builds the real prompt for each video of the sample, counts input tokens as characters / 4 and output as 350 tokens per video (`--assume-out` changes it), gives the sample's total, then extrapolates to everything: the mean of each band × A–Z stratum times that stratum's count of videos that can be labeled. It also gives a figure estimated by writing system (Chinese, Japanese and Korean 1 character ≈ 1 token, other non-Latin scripts 0.5): characters / 4 underestimates Japanese, Korean and Chinese videos by about 40%, so that column is the safer one for a quote. Not included: repair calls (only for invalid replies, at most 1 per video) and the model's thinking tokens (some models bill thinking as output).

Fake data (30 videos, a test database): about 2,200–2,300 tokens per video with subtitles, about 1,030 without, of which the system prompt is about 940.
Real data (2026-11-03, when the videos table had just 1,575 videos that could be labeled and no subtitles yet): about 1,170 tokens per video (descriptions average about 900 characters). With subtitles, add 1,300–1,600 per video. Once there is more real data, recompute with `--sample 200 --resample --estimate`.

The sample file is reused only when N and the seed match. When there are more than twice as many videos that can be labeled as when the sample was drawn, it suggests `--resample` (while the upload lists were still being pulled, early samples covered only a few strata).

## Adapters (pipeline/llm.py)

One interface: `complete(system, user, max_tokens) -> (text, in_tokens, out_tokens)`. Timeout 120 s (`LLM_TIMEOUT`); 429/5xx/529 and network errors are retried with exponential backoff, at most 5 times (`LLM_MAX_RETRIES`), honoring Retry-After. Keys are read from environment variables only, and a key quoted in an error message is masked.

| Adapter | Environment variables | Notes |
|---|---|---|
| OpenAI-compatible (DeepSeek and others) | `OPENAI_COMPAT_BASE_URL` (such as `https://api.deepseek.com`; `/chat/completions` is added), `OPENAI_COMPAT_API_KEY`, `OPENAI_COMPAT_MODEL` | Sends `response_format: json_object` by default, and drops it when the server does not accept it. `OPENAI_COMPAT_JSON_MODE=0` turns it off; `OPENAI_COMPAT_EXTRA_JSON='{"temperature":0.3}'` is merged into the request body |
| Anthropic | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | `anthropic-version: 2023-06-01`; only text blocks are read (thinking blocks are skipped); `ANTHROPIC_EXTRA_JSON` is merged into the request body |
| Mock | none | Builds a valid label from the title, deterministically, and returns some non-canonical spellings on purpose (`CHANEL`, `Fall-Winter 2024/25`) so that normalization runs |

On small Anthropic models: the newer models think adaptively by default, and thinking tokens count against `max_tokens` and are billed as output. For a classification job like labeling, `ANTHROPIC_EXTRA_JSON='{"output_config":{"effort":"low"}}'` is advisable; before a live run, look at the mean `out_tokens` over 20 videos, then quote.

## Open questions

These were left from the v1 stage and concern only the v1 labels above; for v2, [`label_v2.md`](../pipeline/prompts/label_v2.md) is what counts.

1. Does an official brand channel's new-product promotion (tiers I/M/N: "a new serum is out", "this season's new styles") count as `is_commercial`? The current rule leans towards yes (product-launch promo), which leaves out part of the official channels' videos.
2. Are beauty lines merged into the parent brand (Dior Beauty → Dior, Chanel Beauty → Chanel) or kept apart? Merged at present.
3. Should seasons tell menswear from womenswear (`FW24 Men`)? Not at present. Should `Holiday 2024`, `Pre-Spring` and the like be kept? At present Holiday is dropped and Pre-Spring kept.
4. Should `houses` include magazines and media (Vogue, i-D)? Not at present.
5. `quality` reads only the text, so it runs low for videos with few words, such as runway shows and advertising films. Should runway, campaign and lookbook videos not be ranked by quality?

## Known limits

- The model cannot see the picture and judges from the text alone: runway shows and lookbooks without subtitles rest mostly on the title and the description.
- Subtitles are taken from the start, so what comes late in a long video (a sponsorship mentioned only at the end, for example) can be missed; the link domains and discount codes in the description usually make up for it.
- `--estimate` without `--sample` reads the subtitles of every video that can be labeled, one by one, which takes very long for two million videos; use a sample.
