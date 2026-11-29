-- FashionTube D1 schema v11 (2026-11-15): the channel's "why it is here" line in English.
-- English is the site's main language, and the line was only shown on the Chinese pages. pipeline/export_d1.py writes
-- why_en from the channel list's English reasons; every non-Chinese UI shows it.
--   wrangler d1 migrations apply DB --local | --remote

ALTER TABLE channels ADD COLUMN why_en TEXT;
