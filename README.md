# FashionTube

FashionTube is a fashion video database for everyone who loves, studies or works in fashion, and the fashion expert built on it: **https://fashiontube.org**

It holds more than 1.2 million videos from 3,874 YouTube channels chosen by a written standard: runway shows, criticism, interviews, documentaries, fashion history, craft, beauty. A language model labels the videos with what they are and the names in them (houses, designers, people, seasons, items, techniques), so you can search by meaning as well as by keyword. New uploads are added every day. This repository is how it is made: the channel list, the standard that chose the channels, the labeling rules and the code.

FashionTube is an independent project published by THiNK UNIVERSE. It is not affiliated with, endorsed by or sponsored by YouTube or Google.

## What you can do with it

### 1. Use the site

Open https://fashiontube.org. Search in your own words, browse the 26 tiers, or open the page of a house, a designer or a season. [Ask](https://fashiontube.org/ask) is the fashion expert: it answers from the database, cites the videos it used and checks the web for current facts. The interface is in 11 languages.

Watching, search and Shorts are free and need no account. AI answers on the site are free up to a daily limit.

The optional paid plans of fashiontube.org are not part of this repository: [docs/PAYMENTS.md](docs/PAYMENTS.md).

### 2. Plug the fashion expert into your agent

**Paused on fashiontube.org since 5 December 2026**: the MCP server and the JSON API are switched off until YouTube's API compliance review approves them. The steps below are how they work when they are on; the code is in this repository (`site/src/access/`, switch `AGENT_ACCESS` in `site/wrangler.jsonc`), so your own copy can run them.

FashionTube runs an MCP server. Add its address to your agent and the agent can search the videos, look up a house, a designer or a season, see what is new and put together a watch list on a topic. Your agent's model does the thinking; FashionTube gives it the videos, the names and the links. Free, read-only, no key, no account.

```
https://fashiontube.org/mcp
```

**Claude (claude.ai and the desktop app).** Customize › Connectors › + Add › Add custom connector. Name it FashionTube, paste the address, keep Authentication at "No sign in", then Add. In a chat, switch it on under + › Connectors.

**Claude Code**

```bash
claude mcp add --transport http fashiontube https://fashiontube.org/mcp
```

**ChatGPT (web).** Open chatgpt.com/plugins › plus button › Add custom MCP server. Paste the address as the server URL, choose "No authentication", then "Create as a plugin". Find the plugin in your personal plugins and install it before using it in a conversation; then type `@` in the prompt box and select it. Your plan or workspace has to allow custom MCP servers.

**Cursor**, in `~/.cursor/mcp.json`:

```json
{ "mcpServers": { "fashiontube": { "url": "https://fashiontube.org/mcp" } } }
```

**Codex**, in `~/.codex/config.toml`:

```toml
[mcp_servers.fashiontube]
url = "https://fashiontube.org/mcp"
```

**VS Code.** Command Palette › MCP: Add Server › HTTP, then the address.

**An agent you build.** With the Claude API, send the header `anthropic-beta: mcp-client-2025-11-20` and add `"mcp_servers": [{"type": "url", "url": "https://fashiontube.org/mcp", "name": "fashiontube"}]` and `"tools": [{"type": "mcp_toolset", "mcp_server_name": "fashiontube"}]` to a Messages request. With the OpenAI Responses API, add `"tools": [{"type": "mcp", "server_label": "fashiontube", "server_url": "https://fashiontube.org/mcp", "require_approval": "never"}]`. Any other MCP client: Streamable HTTP, no authentication.

Then ask it something: "Use FashionTube. What should I watch to understand Margiela's tabi?"

The step-by-step version for each client, with the limits, is at [fashiontube.org/agents](https://fashiontube.org/agents). The steps were checked against each client's own documentation on 21 November 2026.

No MCP client? The same tools answer plain HTTP, described in the [OpenAPI document](https://fashiontube.org/api/v1/openapi.json):

```bash
curl 'https://fashiontube.org/api/v1/search?q=margiela+tabi&limit=3'
```

| Tool | What your agent can do with it | The same over HTTP |
|---|---|---|
| `search_videos` | search by keywords and meaning, in any language; filter by tier, format, channel, date, Shorts | `GET /api/v1/search?q=` |
| `get_video` | one video: its labels, its channel, related videos | `GET /api/v1/videos/{id}` |
| `get_name` | everything about one name: a house, designer, person, season, item, technique or style | `GET /api/v1/names/{name}` |
| `get_channel` | who a channel is, its tier and score, why it is on the list, its recent videos | `GET /api/v1/channels/{channel}` |
| `list_channels` | the channels of a tier, or channels by name | `GET /api/v1/channels` |
| `whats_new` | notable recent uploads, by tier, shelf or name | `GET /api/v1/new` |
| `learning_path` | an ordered list of 3 to 8 videos to learn a topic | `GET /api/v1/path?topic=` |
| `library_guide` | how the database is organized: tiers, formats, link patterns, limits | `GET /api/v1/guide` |

### 3. Call the JSON API

Paused on fashiontube.org with the MCP server (above). The same eight tools answer plain GET requests under `https://fashiontube.org/api/v1`. No key.

```bash
curl 'https://fashiontube.org/api/v1/search?q=margiela+tabi&limit=1'
```

```json
{
  "query": "margiela tabi",
  "search": "keyword + meaning",
  "results": [
    {
      "id": "GMtMSbhDtjs",
      "title": "L'histoire des Tabi",
      "url": "https://fashiontube.org/v/GMtMSbhDtjs",
      "youtube": "https://www.youtube.com/watch?v=GMtMSbhDtjs",
      "channel": "ELLE",
      "handle": "@ELLEFR",
      "published": "2024-12-29",
      "duration": "2:12",
      "format": "history",
      "tier": "D (Magazines)",
      "labels": "Martin Margiela; Maison Margiela; Tabi; tabi shoe",
      "excerpt": "Lancées par Martin Margiela il y a 35 ans, ces chaussures japonaises aux allures de sabots d’animal sont à présent déclinées sous toutes les formes.",
      "why": "about margiela tabi, margiela · meaning match 0.81"
    }
  ]
}
```

Every endpoint, parameter and field is in the [OpenAPI description](https://fashiontube.org/api/v1/openapi.json). On 22 November 2026 the limits were 30 tool calls a minute and 3,000 a day per IP address, and 20,000 a day for everyone; the numbers in force are on [/agents](https://fashiontube.org/agents). Results carry no view or like counts, and nothing is ranked by them.

### 4. Run your own copy

The code builds the same site from the channel list. To see it on your machine with about 300 made-up videos, without an API key or a Cloudflare account (Python 3.14 and Node 22.13 or later):

```bash
python3 pipeline/db.py                                    # the channel list -> data/fashiontube.db
python3 -m venv .venv && .venv/bin/pip install opencc-python-reimplemented anthropic
.venv/bin/python pipeline/export_d1.py --fixture          # about 300 fixture videos -> site/seed/ (needs the virtualenv's python)
cd site && npm ci
bash scripts/seed-local.sh                                # migrations and the fixture into the local database
npm run dev                                               # http://127.0.0.1:8787
```

`npm run dev` is local only: no Cloudflare login, nothing remote, and the AI layer answers from an offline mock. For real videos and your own deployment, see [Run it yourself](#run-it-yourself) below.

### 5. Use the channel list and the standard

[`channels/channels-v3.jsonl`](channels/channels-v3.jsonl) is the list: 3,874 channels from 68 countries and regions, one JSON object per line, each with its tier, its score and a line on why it is there ([`channels/channels-v3.md`](channels/channels-v3.md) is the same list as tables). [`docs/STANDARD.md`](docs/STANDARD.md) is the standard that decided them. Both are yours to use with credit ([Licences](#licences)).

## How it stays current, and how it is meant to grow

**Every day.** The site checks the channels' feeds every 5 minutes: the 300 leading channels every 15 minutes, every channel at least every 6 hours. For each new long video it fetches the details from the YouTube API, has a language model label it, lists it if it is about fashion or beauty and not mainly selling something, and adds it to the search by meaning. Stored YouTube data is refreshed within 30 days, and videos that are gone, private or no longer embeddable are removed. New Shorts are collected too: they are labeled and listed, and found by keyword (they have no vectors yet).

**By suggestion.** The channel list grows when someone suggests a channel and it passes the standard ([Contribute](#contribute)).

**From what people do: next, not yet.** The site keeps anonymous daily counts of plays and clicks per video, with no IP address, cookie or id, and the agent access keeps the words of searches that found little. Today neither changes what anyone is shown: the ranking has a weight for on-site behavior, and it is 0 (`RANK_WEIGHTS` in [`site/src/lib/db.ts`](site/src/lib/db.ts)). Letting what people watch and ask for shape what is recommended and what gets added is the next step.

## What is in this repository

| path | what it is |
|---|---|
| [`channels/channels-v3.jsonl`](channels/channels-v3.jsonl) | **the channel list**: 3,874 channels, one JSON object per line |
| [`channels/channels-v3.md`](channels/channels-v3.md) | the same list as tables by tier |
| [`docs/STANDARD.md`](docs/STANDARD.md) | **the standard** that decides which channels get in |
| [`pipeline/prompts/label_v2.md`](pipeline/prompts/label_v2.md), [`docs/LABELS-v2.md`](docs/LABELS-v2.md) | **the labeling rules**: the prompt the model gets, and how the site uses its labels |
| [`pipeline/`](pipeline) | Python scripts that run on a laptop: pull video metadata, label, export for the site |
| [`site/`](site) | the website, the daily update, the fashion expert and the agent access, one Cloudflare Worker ([`site/README.md`](site/README.md) is the full reference) |
| [`docs/`](docs) | design notes, an embedding benchmark, how to create a YouTube API key |

## What is not open, and why

The video database itself, the 1.2 million rows of titles, descriptions, labels and vectors, is not offered as a download. It is built from YouTube API data, and YouTube's terms do not allow redistributing that in bulk; the site's [terms](https://fashiontube.org/terms) ask the same of anyone using the API. It is fully searchable through the site (and through the MCP server and the JSON API while they are on), and the code here builds your own copy from the channel list, with your own YouTube API key and a model to label the videos.

## Licences

<!-- LICENCE-STATEMENT: the only place this file states the licences. The data licence is LICENSE-DATA. -->
- **Code**, and everything not named below: MIT ([`LICENSE`](LICENSE)), copyright THiNK UNIVERSE.
- **The channel list and the standard** (`channels/channels-v3.jsonl`, `channels/channels-v3.md`, `docs/STANDARD.md`): Creative Commons Attribution 4.0 International, CC BY 4.0 ([`LICENSE-DATA`](LICENSE-DATA)). It covers FashionTube's own work in them: the selection, the tiers, the scores and the written reasons. It does not cover YouTube's data. Use them for anything, commercial use included, and credit "FashionTube (fashiontube.org)".
- **The FashionTube name and logo** (`site/public/brand/`, `site/public/favicon.*`) are not licensed under MIT or any other licence. A fork uses its own name and logo.
- Videos, thumbnails, channel names and trademarks belong to their owners and to YouTube. FashionTube only links to them.
<!-- /LICENCE-STATEMENT -->

## Contribute

- **Suggest a channel.** Open a "Suggest a channel" issue with the link, what the channel is and why it belongs. The maintainers verify it against the standard.
- **Report a problem.** A wrong label, a video or channel that should not be listed, a bug: open a "Report a problem" issue.
- **Code.** Pull requests are welcome. [`CONTRIBUTING.md`](CONTRIBUTING.md) has the conventions and says how a pull request lands: this repository is a snapshot of a private working repository, so yours is applied there, credited to you, and appears here with the next snapshot.
- **Security.** Write to hello@fashiontube.org instead of opening an issue ([`SECURITY.md`](SECURITY.md)); the site says the same at `/.well-known/security.txt`.

## Who is behind it

FashionTube is made and published by THiNK UNIVERSE. Write to hello@fashiontube.org.

The site's layout, its browser-only lists and its keyboard shortcuts follow [HackerTube](https://hackertube.org), a YouTube-style site built from videos recommended on Hacker News ([Andrej Karpathy's post of 31 October 2026](https://karpathy.bearblog.dev/hacker-tube/)).

---

## How it is built

**From channel to video.** Each video goes through four steps: pull, label, filter, online.

1. **Pull.** `pipeline/pull_videos.py` lists every channel's uploads with the YouTube Data API v3, using only the 1-unit list calls. It is quota-aware and can be stopped and resumed.
2. **Label.** A language model reads each video's title, description and channel information, without watching it, and returns a label: what the video is (runway, review, tutorial, interview …), how much of it is about fashion, whether it is mainly selling something, and the names in it (houses, designers, seasons, events, people). The prompt is [`pipeline/prompts/label_v2.md`](pipeline/prompts/label_v2.md).
3. **Filter.** Videos that are not about fashion or beauty, or that mainly sell something, are left out. Videos only partly about fashion, live shopping or chat streams, and videos flagged as not safe for work appear only on their channel page and in search. In November 2026 about one labeled video in four was left out.
4. **Online.** `pipeline/export_d1.py` writes the result as SQL files for the site's database.

The back catalog was built this way on a laptop. Since then the site keeps itself current with the same rules, as described above ([`site/README.md`](site/README.md#daily-update-srcingest)).

**The site** is a Cloudflare Worker (a server-side program on Cloudflare's network) written in TypeScript with Hono, rendered on the server with a few small browser scripts. It uses D1 (Cloudflare's SQLite database) for video data and keyword search, R2 (object storage) for stored subtitle files and their translations, KV (a key-value store) for rate limits and small caches, Workers AI for labels, answers and translations, and Vectorize (a vector index) for search by meaning.

**Search and answers.** Search combines keyword matches with matches by meaning. For meaning, each long video's title, channel, tier, label and description are turned into a vector with `embeddinggemma-2` (256 dimensions) and compared with the query's vector; results under a relevance floor are dropped. The fashion expert on the site looks things up in the database, writes a short answer and cites the videos it used; for news and other current facts it also searches the web. Every AI feature visitors can use has a per-visitor and a site-wide daily limit, and a daily token budget caps them all.

**Agent access** runs no language model on FashionTube's side: the eight tools return search results and stored labels, and the connecting agent's model does the reasoning ([`site/README.md`](site/README.md#agent-access-srcaccess)).

## The channel list

FashionTube picks channels, not single videos: runway archives, fashion houses, magazines, museums, schools, critics, historians, tailors, makeup artists and stylists. A **tier** is the shelf a channel belongs to, decided by who the channel is. A **band** says how strongly the channel is recommended. Each channel has exactly one tier and one band.

How a channel gets in (the full rules are in [`docs/STANDARD.md`](docs/STANDARD.md)):

1. **Five hard gates.** Failing any one keeps the channel out.
   - G1: it is the real channel of its owner, not a reupload, clip, fan or squatted account.
   - G2: at least half of its videos are fashion or beauty.
   - G3: it has at least 10 videos.
   - G4: it uploaded in the last 24 months, or its back catalog has archive value.
   - G5: creators need at least 1,000 subscribers (official channels and professional media have no minimum).
2. **A score out of 100.** Authority 40 (official 40, professional 32, professional creator 24, creator 12), share of fashion 20, activity 15, size 15, depth 10. A person judges authority and fashion share; a script computes the rest from the public channel page.
3. **A band.** A score of 85 or more with at least 10,000 subscribers makes a channel **featured** (1,015 channels). 60 to 84 is **listed** (2,728). 45 to 59 is **reserve** (131). Below 45 the channel is not included. The agent API returns the three bands as `featured`, `included` and `candidate`.
4. **One tier per channel.** Official channels go to K–R, media to D–J, people and creators to the subject tiers.

| | tier | channels | | tier | channels |
|---|---|---:|---|---|---:|
| A | Criticism & video essays | 182 | N | Watches, jewelry, shoes, bags & eyewear | 272 |
| B | Fashion & costume history | 90 | O | Lingerie, swim & intimates | 68 |
| C | Craft, pattern making & design teaching | 174 | P | Runway archives, fashion weeks, fairs & awards | 106 |
| D | International magazines | 181 | Q | Museums, archives & foundations | 64 |
| E | Independent & culture magazines | 45 | R | Schools & education | 89 |
| F | Menswear magazines & media | 57 | S | Documentaries, interviews, podcasts & film | 71 |
| G | Street, sneaker & hype media | 27 | T | Outfits, styling & wardrobe | 321 |
| H | Japanese & local media | 108 | U | Vintage, resale & archive fashion | 78 |
| I | Beauty & personal care brands | 482 | V | Workwear, denim & heritage | 79 |
| J | Industry & business media | 26 | W | Tailoring & classic menswear | 92 |
| K | Luxury & designer houses | 410 | X | Celebrities, top creators & industry creatives | 92 |
| L | Street, sport, outdoor brands | 178 | Y | Beauty media, makeup artists & creators | 298 |
| M | High street, fast fashion & retail | 235 | Z | Sustainability, textiles & supply chain | 49 |

Each line of `channels-v3.jsonl` has `channel_id`, `handle`, `name`, `tier`, `category`, `language`, `region`, `gender` (`w` mostly womenswear, `m` mostly menswear, `u` both), `kind` (`official`, `pro`, `creator-pro` or `creator`), `fashion` (`core`, `major` or `half`), `why`, `verified`, `score`, `band` and `gates`.

The published list leaves out YouTube's own figures (subscribers, video counts, last upload). They go stale, and they are not FashionTube's to republish; the site shows current ones. The scores were computed from the figures of early November 2026.

## Run it yourself

You need Python 3.14 and Node 22.13 or later. The pipeline uses the Python standard library, except for OpenCC (Traditional Chinese text in the export) and the `anthropic` package (batch labeling), which go in a virtual environment. The quick start in [section 4](#4-run-your-own-copy) uses fixture videos; the steps here pull real ones.

**Build the database.** Pulling videos needs a YouTube Data API v3 key (free, 10,000 units a day; [`docs/SETUP-YOUTUBE-KEY.md`](docs/SETUP-YOUTUBE-KEY.md) shows how to create one). Keep the key in an environment variable and never commit it.

```bash
python3 pipeline/db.py                               # the channel list -> data/fashiontube.db (SQLite, gitignored)
python3 -m venv .venv && .venv/bin/pip install opencc-python-reimplemented anthropic

export YOUTUBE_API_KEY=...                           # your own key
python3 pipeline/pull_videos.py --status
python3 pipeline/pull_videos.py --band featured --loop   # featured channels first
python3 pipeline/pull_videos.py --loop               # everything; about 5–6 days at the free quota (Ctrl-C any time, run again to continue)

python3 pipeline/label_videos.py --sample 200        # optional: labels (mock by default; --live calls a paid model and requires --sample and --max-usd)

.venv/bin/python pipeline/export_d1.py               # -> site/seed/*.sql (needs the virtualenv's python)
```

**Run the site locally.**

```bash
cd site && npm ci
bash scripts/seed-local.sh                  # migrations + seed into the local D1
npm run dev                                 # http://127.0.0.1:8787
npx tsc --noEmit -p .                       # type check
npm test                                    # every test suite
```

`npm run dev` keeps D1, R2 and KV on your machine and needs no Cloudflare login. The AI layer answers from an offline mock and search is by keyword, so nothing remote is called and nothing is paid for.

**Deploy your own.** You need a Cloudflare account. `site/wrangler.jsonc` is fashiontube.org's production configuration as it runs, so change these before your first deploy (the full sequence is in [`site/README.md`](site/README.md#deploy)):

1. **Resources.** Create your own D1 databases (`DB` for the videos, `USERS` for accounts), KV namespace (`RL`), R2 bucket (`SUBS`) and Vectorize indexes with `wrangler`, and put their names and ids in place of the ones in the file.
2. **Routes.** `routes` points at fashiontube.org. Put your own domain there, or remove it and use the `workers.dev` address.
3. **Mail.** `MAIL_FROM` and the `send_email` sender are addresses at fashiontube.org. Use an address on a domain of yours.
4. **Accounts.** `ACCOUNTS_OPEN` is on; set it to `"0"` to leave accounts out.
5. **The daily update and the agent access.** The daily update is on (`INGEST_ENABLED` is `"1"`): set it to `"0"` until your database is loaded. The agent access is off on fashiontube.org until YouTube's review approves it (`AGENT_ACCESS` is `"0"`): `"1"` serves `/mcp` and `/api/v1` and puts it back on the pages that offer it.
6. **Who you are.** Your own `TURNSTILE_SITE_KEY`, the contact address in `site/src/lib/contact.ts`, and your own name and logo ([Licences](#licences)).

Then apply the migrations (`wrangler d1 migrations apply DB --remote` and `wrangler d1 migrations apply USERS --remote`), import the export (`site/seed/*.sql`), set the secrets (`YOUTUBE_API_KEY` for the daily update, `ADMIN_TOKEN` for the admin routes, `TURNSTILE_SECRET` for the bot check on AI routes, `AUTH_SECRET` for accounts), create the metadata indexes of the Vectorize index, and run `wrangler deploy`. All daily caps are variables in `wrangler.jsonc`.

## YouTube API policies that shape the design

- **No ranking by YouTube view or like counts.** Home shelves are ordered by the channel's score on the standard and by recency; search is ordered by how well a video matches the query. Nothing is computed from YouTube statistics (YouTube Developer Policies III.E.4), and the agent access returns none.
- **Stored API data is refreshed or deleted within 30 days.** The daily update re-fetches every stored video within that window, and a video that is gone, private or no longer embeddable leaves the site. A video is removed only after two API replies agree that it is gone. What the site made of a removed video itself, its labels and search vectors, is kept privately and never shown.
- **Made For Kids videos are not tracked.** The site keeps anonymous, aggregated viewing statistics (no stored IP address, no cookie, no id, nothing at all when the browser sends Global Privacy Control or Do Not Track). Watch statistics are collected only for videos known not to be Made For Kids.
- **Watching stays free.** Watching, search, Shorts and the agent access (when it is on) are free and need no account.
- **YouTube's player, untouched.** Videos play in the official embedded player. Nothing is drawn over it, and nothing is downloaded, re-hosted, cut or stripped of ads.
- **Not affiliated with YouTube.** FashionTube is independent of YouTube and Google.
