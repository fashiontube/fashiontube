# Paid plans

fashiontube.org, the site the maintainers run, has optional paid plans. A plan gives more AI answers a day than the free allowance, and later the features built on them. Watching, search, Shorts, browsing and the agent access are free there for everyone and need no account; no plan changes that.

The paid plans are not part of this repository. The code here has no payment handling, no plans and no prices: it runs everything free.

A copy you run from this repository has:

- the whole library: watching, search by keyword and by meaning, Shorts, the 26 tiers, channel and name pages, guides;
- the fashion expert (Ask), within the daily limits you set in `site/wrangler.jsonc` (`AI_LIMIT_*` per visitor and for the whole site, `AI_DAILY_TOKEN_BUDGET`);
- the agent access (`/mcp`, `/api/v1`);
- free accounts, if you turn them on (`ACCOUNTS_OPEN`): sign-in by an emailed code, the lists kept across devices, export and deletion. A signed-in person gets the same AI allowance as a visitor, counted on their account and on their network.

If you charge for anything in your own copy, remember the YouTube API Services rules this project follows: watching in the embedded player, the videos and YouTube's data stay free, and no video is put behind anything but pressing play.
