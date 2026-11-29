-- FashionTube D1 schema v8 (2026-11-13): channel-only videos get no vectors.
-- channel_only = 1 rows (rel 1, nsfw, live chat/shopping: channel page and keyword search only) are dropped by every
-- vector consumer (agent, related, /search listedOnly), so embedding them only costs tokens and stored dimensions
-- (~126k of 988k long videos). src/ai/embed.ts selectTodo now carries channel_only = 0; the to-do index follows so
-- those rows do not sit in it forever. One scan of the table (0007 took 2.3 s remote).
--   wrangler d1 migrations apply DB --local | --remote

DROP INDEX IF EXISTS idx_videos_embed_todo;
CREATE INDEX IF NOT EXISTS idx_videos_embed_todo ON videos(channel_id, published_at DESC) WHERE embedded_at IS NULL AND is_short = 0 AND channel_only = 0;
