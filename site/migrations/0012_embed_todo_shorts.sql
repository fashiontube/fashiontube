-- FashionTube D1 schema v12 (2026-11-15): vectors for Shorts (src/ai/embed.ts, var AI_EMBED_SHORTS, Vectorize binding
-- VEC_SHORTS). The embedding job's Shorts to-do set: listed, labeled Shorts without a vector, walked per channel newest
-- first like idx_videos_embed_todo (0008) does for long videos; the status route (POST /admin/embed?n=0) counts it.
-- About 213k rows at first (every listed Short), shrinking as the backfill runs, then only new Shorts pass through it.
-- The two partial indexes are disjoint (is_short = 0 / = 1), so the long-video job keeps its plan.
--
-- !! Building it reads the whole videos table once: about 15-20 s on the live D1 (1.25M rows). D1 runs one query at a
-- time, so every page that is not edge-cached waits or fails meanwhile. Apply it on its own at a quiet hour (US night),
-- and before AI_EMBED_SHORTS is set to "1" (until then nothing uses it; embed.ts checks that it exists and leaves the
-- Shorts alone while it does not):
--   wrangler d1 migrations apply DB --local | --remote

CREATE INDEX IF NOT EXISTS idx_videos_embed_todo_shorts ON videos(channel_id, published_at DESC)
  WHERE embedded_at IS NULL AND is_short = 1 AND channel_only = 0 AND label_v IS NOT NULL;
