-- FashionTube D1 schema v13 (2026-11-21): plays per day, video and the viewer's interface language (src/lib/behavior.ts).
-- The site's most-watched videos are to be translated into the languages of the people who watch them, so each counted
-- play is also counted under the interface language the page was shown in (one of the 11 codes in src/i18n/langs.ts).
-- A daily total like bh_video_day (0004): no IP, no cookie id, no country, nothing per person. Same Made For Kids rule
-- and the same 13-month retention (pruneBehavior). A new empty table: no scan of existing rows.
--   wrangler d1 migrations apply DB --local | --remote

CREATE TABLE IF NOT EXISTS bh_video_lang_day (
  day       TEXT NOT NULL,              -- YYYY-MM-DD (America/New_York)
  video_id  TEXT NOT NULL,
  lang      TEXT NOT NULL,              -- interface language: en, zh-Hant, ja, ko, es, pt, de, fr, it, ar, zh
  plays     INTEGER NOT NULL DEFAULT 0, -- the same plays as bh_video_day.plays, split by language
  PRIMARY KEY (day, video_id, lang)
) WITHOUT ROWID;
