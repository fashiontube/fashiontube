-- local dev only: empty every table before re-seeding
DELETE FROM video_entities;
DELETE FROM entities;
DELETE FROM video_fts;
DELETE FROM videos;
DELETE FROM channels;
DELETE FROM meta;
