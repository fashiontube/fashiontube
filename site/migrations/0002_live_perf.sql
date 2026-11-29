-- FashionTube D1 schema v2 (2026-11-03): live streams + indexes for the curated home and /live.
-- Apply before importing seeds from the v2 exporter (it writes the three new columns):
--   wrangler d1 migrations apply DB --local | --remote

-- live | upcoming | archive | none (pipeline/export_d1.py live_status(); finished streams = archive)
ALTER TABLE videos ADD COLUMN live_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE videos ADD COLUMN scheduled_start TEXT;   -- liveStreamingDetails.scheduledStartTime (UTC ISO)
ALTER TABLE videos ADD COLUMN actual_start TEXT;      -- liveStreamingDetails.actualStartTime

-- /live and the home page's Live shelf: live now, upcoming by start time, recent stream archives
CREATE INDEX IF NOT EXISTS idx_videos_live ON videos(live_status, published_at DESC);
