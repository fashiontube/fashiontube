# FashionTube: notes for Claude Code sessions

FashionTube is a fashion video database for everyone who loves, studies or works in fashion, and the fashion expert built on it, live at https://fashiontube.org. An AI agent plugs it in through an MCP server (`/mcp`) or a JSON API (`/api/v1`), switched by `AGENT_ACCESS` (off on fashiontube.org since 2026-12-05, until YouTube's API compliance review approves it: then `/mcp` and `/api/v1` answer 404, `/agents` says the access is paused, and About, Terms and `llms.txt` leave it out).
These notes are for coding agents (and people) working in this repository. Start with `README.md`.

This repository is a snapshot of a private working repository, rebuilt for each version. A change made only here is overwritten by the next snapshot: it has to be applied in the working repository, which is what the maintainers do with a pull request (`CONTRIBUTING.md`).

## What runs where

| Part | Where |
|---|---|
| Site, D1 database, search, AI answers | Cloudflare Worker `fashiontube` (`site/`) |
| Daily update: new uploads found, labeled, listed, embedded | same Worker, cron every 5 min (`site/src/ingest/`) |
| 30-day refresh of stored YouTube data | same Worker, phase 6 of the daily update |
| Agent access: the MCP server, the JSON API, the `/agents` page | same Worker (`site/src/access/`; no language model runs on this side) |
| Accounts | same Worker, its own D1 database (`site/src/account/`) |
| Bulk labeling of the back catalog | `pipeline/label_batch.py` against a local SQLite database (not in git) |
| Channel list | `channels/channels-v3.jsonl`, with `channels-v3.md` (the same list as tables). It is built in the working repository; additions and corrections come in through issues and pull requests (`CONTRIBUTING.md`) |

Details: `site/README.md` (routes, AI, daily update, agent access, accounts, deploy), `docs/STANDARD.md` (which channels are in), `docs/LABELS-v2.md` and `docs/LABELS.md` (video labels), `docs/DESIGN.md`.

Each video goes pull -> label -> filter (not fashion, or selling) -> online.

## Rules that are not negotiable

- **D1 has little headroom.** It runs one query at a time and refuses every query for some seconds once a 10-second window used too much CPU and memory. A page that anyone can request must read few rows per request; data that is the same for everyone goes through `site/src/lib/kv-swr.ts`. After changing a page's queries, run `site/scripts/load-test.mjs --base <your deployment>` at a quiet hour (its default target is the live fashiontube.org; never point it at a site you do not run).
- **Never keep a promise across requests.** Module-level caches keep settled values only (`site/src/lib/isolate-cache.ts`).
- **No full-table scans on a live D1.** A COUNT or SUM over `videos` takes about 8 s, and every page that is not edge-cached waits or fails meanwhile. Run `EXPLAIN QUERY PLAN` first; only indexed queries against production. File imports (`wrangler d1 execute --file`) also make the database unavailable while they run: do large ones at a quiet hour.
- **YouTube API policies.** Ranking never uses YouTube view or like counts (Developer Policies III.E.4), and the agent access returns none (`site/src/access/shape.ts` builds every answer field by field); stored API data is refreshed or deleted within 30 days; Made For Kids videos are not tracked; watching, search and Shorts stay free and need no login.
- **What stays free.** A site built on the YouTube API must not charge for watching in the embedded player, must not put a video behind any action other than pressing play, and must not sell YouTube API data or access to it. So watching, search, Shorts, browsing and the agent access (`/mcp`, `/api/v1`, which return YouTube metadata) stay free and need no account.
- **Public text stays true of the code.** `README.md`, the `/agents` page (`site/src/access/page.tsx`), `site/public/llms.txt` and the About, Privacy and Terms pages say what FashionTube does; where they offer the agent access, the page follows `AGENT_ACCESS` (a `.noagents` wording of each string, `site/src/access/llms.ts` for `llms.txt`), so the switch alone turns it on or off everywhere. When a change alters a tool, a limit, what data the site handles, where it goes or how long it is kept, update them in the same change. Say only what works today; what is planned is written as planned.
- **Deploy order when a migration is involved:** migrate, then deploy, then import data.
- **A video is removed only after two videos.list replies agree it is gone** (`fetchVideos` in `site/src/ingest/ingest.ts`). Keep that.
- **Secrets** live in Worker secrets or environment variables, never in code, commits, logs or chat: `YOUTUBE_API_KEY`, `ADMIN_TOKEN`, `TURNSTILE_SECRET` (Worker); `CLOUDFLARE_API_TOKEN`, `FASHIONTUBE_ADMIN_TOKEN` (your shell).
- **Money.** No paid model calls by default (`label_videos.py` runs in mock mode unless given `--live`, `--sample` and `--max-usd`). Anything that adds to the Cloudflare bill: state the estimate first. Paid model calls keep a daily cap in code.
- **Production.** Deploys, remote migrations and remote imports change the live site. Ask the maintainer before the first one in a session, and never push without being asked.

## Commands

```bash
cd site && npm ci                                       # Node 22.13 or later
npx tsc --noEmit -p .                                   # type check
npm test                                                # every test suite; read the exit code before committing
npm run dev                                             # local only: no Cloudflare login, nothing remote, the AI layer answers from the offline mock
npx wrangler deploy                                     # production: the account and routes in wrangler.jsonc (fashiontube.org's own; a copy changes them first, README "Deploy your own")
npx wrangler d1 insights DB --timePeriod 1h --sort-by time --sort-type sum --json   # slow queries

# status of a deployment (cheap, indexed)
# BASE = your deployment, e.g. https://fashiontube.org; A = "Authorization: Bearer $FASHIONTUBE_ADMIN_TOKEN"
curl -s -X POST -H "$A" "$BASE/admin/ingest?status=1"   # daily update: units, labeled, queue, failing feeds
curl -s -X POST -H "$A" "$BASE/admin/embed?n=0"         # vectors (never add full=1 while the site is busy)
curl -s -X POST -H "$A" "$BASE/admin/ingest?dry=1"      # discovery only, spends nothing
curl -s -X POST -H "$A" "$BASE/admin/search-debug?q=…"  # vector scores and timings for one query
curl -s -X POST -H "$A" "$BASE/admin/agent-usage?days=7"  # agent access: calls per tool per day, what was asked and not found

# agent access, as a caller (no key)
curl -s "$BASE/api/v1/search?q=margiela+tabi&limit=3"   # one tool call, counted against the rate limits
curl -s -X POST "$BASE/mcp" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'   # lists the tools; not counted

```

Cost reference (measured November 2026): labeling a new long video on Workers AI costs about $0.00026; the daily update costs about $0.10 a day once the backlog is gone; vectors cost about $2 a month. The agent access uses no model tokens.

## Licences

<!-- LICENCE-STATEMENT: the only place this file states the licences. The data licence is LICENSE-DATA. -->
Code: MIT (`LICENSE`). The channel list and the standard (`channels/`, `docs/STANDARD.md`): CC BY 4.0 (`LICENSE-DATA`), which covers FashionTube's selection, tiers, scores and written reasons, not YouTube's data. The FashionTube name and logo (`site/public/brand/`, `site/public/favicon.*`) are not licensed under MIT or any other licence; a fork uses its own.
<!-- /LICENCE-STATEMENT -->
