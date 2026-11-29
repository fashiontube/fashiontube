-- FashionTube D1 schema v5 (2026-11-09): the daily update runs in the Worker (src/ingest/ingest.ts), no local pipeline run needed.
-- Apply BEFORE deploying the ingest code. With INGEST_ENABLED=0 the cron returns before any query, but the admin
-- route (POST /admin/ingest) and an enabled cron need these tables:
--   wrangler d1 migrations apply DB --local | --remote
-- Every table here is written only by the Worker; pipeline/export_d1.py never touches them (its INSERT OR REPLACE on
-- channels would reset extra columns, hence ingest_channels instead of new channel columns).

-- When videos.list last returned this row (ISO 8601 UTC). NULL = written by the pipeline export (export_d1.py), fetch time unknown: those
-- are refreshed first. YouTube API Developer Policies: non-authorized API data must be refreshed or deleted within
-- 30 days; the cron refreshes the oldest ~1/INGEST_REFRESH_DAYS of the table per day.
ALTER TABLE videos ADD COLUMN fetched_at TEXT;
CREATE INDEX IF NOT EXISTS idx_videos_fetched ON videos(fetched_at, band_rank);

-- Per channel polling state: RSS rotation (every INGEST_ALL_HOURS, the top INGEST_PRIORITY_CHANNELS every
-- INGEST_PRIORITY_MINUTES), the API fallback when the feed fails, and the channels.list refresh.
CREATE TABLE IF NOT EXISTS ingest_channels (
  channel_id  TEXT PRIMARY KEY,
  rss_at      TEXT,                       -- last RSS attempt
  rss_ok_at   TEXT,                       -- last RSS success
  rss_fails   INTEGER NOT NULL DEFAULT 0, -- consecutive RSS failures
  list_at     TEXT,                       -- last playlistItems.list fallback (RSS down)
  api_at      TEXT,                       -- last channels.list refresh
  gone        INTEGER NOT NULL DEFAULT 0  -- 1: channels.list stopped returning it (not polled any more)
) WITHOUT ROWID;

-- Every video id the ingest has handled that is not (yet) a finished row in videos.
--   state label  fetched, waiting for its label (data = videos.list fields as JSON); attempts = model calls tried
--   state live   live/upcoming stream written to videos unlabeled; labeled once it ends (live re-check)
--   state skip   never listed: reason short | private | missing | not_embeddable | channel | selling | rel0 |
--                stale_upcoming | gone. Remembered so the RSS poll does not fetch it again.
-- Rows that reach videos as a labeled (or label-failed) row are deleted from here.
CREATE TABLE IF NOT EXISTS ingest_videos (
  video_id   TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  state      TEXT NOT NULL,
  reason     TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  data       TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_ingest_videos_state ON ingest_videos(state, updated_at);

-- Labels made in the Worker (same shape as the pipeline DB's labels table): prompt_version 'v2',
-- model 'workers-ai:deepseek-v4.1-flash'. Kept so site rows can be re-derived if export rules change.
CREATE TABLE IF NOT EXISTS labels (
  video_id       TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  model          TEXT,
  json           TEXT NOT NULL,
  in_tokens      INTEGER,
  out_tokens     INTEGER,
  created_at     TEXT,
  input_meta     TEXT,                    -- JSON: {ref, dropped}
  PRIMARY KEY (video_id, prompt_version)
) WITHOUT ROWID;

-- Names on ingested videos that have no entity page yet. export_d1.py --min-entity-count 2: a page needs 2 listed
-- videos. When a slug reaches 2 listed rows here, the page is created and every row moves to video_entities.
CREATE TABLE IF NOT EXISTS entity_pending (
  slug     TEXT NOT NULL,
  video_id TEXT NOT NULL,
  type     TEXT NOT NULL,
  name     TEXT NOT NULL,
  role     TEXT,
  listed   INTEGER NOT NULL,              -- 1 = the video is not channel-only (counts toward the page)
  at       TEXT NOT NULL,
  PRIMARY KEY (slug, video_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_entity_pending_video ON entity_pending(video_id);

-- Usage counters for the daily caps. day = YYYY-MM-DD: America/Los_Angeles for YouTube kinds (quota resets at
-- midnight PT: yt_units, yt_exhausted, refreshed, refresh_target), America/New_York for the rest (label_videos,
-- ai_in, ai_out, rss).
CREATE TABLE IF NOT EXISTS ingest_usage (
  day  TEXT NOT NULL,
  kind TEXT NOT NULL,
  n    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind)
) WITHOUT ROWID;
