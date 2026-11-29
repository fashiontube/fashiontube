"""Shared SQLite store for the FashionTube pipeline (channels → videos → subtitles → labels).

All pipeline scripts import this; the site export reads it. Stdlib only.
DB file: data/fashiontube.db (gitignored). Safe to call init_db() repeatedly.
"""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
DB_PATH = DATA / "fashiontube.db"
SUBS_DIR = DATA / "subs"          # data/subs/<video_id>/<lang>.json.gz
CHANNELS_JSONL = ROOT / "channels" / "channels-v3.jsonl"

SCHEMA = """
CREATE TABLE IF NOT EXISTS channels (
  channel_id TEXT PRIMARY KEY,
  handle TEXT, name TEXT, tier TEXT, category TEXT, language TEXT, region TEXT, gender TEXT,
  kind TEXT, fashion TEXT, subscribers INTEGER, video_count INTEGER, last_upload_days INTEGER,
  why TEXT, score INTEGER, band TEXT,
  uploads_playlist TEXT,                 -- 'UU' + channel_id[2:]
  api_title TEXT, api_subscribers INTEGER, api_video_count INTEGER, api_view_count INTEGER,
  api_country TEXT, api_thumbnail TEXT, api_fetched_at TEXT,
  pull_status TEXT NOT NULL DEFAULT 'pending',   -- pending | listing | listed | done | error
  pull_error TEXT, next_page_token TEXT, pulled_count INTEGER NOT NULL DEFAULT 0,
  listed_at TEXT,
  list_source TEXT,                      -- UULF | UULV | UU (which playlist the saved token belongs to)
  excluded INTEGER NOT NULL DEFAULT 0,   -- 1 = removed from the list after verification (see exclude_channels.py)
  excluded_reason TEXT
);
CREATE TABLE IF NOT EXISTS videos (
  video_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  title TEXT, description TEXT, published_at TEXT,
  duration_sec INTEGER, is_short INTEGER NOT NULL DEFAULT 0, is_live INTEGER NOT NULL DEFAULT 0,
  view_count INTEGER, like_count INTEGER, comment_count INTEGER,
  tags TEXT,                              -- JSON array
  category_id INTEGER, default_language TEXT, default_audio_language TEXT,
  has_caption INTEGER,                    -- contentDetails.caption == 'true'
  thumbnail TEXT, privacy TEXT, licensed INTEGER,
  detail_fetched INTEGER NOT NULL DEFAULT 0,  -- 0 from playlistItems only, 1 videos.list done
  fetched_at TEXT, updated_at TEXT,
  list_source TEXT,                       -- UULF | UULV | UU (Shorts duration rule applies to UU rows only)
  embeddable INTEGER,                     -- status.embeddable; site export drops 0
  live_broadcast TEXT,                    -- snippet.liveBroadcastContent: none | live | upcoming
  scheduled_start TEXT, actual_start TEXT -- liveStreamingDetails
);
CREATE INDEX IF NOT EXISTS idx_videos_channel ON videos(channel_id, published_at);
CREATE INDEX IF NOT EXISTS idx_videos_detail ON videos(detail_fetched);
CREATE TABLE IF NOT EXISTS subtitles (
  video_id TEXT NOT NULL, lang TEXT NOT NULL, is_auto INTEGER,
  path TEXT, n_lines INTEGER, chars INTEGER,
  status TEXT NOT NULL,                   -- ok | none | error
  error TEXT, fetched_at TEXT,
  kind TEXT,                              -- manual | asr | translated
  PRIMARY KEY (video_id, lang)
);
CREATE TABLE IF NOT EXISTS labels (
  video_id TEXT NOT NULL, prompt_version TEXT NOT NULL, model TEXT,
  json TEXT NOT NULL,                     -- full label object (docs/LABELS.md; v2: pipeline/prompts/label_v2.md)
  in_tokens INTEGER, out_tokens INTEGER, created_at TEXT,
  input_meta TEXT,                        -- JSON: subtitle lang, words used, calls, dropped values
  PRIMARY KEY (video_id, prompt_version)
);
CREATE TABLE IF NOT EXISTS label_errors (
  video_id TEXT NOT NULL, prompt_version TEXT NOT NULL, model TEXT, error TEXT, raw TEXT,
  in_tokens INTEGER, out_tokens INTEGER, created_at TEXT,
  PRIMARY KEY (video_id, prompt_version)
);
CREATE TABLE IF NOT EXISTS translations (
  video_id TEXT NOT NULL, lang TEXT NOT NULL, model TEXT, path TEXT, created_at TEXT,
  PRIMARY KEY (video_id, lang)
);
CREATE TABLE IF NOT EXISTS quota_log (
  day TEXT PRIMARY KEY,                   -- YYYY-MM-DD in America/Los_Angeles (YouTube resets at midnight PT)
  units INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0, note TEXT
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
"""

CHANNEL_FIELDS = ["handle", "name", "tier", "category", "language", "region", "gender", "kind",
                  "fashion", "subscribers", "videos", "last_upload_days", "why", "score", "band"]


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def connect(path: Path = DB_PATH) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(path, timeout=60)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.executescript(SCHEMA)
    return con


def init_db(path: Path = DB_PATH) -> sqlite3.Connection:
    return connect(path)


def seed_channels(con: sqlite3.Connection, jsonl: Path = CHANNELS_JSONL) -> int:
    """Upsert channels from channels-v3.jsonl. Keeps pull_status/progress for existing rows.

    Excluded rows are preserved: the excluded / excluded_reason columns (added by
    pipeline/exclude_channels.py) are never written here, and an excluded channel is no longer in
    channels-v3.jsonl at all, so re-seeding neither deletes it nor clears its exclusion.
    """
    n = 0
    with jsonl.open(encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            r = json.loads(line)
            cid = r.get("channel_id")
            if not cid:
                continue
            con.execute(
                """INSERT INTO channels (channel_id, handle, name, tier, category, language, region, gender,
                     kind, fashion, subscribers, video_count, last_upload_days, why, score, band, uploads_playlist)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(channel_id) DO UPDATE SET
                     handle=excluded.handle, name=excluded.name, tier=excluded.tier, category=excluded.category,
                     language=excluded.language, region=excluded.region, gender=excluded.gender, kind=excluded.kind,
                     fashion=excluded.fashion, subscribers=excluded.subscribers, video_count=excluded.video_count,
                     last_upload_days=excluded.last_upload_days, why=excluded.why, score=excluded.score, band=excluded.band,
                     uploads_playlist=excluded.uploads_playlist""",
                (cid, r.get("handle"), r.get("name"), r.get("tier"), r.get("category"), r.get("language"),
                 r.get("region"), r.get("gender"), r.get("kind"), r.get("fashion"), r.get("subscribers"),
                 r.get("videos"), r.get("last_upload_days"), r.get("why"), r.get("score"), r.get("band"),
                 "UU" + cid[2:] if cid.startswith("UC") else None),
            )
            n += 1
    con.commit()
    return n


# Bands. The maintainers' working list stores them in Chinese, the published list in English (the public build
# translates them with this table). Every script accepts both spellings: compare through band_rank() or band_spellings().
BAND_EN = {"主推": "featured", "收录": "listed", "候补": "reserve"}   # working list -> published list, best band first
BAND_ORDER = {zh: i for i, zh in enumerate(BAND_EN)}                  # the working list's spelling -> 0, 1, 2
BAND_RANK = {**BAND_ORDER, **{en: i for i, en in enumerate(BAND_EN.values())}}   # either spelling -> 0, 1, 2
BAND_ZH = {en: zh for zh, en in BAND_EN.items()}


def band_rank(band: str | None) -> int:
    """0 featured, 1 listed, 2 reserve, 3 anything else (either spelling)."""
    return BAND_RANK.get(band or "", 3)


def band_zh(band: str | None) -> str | None:
    """The working list's spelling of a band given in either spelling (other values unchanged)."""
    return BAND_ZH.get(band or "", band)


def band_spellings(band: str) -> list[str]:
    """Both spellings of a band, for `band IN (?, ?)`."""
    zh = band_zh(band)
    return [zh, BAND_EN[zh]] if zh in BAND_EN else [band]


def channel_priority_sql() -> str:
    """ORDER BY clause: featured first, then listed, then reserve (either spelling); higher score first."""
    case = " ".join(f"WHEN '{b}' THEN {r}" for b, r in BAND_RANK.items())
    return f"CASE band {case} ELSE 3 END, score DESC, subscribers DESC"


if __name__ == "__main__":
    c = init_db()
    print("seeded", seed_channels(c), "channels →", DB_PATH)
