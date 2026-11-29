-- FashionTube D1 schema v6 (2026-11-12): YouTube Shorts on the site (home Shorts row, /shorts player, channel
-- Shorts, search). Apply BEFORE deploying the Shorts code (every card query reads videos.is_short) and BEFORE
-- importing Shorts seeds (pipeline/export_d1.py --shorts-only):
--   wrangler d1 migrations apply DB --local | --remote
--
-- Shorts rows (is_short = 1) come only from export_d1.py: a Short with a v2s label, same listing rules as long
-- videos (com selling / rel 0 not exported; rel 1, nsfw -> channel_only = 1). They always have shelf = NULL and
-- live_status = 'none', so the long-video shelves and live queries never see them; every long-video feed, related
-- list, entity page and recommendation filters is_short = 0 (src/lib/db.ts feed() / LISTED()). channels.site_videos
-- and entities.count stay long-video counts. The daily ingest still skips new Shorts; its 30-day refresh keeps
-- Shorts rows fresh and removes gone ones without touching entity counts (src/ingest/ingest.ts).
-- bh_click_day.src gains 'shorts' (k = 'home': a card in the home Shorts row was opened; target = that Short).

-- Constant default: SQLite adds the column without rewriting the table (no rows written on the 988k existing rows).
ALTER TABLE videos ADD COLUMN is_short INTEGER NOT NULL DEFAULT 0;

-- Home Shorts row and the /shorts feed: listed Shorts, newest first. Partial, so the long-video rows are not in it
-- (created before any Short exists: one scan of the table, no index rows written).
CREATE INDEX IF NOT EXISTS idx_videos_shorts ON videos(published_at DESC) WHERE is_short = 1 AND channel_only = 0;

-- Channel page Shorts row / tab and the channel feed (/shorts/:id?c=UC…): every Short of one channel, newest first.
CREATE INDEX IF NOT EXISTS idx_videos_channel_shorts ON videos(channel_id, published_at DESC) WHERE is_short = 1;
