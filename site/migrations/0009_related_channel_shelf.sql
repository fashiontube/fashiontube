-- FashionTube D1 schema v9 (2026-11-13): the watch page's "same channel, same format" list.
-- related() asks for a channel's newest videos on one shelf. With only idx_videos_shelf(shelf, published_at) and
-- idx_videos_channel_recent(channel_id, published_at), SQLite walked the whole shelf newest first looking for the
-- channel: ~43k rows read and 250 ms per watch page, enough to overload D1 under a crawl (11-13).
-- With this index the same query reads at most LIMIT + 1 rows. Shorts and unshelved videos (shelf NULL) are not in it.
--   wrangler d1 migrations apply DB --local | --remote

CREATE INDEX IF NOT EXISTS idx_videos_channel_shelf ON videos(channel_id, shelf, published_at DESC) WHERE shelf IS NOT NULL;
