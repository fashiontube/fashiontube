-- FashionTube D1 schema v4 (2026-11-09): v2 labels on the site + anonymous behavior aggregates.
-- Apply before importing seeds from this exporter version (it writes the new columns):
--   wrangler d1 migrations apply DB --local | --remote

-- ------------------------------------------------------------------ v2 labels (pipeline/prompts/label_v2.md)
-- videos.content_type now holds the v2 format (fmt: runway, interview, red_carpet …; v1 'try-on' is exported as 'tryon').
-- videos.fashion_relevance = v2 rel (0–3, same scale as v1). videos.evergreen = v2 time mapped: timeless 3, seasonal 1, breaking 0.
ALTER TABLE videos ADD COLUMN label_v TEXT;                          -- 'v2' | 'v1' | NULL (not labeled yet)
ALTER TABLE videos ADD COLUMN channel_only INTEGER NOT NULL DEFAULT 0; -- 1: only on its channel page and in search
ALTER TABLE videos ADD COLUMN reup INTEGER NOT NULL DEFAULT 0;         -- 1: label says the channel re-uploads others' footage
ALTER TABLE videos ADD COLUMN cats TEXT;                               -- v2 cat[] as a comma list ('makeup,skincare')
ALTER TABLE videos ADD COLUMN shelf TEXT;                              -- home shelf (export_d1.py shelf_of()); NULL = none
ALTER TABLE videos ADD COLUMN facts TEXT;                              -- short "names" line for the AI (houses, designers, seasons …)
-- YouTube status.madeForKids (1/0; NULL = not known yet). Developer Policies III.E.4: tracking must be off for Made For
-- Kids videos, so watch statistics run only where this is 0. Filled once the pull pipeline stores the field.
ALTER TABLE videos ADD COLUMN mfk INTEGER;

-- home shelves and /s/:shelf: one index range per shelf, newest first (rows without a shelf are not indexed)
CREATE INDEX IF NOT EXISTS idx_videos_shelf ON videos(shelf, published_at DESC) WHERE shelf IS NOT NULL;

-- entity pages: every type a name was tagged as, and roles for people / credits ({"t":{"designer":40,"person":3},"r":{"stylist":12}})
ALTER TABLE entities ADD COLUMN facets TEXT;
-- per video: the type and role this name has in that video (watch page "In this video" groups)
ALTER TABLE video_entities ADD COLUMN type TEXT;
ALTER TABLE video_entities ADD COLUMN role TEXT;

-- ------------------------------------------------------------------ anonymous behavior (src/lib/behavior.ts)
-- Daily aggregates only: no IP, no cookie id, no per-person rows. Days are America/New_York.
-- One row per video per day. Segments are 30-second buckets of playback position (bucket i = [30i, 30i+30) s),
-- stored as JSON arrays of counts; a session adds 1 to a bucket at most once per kind.
CREATE TABLE IF NOT EXISTS bh_video_day (
  day       TEXT NOT NULL,              -- YYYY-MM-DD
  video_id  TEXT NOT NULL,
  plays     INTEGER NOT NULL DEFAULT 0, -- page views where playback ran ≥ 1 s
  watch_s   INTEGER NOT NULL DEFAULT 0, -- seconds of playback (our clock while the player state is PLAYING)
  ends      INTEGER NOT NULL DEFAULT 0, -- sessions where the player reported ENDED (watched to the end)
  seg_watch TEXT NOT NULL DEFAULT '[]', -- sessions that played part of bucket i
  seg_rewatch TEXT NOT NULL DEFAULT '[]', -- sessions that played bucket i again after seeking back
  seg_skip  TEXT NOT NULL DEFAULT '[]', -- sessions that jumped over bucket i with a forward seek
  PRIMARY KEY (day, video_id)
) WITHOUT ROWID;

-- clicks: search query -> clicked result, entity page -> clicked video, watch-page chip -> entity page
CREATE TABLE IF NOT EXISTS bh_click_day (
  day       TEXT NOT NULL,
  src       TEXT NOT NULL,              -- 'search' | 'entity' | 'chip'
  k         TEXT NOT NULL,              -- normalized query (search) or entity slug (entity, chip)
  target    TEXT NOT NULL,              -- clicked video id (search, entity) or source video id (chip)
  n         INTEGER NOT NULL DEFAULT 0, -- clicks
  pos_sum   INTEGER NOT NULL DEFAULT 0, -- sum of 1-based result positions (average = pos_sum / n)
  PRIMARY KEY (day, src, k, target)
) WITHOUT ROWID;
