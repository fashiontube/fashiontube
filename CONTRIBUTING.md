# Contributing

FashionTube gets better in two ways anyone can help with: channels it should have, and corrections to what it says about a video or a channel. Code fixes are welcome too.

## Suggest a channel

Open a "Suggest a channel" issue. Three things are needed: the channel link, what the channel is, and why it belongs. The maintainers verify it against the standard ([`docs/STANDARD.md`](docs/STANDARD.md)): five gates first, then a score out of 100. You do not need to run anything.

If you prefer a pull request, add one line for the channel to [`channels/channels-v3.jsonl`](channels/channels-v3.jsonl) with the fields a person decides, and leave `score`, `band` and `gates` out: they are computed when the channel is verified.

- `handle` (with `@`), `name`
- `tier`: a letter A–Z, by who the channel is (section 3 of the standard, and its filing rules)
- `category`: a short subcategory in English, words joined by hyphens (`magazine`, `house`, `sneaker-review`, `museum` …)
- `language` and `region`: ISO codes (`en`, `ja`; `us`, `jp`, or `global`)
- `gender`: `w` mostly womenswear, `m` mostly menswear, `u` both
- `kind`: `official`, `pro`, `creator-pro` or `creator` (section 2 of the standard; it is the heaviest part of the score)
- `fashion`: `core` (over 90% fashion or beauty), `major` (70 to 90%) or `half`
- `why`: one line on why the channel can be trusted

Before you send either, check that the channel is not on the list yet: `grep -i <handle> channels/channels-v3.jsonl`.

## Report a wrong label, or something that should not be listed

Open a "Report a problem" issue with the link and what is wrong.

Labels are written by a language model from a video's title, description and channel information; it does not watch the video. The prompt it gets ([`pipeline/prompts/label_v2.md`](pipeline/prompts/label_v2.md)) is frozen, because every label already written depends on it, so a rule that turns out wrong is corrected in the next version of the prompt. The most useful reports therefore say what kind of video gets mislabeled, with an example or two.

## Remove or move a channel

Open an issue or a pull request with the channel (handle or `UC…` id), the gate it fails (G1–G5) or the rule it breaks, and the evidence, for example "22 of the last 30 uploads are gaming". To move a channel to another tier, name the tier and the filing rule that puts it there.

## How a pull request lands

This repository is a snapshot of a private working repository, rebuilt for each version. Pull requests are welcome: a maintainer applies yours in the working repository, credited to you (`Co-authored-by`), and it appears here with the next snapshot. A file that exists only in this checkout is overwritten by the next snapshot, so a change has to go through the working repository to stay.

## Code

- You need Python 3.14 and Node 22.13 or later.
- Pipeline: Python, standard library only. The exceptions live in `.venv`: OpenCC (`opencc-python-reimplemented`, which `export_d1.py` needs for the Traditional Chinese text) and the `anthropic` package (`label_batch.py`). Scripts must survive Ctrl-C and continue where they stopped. Keys are read from environment variables only (`YOUTUBE_API_KEY`) and must never appear in output, logs or commits.
- No paid calls by default. `label_videos.py` runs in `--mock` mode unless you pass `--live` together with `--sample` and `--max-usd`.
- Site: TypeScript and Hono JSX, no SPA framework. UI text goes in `site/src/i18n/en.json` (the primary language; the other language files fall back to it for missing keys), never inline. Colors, radii, blur and shadows are CSS variables in `site/public/app.css`, with light and dark values. Follow the surrounding style: 2-space indent, single quotes, no semicolons.
- Before a pull request, from `site/`: `npx tsc --noEmit -p .` and `npm test`, then open the pages you changed with `npm run dev`, at phone width too. `npm run dev` is local only: no Cloudflare login, nothing remote.
- What the public pages say has to stay true of the code. When a change alters a tool, a limit or what the site collects, update the `/agents` page (`site/src/access/page.tsx`), `site/public/llms.txt`, the README and the privacy page in the same change.
- Nothing may download, re-host or draw over YouTube videos. Videos play in the official embedded player.
- The database has little headroom. Read the rules in [`CLAUDE.md`](CLAUDE.md) before you change a query, and never point a load test at fashiontube.org.

## Licence

<!-- LICENCE-STATEMENT: the only place this file states the licences. The data licence is LICENSE-DATA. -->
FashionTube is published by THiNK UNIVERSE. By contributing code you agree that your contribution is licensed under the MIT License ([`LICENSE`](LICENSE)). By contributing to the channel list or the standard (`channels/`, `docs/STANDARD.md`) you agree that your contribution is licensed under CC BY 4.0 ([`LICENSE-DATA`](LICENSE-DATA)), which covers FashionTube's selection, tiers, scores and written reasons, not YouTube's data.

The FashionTube name and logo (`site/public/brand/`, `site/public/favicon.*`) are not licensed under MIT or any other licence. A fork uses its own name and logo.
<!-- /LICENCE-STATEMENT -->
