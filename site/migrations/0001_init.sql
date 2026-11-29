-- FashionTube D1 schema v1.
-- Filled by pipeline/export_d1.py -> site/seed/*.sql (INSERT OR REPLACE, idempotent).

CREATE TABLE IF NOT EXISTS channels (
  channel_id    TEXT PRIMARY KEY,
  handle        TEXT COLLATE NOCASE,      -- '@watchfinder'
  name          TEXT,
  tier          TEXT,                     -- A..Z (docs/STANDARD.md)
  category      TEXT,
  language      TEXT,
  region        TEXT,
  gender        TEXT,                     -- w | m | u
  kind          TEXT,                     -- official | pro | creator-pro | creator
  band          TEXT,                     -- the list's band: featured | listed | reserve, or their Chinese names (pipeline/db.py BAND_EN)
  band_rank     INTEGER NOT NULL DEFAULT 3,  -- 0 featured, 1 listed, 2 reserve (for ORDER BY)
  score         INTEGER,
  subscribers   INTEGER,
  video_count   INTEGER,                  -- channel's YouTube video count
  site_videos   INTEGER NOT NULL DEFAULT 0, -- videos exported to the site
  api_thumbnail TEXT,
  why           TEXT                      -- one line, zh (why we trust it)
);
CREATE INDEX IF NOT EXISTS idx_channels_handle ON channels(handle);
CREATE INDEX IF NOT EXISTS idx_channels_tier ON channels(tier, band_rank, score DESC);
CREATE INDEX IF NOT EXISTS idx_channels_band ON channels(band_rank, score DESC);

CREATE TABLE IF NOT EXISTS videos (
  video_id          TEXT PRIMARY KEY,
  channel_id        TEXT NOT NULL,
  title             TEXT,
  description       TEXT,
  published_at      TEXT,                 -- ISO 8601 UTC
  duration_sec      INTEGER,
  view_count        INTEGER,
  has_caption       INTEGER,
  thumbnail         TEXT,
  -- denormalized from channels for cheap listing filters
  tier              TEXT,
  band_rank         INTEGER NOT NULL DEFAULT 3,
  -- flattened labels (NULL when not labeled yet)
  content_type      TEXT,
  is_commercial     INTEGER,
  fashion_relevance INTEGER,
  evergreen         INTEGER,
  quality           INTEGER,
  summary_en        TEXT,
  summary_zh        TEXT,
  -- subtitles available in R2 at subs/<video_id>/<lang>.json (comma list, original first)
  sub_langs         TEXT
);
CREATE INDEX IF NOT EXISTS idx_videos_channel_recent ON videos(channel_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_recent ON videos(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_band_recent ON videos(band_rank, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_tier_recent ON videos(tier, published_at DESC);

-- Standalone FTS5. rowid is a deterministic 63-bit hash of video_id (see export_d1.py),
-- so INSERT OR REPLACE re-imports are idempotent. CJK text is indexed one character per token
-- (spaces inserted by the exporter; the query side does the same), so substring search works.
CREATE VIRTUAL TABLE IF NOT EXISTS video_fts USING fts5(
  video_id UNINDEXED, title, description, summary_en, summary_zh,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS entities (
  slug  TEXT PRIMARY KEY,
  type  TEXT NOT NULL,                    -- house|designer|person|era|season|garment|technique|topic
  name  TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type, count DESC);

CREATE TABLE IF NOT EXISTS video_entities (
  slug     TEXT NOT NULL,
  video_id TEXT NOT NULL,
  PRIMARY KEY (slug, video_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_video_entities_video ON video_entities(video_id);

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
