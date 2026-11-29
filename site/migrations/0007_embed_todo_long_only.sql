-- FashionTube D1 schema v7 (2026-11-12): keep Shorts out of the embedding to-do index.
-- Shorts (0006) are not embedded (src/ai/embed.ts selectTodo filters is_short = 0), but they arrive with
-- embedded_at NULL, so idx_videos_embed_todo (0003) would hold ~600k rows that never leave it: every embedding run
-- after the long-video backlog is done would walk them all. Rebuilt as a partial index on long videos only; the
-- selectTodo query already carries both terms, so it keeps the same plan.
-- Separate from 0006 on purpose: one more scan of the table, and the site works without it (apply before the
-- embedding cron is turned back on; AI_EMBED_DAILY_MAX is 0 since 11-10).
--   wrangler d1 migrations apply DB --local | --remote

DROP INDEX IF EXISTS idx_videos_embed_todo;
CREATE INDEX IF NOT EXISTS idx_videos_embed_todo ON videos(channel_id, published_at DESC) WHERE embedded_at IS NULL AND is_short = 0;
