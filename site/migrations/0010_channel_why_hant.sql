-- FashionTube D1 schema v10 (2026-11-15): the channel's "why it is here" line in Traditional Chinese.
-- channels.why is written in Simplified Chinese; zh-Hant readers were shown it as is. why_hant is the same line
-- converted offline (OpenCC s2twp, by pipeline/export_d1.py); nothing is converted at request time.
--   wrangler d1 migrations apply DB --local | --remote

ALTER TABLE channels ADD COLUMN why_hant TEXT;
