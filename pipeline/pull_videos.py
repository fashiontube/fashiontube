#!/usr/bin/env python3
"""pull_videos.py — pull every channel's video list from the YouTube Data API v3 into data/fashiontube.db.

Stdlib only. Resumable (Ctrl-C any time, rerun to continue) and quota-aware (10,000 units/day, resets 00:00 PT).
Only channels.list / playlistItems.list / videos.list are used (1 unit each). search.list is never called.

  Step 1  channels.list  (50 per call)  → channels.api_* + uploads_playlist
  Step 2  playlistItems.list on UULF<id> (long-form uploads, no Shorts); 404 → fall back to UU<id> + duration filter.
          next_page_token is saved after every page; pull_status pending → listing → listed.
  Step 3  videos.list (50 per call, batched across channels) → full video fields; detail_fetched=1;
          a channel whose videos are all detailed → pull_status done.

Usage
  python3 pipeline/pull_videos.py --status
  python3 pipeline/pull_videos.py --band featured --loop      # run until the featured band is done, sleeping across PT days
  python3 pipeline/pull_videos.py --loop                      # everything (featured → listed → reserve)
  python3 pipeline/pull_videos.py --channel UCxxxx [--channel UCyyyy]
  python3 pipeline/pull_videos.py --since-days 3              # incremental (daily cron): new uploads of done channels
  python3 pipeline/pull_videos.py --refresh-live              # re-check live/upcoming rows only (1 unit per 50), then exit
  python3 pipeline/pull_videos.py --shorts --loop             # Shorts pass: list UUSH<id> for every channel (is_short=1)

The API key is read only from $YOUTUBE_API_KEY and sent as the X-Goog-Api-Key header (never in a URL, log or error).
"""
from __future__ import annotations

import argparse
import gzip
import http.client
import json
import logging
import math
import os
import random
import re
import signal
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402

API = "https://www.googleapis.com/youtube/v3/"
PT = ZoneInfo("America/Los_Angeles")
LOG_PATH = db.DATA / "pull.log"
BATCH = 50
CAP_ITEMS = 20000                 # uploads playlists stop at ~20k items
MAX_HTTP_RETRIES = 6              # 429 / 5xx / rate-limit 403
MAX_NET_RETRIES = 10              # connection errors, timeouts, truncated bodies
EXHAUSTED_REASONS = {"quotaExceeded", "dailyLimitExceeded"}
RATE_REASONS = {"rateLimitExceeded", "userRateLimitExceeded"}
FATAL_REASONS = {"keyInvalid", "keyExpired", "accessNotConfigured", "ipRefererBlocked", "forbidden_key"}

log = logging.getLogger("pull")


# ───────────────────────── helpers ─────────────────────────

def setup_logging() -> None:
    log.setLevel(logging.INFO)
    fmt = logging.Formatter("%(asctime)s %(message)s", "%Y-%m-%d %H:%M:%S %Z")
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    for h in (logging.FileHandler(LOG_PATH, encoding="utf-8"), logging.StreamHandler(sys.stdout)):
        h.setFormatter(fmt)
        log.addHandler(h)


_KEY = ""


def redact(s: object) -> str:
    """Strip any key= parameter and the literal key value from text before it is logged or raised."""
    t = re.sub(r"(?i)\b(key=)[^&\s\"']+", r"\1***", str(s))
    if _KEY:
        t = t.replace(_KEY, "***")
    return t


def pt_day() -> str:
    return datetime.now(PT).strftime("%Y-%m-%d")


def chunks(seq, n):
    for i in range(0, len(seq), n):
        yield seq[i:i + n]


def to_int(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


_DUR = re.compile(r"^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$")


def parse_duration(s: str | None) -> int | None:
    """ISO 8601 duration (PT1H2M3S, P1DT2H, P0D) → seconds."""
    if not s:
        return None
    m = _DUR.match(s)
    if not m:
        return None
    w, d, h, mi, se = m.groups()
    return (int(w or 0) * 604800 + int(d or 0) * 86400 + int(h or 0) * 3600 + int(mi or 0) * 60
            + int(float(se or 0)))


def best_thumb(th: dict | None) -> str | None:
    th = th or {}
    for k in ("maxres", "standard", "high", "medium", "default"):
        if k in th and th[k].get("url"):
            return th[k]["url"]
    return None


def migrate(con: sqlite3.Connection) -> None:
    """Columns this script needs beyond db.SCHEMA. Adds only what is missing, so it is safe on every run."""
    want = {
        "channels": [("list_source", "TEXT"),        # playlist prefix being/been listed: UULF | UULV | UU
                     ("shorts_status", "TEXT"),      # --shorts pass: NULL | listing | done | empty | error
                     ("shorts_token", "TEXT"),       # UUSH next page token (resume)
                     ("shorts_count", "INTEGER")],   # UUSH items seen
        "videos": [("list_source", "TEXT"),          # where the row came from: UULF | UULV | UU
                   ("made_for_kids", "INTEGER"),     # status.madeForKids 1/0 (YouTube policy III.E.4: no tracking if 1)
                   ("embeddable", "INTEGER"),        # status.embeddable — the site plays via iframe
                   ("live_broadcast", "TEXT"),       # snippet.liveBroadcastContent: none | live | upcoming
                   ("scheduled_start", "TEXT"),      # liveStreamingDetails.scheduledStartTime (streams/premieres)
                   ("actual_start", "TEXT")],        # liveStreamingDetails.actualStartTime (set once it went live)
    }
    for table, cols in want.items():
        have = {r[1] for r in con.execute(f"PRAGMA table_info({table})")}
        for name, typ in cols:
            if name not in have:
                con.execute(f"ALTER TABLE {table} ADD COLUMN {name} {typ}")
    con.commit()


# ───────────────────────── API client ─────────────────────────

class QuotaExhausted(Exception):
    pass


class ApiError(Exception):
    def __init__(self, status: int, reason: str, message: str, endpoint: str):
        self.status, self.reason, self.endpoint = status, reason, endpoint
        super().__init__(redact(f"{endpoint}: HTTP {status} {reason}: {message}"))


class YouTube:
    def __init__(self, con: sqlite3.Connection, key: str, daily_cap: int):
        self.con, self.key, self.cap = con, key, daily_cap
        self.day = pt_day()
        self.run_units = 0

    # quota bookkeeping (shared through quota_log so several processes stay consistent)
    def usage(self, day: str | None = None):
        r = self.con.execute("SELECT units, calls, note FROM quota_log WHERE day=?", (day or pt_day(),)).fetchone()
        return (r["units"], r["calls"], r["note"]) if r else (0, 0, None)

    def exhausted(self) -> bool:
        units, _, note = self.usage()
        return units + 1 > self.cap or note == "exhausted"

    def _roll_day(self) -> None:
        d = pt_day()
        if d != self.day:
            u, c, _ = self.usage(self.day)
            log.info(f"quota day {self.day} PT closed: {u} units, {c} calls")
            self.day = d

    def _charge(self, units: int = 1) -> None:
        self._roll_day()
        self.con.execute(
            "INSERT INTO quota_log(day, units, calls) VALUES(?,?,1) "
            "ON CONFLICT(day) DO UPDATE SET units=units+excluded.units, calls=calls+1",
            (self.day, units))
        self.con.commit()
        self.run_units += units

    def _mark_exhausted(self) -> None:
        self.con.execute("INSERT INTO quota_log(day, note) VALUES(?, 'exhausted') "
                         "ON CONFLICT(day) DO UPDATE SET note='exhausted'", (pt_day(),))
        self.con.commit()

    @staticmethod
    def _sleep_backoff(attempt: int, cap: float = 300.0) -> float:
        d = min(cap, 2.0 * (2 ** attempt)) * random.uniform(0.5, 1.5)
        time.sleep(d)
        return d

    def get(self, endpoint: str, **params) -> dict:
        url = API + endpoint + "?" + urllib.parse.urlencode(params)   # no key in the URL
        headers = {"X-Goog-Api-Key": self.key, "Accept-Encoding": "gzip",
                   "User-Agent": "fashiontube-pull/1.0 (gzip)", "Accept": "application/json"}
        http_tries = net_tries = 0
        while True:
            if self.exhausted():
                raise QuotaExhausted()
            req = urllib.request.Request(url, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=40) as r:
                    body = r.read()
                    gz = (r.headers.get("Content-Encoding") or "").lower() == "gzip"
                self._charge()
                if gz:
                    body = gzip.decompress(body)
                return json.loads(body)
            except urllib.error.HTTPError as e:
                self._charge()
                try:
                    raw = e.read()
                    if (e.headers.get("Content-Encoding") or "").lower() == "gzip":
                        raw = gzip.decompress(raw)
                    err = json.loads(raw).get("error", {})
                except Exception:
                    err = {}
                errs = err.get("errors") or [{}]
                reason = errs[0].get("reason") or (err.get("status") or "")
                msg = err.get("message") or e.reason or ""
                code = e.code
                if code == 403 and reason in EXHAUSTED_REASONS:
                    self._mark_exhausted()
                    raise QuotaExhausted() from None
                if code == 429 or code >= 500 or (code == 403 and reason in RATE_REASONS):
                    if http_tries >= MAX_HTTP_RETRIES:
                        raise ApiError(code, reason, msg, endpoint) from None
                    d = self._sleep_backoff(http_tries)
                    http_tries += 1
                    log.info(redact(f"  {endpoint} HTTP {code} {reason}; retry {http_tries}/{MAX_HTTP_RETRIES} after {d:.0f}s"))
                    continue
                raise ApiError(code, reason, msg, endpoint) from None
            except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError, EOFError) as e:
                # network trouble, timeouts, truncated gzip/json; no HTTP response → not charged
                if net_tries >= MAX_NET_RETRIES:
                    raise ApiError(0, "network", type(e).__name__ + ": " + redact(e), endpoint) from None
                d = self._sleep_backoff(net_tries)
                net_tries += 1
                log.info(redact(f"  {endpoint} network error {type(e).__name__}; retry {net_tries}/{MAX_NET_RETRIES} after {d:.0f}s"))


# ───────────────────────── step 1: channels.list ─────────────────────────

def refresh_channels(yt: YouTube, con: sqlite3.Connection, ids: list[str]) -> None:
    for chunk in chunks(ids, BATCH):
        data = yt.get("channels", part="snippet,statistics,contentDetails", id=",".join(chunk))
        now = db.now_iso()
        seen = set()
        for it in data.get("items", []):
            cid = it["id"]
            seen.add(cid)
            sn, st, cd = it.get("snippet", {}), it.get("statistics", {}), it.get("contentDetails", {})
            uploads = (cd.get("relatedPlaylists") or {}).get("uploads") or ("UU" + cid[2:])
            con.execute(
                """UPDATE channels SET api_title=?, api_subscribers=?, api_video_count=?, api_view_count=?,
                     api_country=?, api_thumbnail=?, api_fetched_at=?, uploads_playlist=? WHERE channel_id=?""",
                (sn.get("title"), None if st.get("hiddenSubscriberCount") else to_int(st.get("subscriberCount")),
                 to_int(st.get("videoCount")), to_int(st.get("viewCount")), sn.get("country"),
                 best_thumb(sn.get("thumbnails")), now, uploads, cid))
            if uploads != "UU" + cid[2:]:
                log.info(f"  note: {cid} uploads playlist is {uploads} (expected UU{cid[2:]})")
        for cid in chunk:
            if cid not in seen:
                con.execute("UPDATE channels SET pull_status='error', pull_error='channelNotFound', api_fetched_at=? "
                            "WHERE channel_id=?", (now, cid))
                log.info(f"  channel {cid} not returned by channels.list → error channelNotFound")
        con.commit()


# ───────────────────────── step 3: videos.list ─────────────────────────

def pending_count(con: sqlite3.Connection) -> int:
    return con.execute("SELECT COUNT(*) FROM videos WHERE detail_fetched=0").fetchone()[0]


# liveStreamingDetails rides along in the same videos.list call (1 unit per call whatever the parts).
VIDEO_PARTS = "snippet,contentDetails,statistics,status,liveStreamingDetails"


def detail_batch(yt: YouTube, con: sqlite3.Connection) -> int:
    rows = con.execute("SELECT video_id, channel_id, list_source FROM videos WHERE detail_fetched=0 "
                       "ORDER BY rowid LIMIT ?", (BATCH,)).fetchall()
    if not rows:
        return 0
    data = yt.get("videos", part=VIDEO_PARTS, id=",".join(r["video_id"] for r in rows))
    apply_details(con, rows, data)
    return len(rows)


def apply_details(con: sqlite3.Connection, rows: list, data: dict) -> None:
    """Write one videos.list response into the rows it was asked for (missing ids → privacy 'missing')."""
    got = {it["id"]: it for it in data.get("items", [])}
    now = db.now_iso()
    for r in rows:
        it = got.get(r["video_id"])
        if not it:
            con.execute("UPDATE videos SET privacy='missing', title=NULL, description=NULL, tags=NULL, thumbnail=NULL, "
                        "view_count=NULL, like_count=NULL, comment_count=NULL, detail_fetched=1, fetched_at=?, updated_at=? "
                        "WHERE video_id=?", (now, now, r["video_id"]))
            continue
        sn, cd, st, ss = it.get("snippet", {}), it.get("contentDetails", {}), it.get("statistics", {}), it.get("status", {})
        lsd = it.get("liveStreamingDetails") or {}
        dur = parse_duration(cd.get("duration"))
        lbc = sn.get("liveBroadcastContent") or "none"
        live = 1 if (lbc != "none" or dur == 0) else 0
        short = 0
        if r["list_source"] == "UUSH" and not live:
            short = 1
        elif r["list_source"] == "UU" and dur and not live:
            text = ((sn.get("title") or "") + " " + (sn.get("description") or "")).lower()
            short = 1 if (dur <= 60 or (dur <= 180 and "#shorts" in text)) else 0
        con.execute(
            """UPDATE videos SET title=?, description=?, published_at=?, duration_sec=?, is_short=?, is_live=?,
                 view_count=?, like_count=?, comment_count=?, tags=?, category_id=?, default_language=?,
                 default_audio_language=?, has_caption=?, thumbnail=COALESCE(?, thumbnail), privacy=?, licensed=?,
                 embeddable=?, live_broadcast=?, scheduled_start=?, actual_start=?, made_for_kids=?,
                 detail_fetched=1, fetched_at=?, updated_at=? WHERE video_id=?""",
            (sn.get("title"), sn.get("description"), sn.get("publishedAt"), dur, short, live,
             to_int(st.get("viewCount")), to_int(st.get("likeCount")), to_int(st.get("commentCount")),
             json.dumps(sn.get("tags") or [], ensure_ascii=False), to_int(sn.get("categoryId")),
             sn.get("defaultLanguage"), sn.get("defaultAudioLanguage"),
             1 if cd.get("caption") == "true" else 0, best_thumb(sn.get("thumbnails")), ss.get("privacyStatus"),
             1 if cd.get("licensedContent") else 0,
             None if ss.get("embeddable") is None else (1 if ss.get("embeddable") else 0),
             lbc, lsd.get("scheduledStartTime"), lsd.get("actualStartTime"),
             None if ss.get("madeForKids") is None else (1 if ss.get("madeForKids") else 0),
             now, now, r["video_id"]))
    cids = sorted({r["channel_id"] for r in rows})
    con.executemany(
        """UPDATE channels SET pull_status='done' WHERE channel_id=? AND pull_status='listed'
             AND NOT EXISTS (SELECT 1 FROM videos v WHERE v.channel_id=channels.channel_id AND v.detail_fetched=0)""",
        [(c,) for c in cids])
    con.commit()


def refresh_live(yt: YouTube, con: sqlite3.Connection) -> int:
    """--refresh-live: re-run videos.list for rows that are (or were last seen) live/upcoming, 50 per call.
    Rows detailed before the live columns existed only have is_live=1, so they are included too.
    A stream that has ended comes back as liveBroadcastContent=none with a real duration → is_live 0 (archive)."""
    rows = con.execute(
        """SELECT video_id, channel_id, list_source FROM videos
           WHERE detail_fetched=1 AND (is_live=1 OR live_broadcast IN ('live','upcoming'))
             AND COALESCE(privacy, '') != 'missing'
           ORDER BY COALESCE(scheduled_start, published_at) DESC""").fetchall()
    calls = math.ceil(len(rows) / BATCH)
    log.info(f"refresh-live: {len(rows)} live/upcoming rows → {calls} videos.list calls ({calls} units)")
    done = 0
    for chunk in chunks(rows, BATCH):
        data = yt.get("videos", part=VIDEO_PARTS, id=",".join(r["video_id"] for r in chunk))
        apply_details(con, chunk, data)
        done += len(chunk)
    a = con.execute("""SELECT SUM(live_broadcast='live') l, SUM(live_broadcast='upcoming') u,
                         SUM(is_live=1 AND COALESCE(privacy,'') != 'missing') still FROM videos""").fetchone()
    log.info(f"refresh-live: refreshed {done} rows | now live {a['l'] or 0} | upcoming {a['u'] or 0} | "
             f"still flagged is_live {a['still'] or 0} (the rest ended → archive, or were removed)")
    return done


def refresh_stale(yt: YouTube, con: sqlite3.Connection, days: int) -> int:
    """--refresh-stale DAYS: YouTube API Developer Policies III.E.4 — stored API data must be refreshed or deleted
    within 30 calendar days. Re-run videos.list (50 per unit) on rows fetched more than DAYS ago or still missing
    made_for_kids, oldest first; deleted/private videos come back missing and their stored data is cleared.
    Channels are refreshed the same way (channels.list, 50 per unit). Stops at the daily cap (QuotaExhausted)."""
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%S")
    chans = [r[0] for r in con.execute(
        "SELECT channel_id FROM channels WHERE COALESCE(excluded,0)=0 AND (api_fetched_at IS NULL OR api_fetched_at < ?)",
        (cutoff,))]
    if chans:
        log.info(f"refresh-stale: {len(chans)} channels older than {days} days")
        refresh_channels(yt, con, chans)
    done = 0
    while True:   # one table scan per 5,000 due rows, then videos.list in chunks of 50
        due = con.execute(
            """SELECT video_id, channel_id, list_source FROM videos
               WHERE detail_fetched=1 AND COALESCE(privacy,'') != 'missing'
                 AND (fetched_at IS NULL OR fetched_at < ? OR made_for_kids IS NULL)
               ORDER BY fetched_at LIMIT 5000""", (cutoff,)).fetchall()
        if not due:
            break
        for rows in chunks(due, BATCH):
            data = yt.get("videos", part=VIDEO_PARTS, id=",".join(r["video_id"] for r in rows))
            apply_details(con, rows, data)
            done += len(rows)
        log.info(f"refresh-stale: {done:,} videos refreshed this run")
    left = con.execute("""SELECT COUNT(*) FROM videos WHERE detail_fetched=1 AND COALESCE(privacy,'') != 'missing'
                          AND (fetched_at IS NULL OR fetched_at < ? OR made_for_kids IS NULL)""", (cutoff,)).fetchone()[0]
    log.info(f"refresh-stale: refreshed {done:,} videos; {left:,} still due")
    return done


def detail_full_batches(yt: YouTube, con: sqlite3.Connection) -> None:
    while pending_count(con) >= BATCH:
        detail_batch(yt, con)


def detail_all(yt: YouTube, con: sqlite3.Connection) -> None:
    while detail_batch(yt, con):
        pass


# ───────────────────────── step 2: playlistItems.list ─────────────────────────

def insert_items(con: sqlite3.Connection, cid: str, source: str, items: list[dict]) -> tuple[int, int]:
    """Insert minimal rows (detail_fetched=0). Returns (new rows, items already in the DB)."""
    now = db.now_iso()
    new = known = 0
    for it in items:
        sn, cd = it.get("snippet", {}), it.get("contentDetails", {})
        vid = cd.get("videoId") or (sn.get("resourceId") or {}).get("videoId")
        if not vid:
            continue
        cur = con.execute(
            """INSERT INTO videos (video_id, channel_id, title, description, published_at, thumbnail,
                 detail_fetched, list_source, fetched_at, updated_at)
               VALUES (?,?,?,?,?,?,0,?,?,?) ON CONFLICT(video_id) DO NOTHING""",
            (vid, cid, sn.get("title"), sn.get("description"), cd.get("videoPublishedAt") or sn.get("publishedAt"),
             best_thumb(sn.get("thumbnails")), source, now, now))
        if cur.rowcount == 1:
            new += 1
        else:
            known += 1
            if source == "UUSH":      # already listed via UU (duration heuristic): YouTube says it is a Short
                con.execute("UPDATE videos SET is_short=1 WHERE video_id=? AND is_short=0", (vid,))
    return new, known


def sources_for(ch: sqlite3.Row, live_tab: bool) -> list[str]:
    if ch["list_source"] == "UU":
        return ["UU"]
    return ["UULF", "UULV"] if live_tab else ["UULF"]


def finish_listing(con: sqlite3.Connection, cid: str, pulled: int, err: str | None = None) -> None:
    cap = "cap20000" if pulled >= CAP_ITEMS - 50 else None
    con.execute("""UPDATE channels SET pull_status='listed', next_page_token=NULL, pulled_count=?, listed_at=?,
                     pull_error=? WHERE channel_id=?""", (pulled, db.now_iso(), err or cap, cid))
    con.execute("""UPDATE channels SET pull_status='done' WHERE channel_id=? AND NOT EXISTS
                     (SELECT 1 FROM videos v WHERE v.channel_id=? AND v.detail_fetched=0)""", (cid, cid))


def list_channel(yt: YouTube, con: sqlite3.Connection, cid: str, live_tab: bool) -> str:
    """List one channel to the end (resuming from its saved page token). Returns the final pull_status."""
    ch = con.execute("SELECT * FROM channels WHERE channel_id=?", (cid,)).fetchone()
    if ch is None or ch["pull_status"] not in ("pending", "listing"):
        return ch["pull_status"] if ch else "missing"
    name, band = ch["name"] or ch["api_title"] or cid, ch["band"] or "-"
    api_count = ch["api_video_count"]
    if ch["pull_status"] == "pending" or not ch["list_source"]:
        source, token, pulled = "UULF", None, 0
        con.execute("""UPDATE channels SET pull_status='listing', list_source='UULF', next_page_token=NULL,
                         pulled_count=0, pull_error=NULL WHERE channel_id=?""", (cid,))
        con.commit()
        resumed = ""
    else:
        source, token, pulled = ch["list_source"], ch["next_page_token"], ch["pulled_count"] or 0
        resumed = f" (resumed {source} at item {pulled})" if token or source != "UULF" else ""
    pages = new_total = 0
    per_source: dict[str, int] = {}
    bad_token_retry = False
    while True:
        params = {"part": "snippet,contentDetails", "playlistId": source + cid[2:], "maxResults": BATCH}
        if token:
            params["pageToken"] = token
        try:
            data = yt.get("playlistItems", **params)
        except ApiError as e:
            if e.status == 404:
                if source == "UULF":
                    if (api_count or 0) > 0:
                        log.info(f"  {name}: UULF 404 ({e.reason}) with {api_count} videos → fall back to UU + duration filter")
                        source, token = "UU", None
                        con.execute("UPDATE channels SET list_source='UU', next_page_token=NULL WHERE channel_id=?", (cid,))
                        con.commit()
                        continue
                    if live_tab:          # no long-form uploads; still check the live tab
                        source, token = "UULV", None
                        con.execute("UPDATE channels SET list_source='UULV', next_page_token=NULL WHERE channel_id=?", (cid,))
                        con.commit()
                        continue
                    finish_listing(con, cid, pulled, "empty")
                    con.commit()
                    log.info(f"{name} [{band}] no uploads (UULF 404, api videos {api_count}) → done")
                    return "done"
                if source == "UULV":      # no live streams: normal
                    break
                con.execute("UPDATE channels SET pull_status='error', pull_error=? WHERE channel_id=?",
                            (f"{source} 404 {e.reason}", cid))
                con.commit()
                log.info(f"{name} [{band}] ERROR {source} 404 {e.reason}")
                return "error"
            if e.status == 400 and e.reason == "invalidPageToken" and not bad_token_retry:
                bad_token_retry = True
                log.info(f"  {name}: page token rejected, restarting {source} from page 1 (duplicates are ignored)")
                token = None
                continue
            if e.status in (400, 403) and e.reason not in FATAL_REASONS:
                con.execute("UPDATE channels SET pull_status='error', pull_error=? WHERE channel_id=?",
                            (f"{source} {e.status} {e.reason}", cid))
                con.commit()
                log.info(f"{name} [{band}] ERROR {source} {e.status} {e.reason}")
                return "error"
            raise
        items = data.get("items", [])
        new, _known = insert_items(con, cid, source, items)
        pages += 1
        new_total += new
        pulled += len(items)
        per_source[source] = per_source.get(source, 0) + len(items)
        token = data.get("nextPageToken")
        if token:
            con.execute("UPDATE channels SET next_page_token=?, pulled_count=? WHERE channel_id=?", (token, pulled, cid))
            con.commit()
            detail_full_batches(yt, con)
            continue
        # this source is exhausted → next source or finished
        srcs = sources_for(ch, live_tab) if source != "UU" else ["UU"]
        nxt = srcs[srcs.index(source) + 1] if source in srcs and srcs.index(source) + 1 < len(srcs) else None
        if nxt:
            source = nxt
            con.execute("UPDATE channels SET list_source=?, next_page_token=NULL, pulled_count=? WHERE channel_id=?",
                        (nxt, pulled, cid))
            con.commit()
            continue
        break
    finish_listing(con, cid, pulled)
    con.commit()
    src_s = " ".join(f"{k}={v}" for k, v in per_source.items()) or source
    log.info(f"{name} [{band}/{ch['tier']}] pages={pages} items={src_s} new={new_total} "
             f"total={pulled} api_videos={api_count}{resumed}")
    detail_full_batches(yt, con)
    return "listed"


def list_incremental(yt: YouTube, con: sqlite3.Connection, cid: str, since_days: int, live_tab: bool) -> None:
    """For done channels: read the newest pages until a known video_id or one older than since_days."""
    ch = con.execute("SELECT * FROM channels WHERE channel_id=?", (cid,)).fetchone()
    if ch is None or ch["pull_status"] != "done":
        return
    cutoff = (datetime.now(timezone.utc) - timedelta(days=since_days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    name, band = ch["name"] or cid, ch["band"] or "-"
    pages = new_total = 0
    for source in sources_for(ch, live_tab):
        token = None
        while True:
            params = {"part": "snippet,contentDetails", "playlistId": source + cid[2:], "maxResults": BATCH}
            if token:
                params["pageToken"] = token
            try:
                data = yt.get("playlistItems", **params)
            except ApiError as e:
                if e.status == 404:
                    break
                if e.status in (400, 403) and e.reason not in FATAL_REASONS:
                    log.info(f"  {name}: incremental {source} {e.status} {e.reason} (skipped)")
                    break
                raise
            items = data.get("items", [])
            new, known = insert_items(con, cid, source, items)
            pages += 1
            new_total += new
            old = any(((it.get("contentDetails") or {}).get("videoPublishedAt") or "9") < cutoff for it in items)
            con.execute("UPDATE channels SET pulled_count=pulled_count+? WHERE channel_id=?", (new, cid))
            con.commit()
            token = data.get("nextPageToken")
            if known or old or not token:
                break
    if new_total:
        log.info(f"{name} [{band}] incremental pages={pages} new={new_total}")
    detail_full_batches(yt, con)


# ───────────────────────── Shorts pass (UUSH) ─────────────────────────

def list_shorts(yt: YouTube, con: sqlite3.Connection, cid: str) -> str:
    """List one channel's UUSH (Shorts) playlist to the end, resuming from shorts_token. Returns shorts_status."""
    ch = con.execute("SELECT * FROM channels WHERE channel_id=?", (cid,)).fetchone()
    if ch is None or ch["shorts_status"] in ("done", "empty"):
        return ch["shorts_status"] if ch else "missing"
    name, band = ch["name"] or ch["api_title"] or cid, ch["band"] or "-"
    token, seen = (ch["shorts_token"], ch["shorts_count"] or 0) if ch["shorts_status"] == "listing" else (None, 0)
    con.execute("UPDATE channels SET shorts_status='listing' WHERE channel_id=?", (cid,))
    con.commit()
    pages = new_total = 0
    bad_token_retry = False
    while True:
        params = {"part": "snippet,contentDetails", "playlistId": "UUSH" + cid[2:], "maxResults": BATCH}
        if token:
            params["pageToken"] = token
        try:
            data = yt.get("playlistItems", **params)
        except ApiError as e:
            if e.status == 404:       # no Shorts on this channel
                st = "empty" if seen == 0 else "done"
                con.execute("UPDATE channels SET shorts_status=?, shorts_token=NULL, shorts_count=? WHERE channel_id=?",
                            (st, seen, cid))
                con.commit()
                return st
            if e.status == 400 and e.reason == "invalidPageToken" and not bad_token_retry:
                bad_token_retry, token = True, None
                continue
            if e.status in (400, 403) and e.reason not in FATAL_REASONS:
                con.execute("UPDATE channels SET shorts_status='error', pull_error=? WHERE channel_id=?",
                            (f"UUSH {e.status} {e.reason}", cid))
                con.commit()
                log.info(f"{name} [{band}] shorts ERROR {e.status} {e.reason}")
                return "error"
            raise
        items = data.get("items", [])
        new, _ = insert_items(con, cid, "UUSH", items)
        pages += 1
        new_total += new
        seen += len(items)
        token = data.get("nextPageToken")
        con.execute("UPDATE channels SET shorts_token=?, shorts_count=? WHERE channel_id=?", (token, seen, cid))
        con.commit()
        detail_full_batches(yt, con)
        if not token:
            break
    st = "done" if seen else "empty"
    con.execute("UPDATE channels SET shorts_status=?, shorts_token=NULL WHERE channel_id=?", (st, cid))
    con.commit()
    log.info(f"{name} [{band}/{ch['tier']}] shorts pages={pages} items={seen} new={new_total} api_videos={ch['api_video_count']}")
    return st


def run_shorts_pass(yt: YouTube, con: sqlite3.Connection, args) -> int:
    q = ("SELECT channel_id FROM channels WHERE COALESCE(excluded,0)=0 "
         "AND COALESCE(shorts_status,'') NOT IN ('done','empty','error')")
    p: list = []
    if args.channel:
        q += f" AND channel_id IN ({','.join('?' * len(args.channel))})"
        p += args.channel
    if args.band:
        q += " AND band IN (?, ?)"
        p += db.band_spellings(args.band)
    q += " ORDER BY " + db.channel_priority_sql()
    if args.limit_channels:
        q += " LIMIT ?"
        p.append(args.limit_channels)
    ids = [r[0] for r in con.execute(q, p)]
    errors_in_a_row = 0
    for cid in ids:
        errors_in_a_row = errors_in_a_row + 1 if list_shorts(yt, con, cid) == "error" else 0
        if errors_in_a_row >= 15:
            raise ApiError(0, "tooManyChannelErrors", "15 channels in a row failed (shorts); check pull.log", "playlistItems")
    detail_all(yt, con)
    return len(ids)


# ───────────────────────── orchestration ─────────────────────────

def select_ids(con: sqlite3.Connection, args) -> list[str]:
    statuses = ["pending", "listing"] + (["done"] if args.since_days is not None else [])
    q = f"SELECT channel_id FROM channels WHERE pull_status IN ({','.join('?' * len(statuses))})"
    p: list = list(statuses)
    if args.channel:
        q += f" AND channel_id IN ({','.join('?' * len(args.channel))})"
        p += args.channel
    if args.band:
        q += " AND band IN (?, ?)"
        p += db.band_spellings(args.band)
    q += " ORDER BY " + db.channel_priority_sql()
    if args.limit_channels:
        q += " LIMIT ?"
        p.append(args.limit_channels)
    return [r[0] for r in con.execute(q, p)]


def run_pass(yt: YouTube, con: sqlite3.Connection, args) -> int:
    ids = select_ids(con, args)
    if not ids:
        detail_all(yt, con)
        return 0
    stale = (datetime.now(timezone.utc) - timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    need = [r[0] for r in con.execute(
        f"SELECT channel_id FROM channels WHERE channel_id IN ({','.join('?' * len(ids))}) "
        f"AND (api_fetched_at IS NULL {'OR api_fetched_at < ?' if args.since_days is not None else ''})",
        ids + ([stale] if args.since_days is not None else []))]
    if need:
        log.info(f"channels.list: refreshing {len(need)} channels ({math.ceil(len(need) / BATCH)} calls)")
        order = {c: i for i, c in enumerate(ids)}
        refresh_channels(yt, con, sorted(need, key=order.get))
    errors_in_a_row = 0
    for cid in ids:
        st = con.execute("SELECT pull_status FROM channels WHERE channel_id=?", (cid,)).fetchone()[0]
        if st == "done" and args.since_days is not None:
            list_incremental(yt, con, cid, args.since_days, args.live_tab)
            continue
        errors_in_a_row = errors_in_a_row + 1 if list_channel(yt, con, cid, args.live_tab) == "error" else 0
        if errors_in_a_row >= 15:     # something systemic (key/API change) — stop instead of marking everything
            raise ApiError(0, "tooManyChannelErrors", "15 channels in a row failed; check pull.log", "playlistItems")
    detail_all(yt, con)
    return len(ids)


def sleep_until_next_pt_day(yt: YouTube) -> None:
    now = datetime.now(PT)
    target = datetime.combine(now.date() + timedelta(days=1), datetime.min.time(), PT) + timedelta(minutes=2)
    et = target.astimezone(ZoneInfo("America/New_York"))
    log.info(f"daily cap reached; sleeping until {target:%Y-%m-%d %H:%M} PT ({et:%H:%M} ET)")
    while True:                      # short naps survive laptop sleep / clock changes
        left = (target - datetime.now(PT)).total_seconds()
        if left <= 0:
            break
        time.sleep(min(left, 300))
    yt._roll_day()


def print_status(con: sqlite3.Connection, cap: int, live_tab: bool = True) -> None:
    c = con.execute("""SELECT COUNT(*) n,
          SUM(pull_status='done') done, SUM(pull_status='listed') listed, SUM(pull_status='listing') listing,
          SUM(pull_status='pending') pending, SUM(pull_status='error') error FROM channels""").fetchone()
    print(f"channels  total {c['n']} | done {c['done'] or 0} | listed {c['listed'] or 0} | listing {c['listing'] or 0}"
          f" | pending {c['pending'] or 0} | error {c['error'] or 0}")
    for r in con.execute(f"""SELECT band, COUNT(*) n, SUM(pull_status='done') d FROM channels GROUP BY band
                             ORDER BY {db.channel_priority_sql().split(',')[0]}"""):
        print(f"  {r['band']}: done {r['d'] or 0}/{r['n']}")
    v = con.execute("""SELECT COUNT(*) n, SUM(detail_fetched) d, SUM(is_short) s, SUM(is_live) l,
          SUM(privacy='missing') m, SUM(embeddable=0) ne FROM videos""").fetchone()
    print(f"videos    total {v['n']} | detailed {v['d'] or 0} | pending detail {v['n'] - (v['d'] or 0)}"
          f" | shorts {v['s'] or 0} | live/upcoming {v['l'] or 0} | missing {v['m'] or 0} | not embeddable {v['ne'] or 0}")
    lv = con.execute("""SELECT SUM(live_broadcast='live') l, SUM(live_broadcast='upcoming') u,
          SUM(is_live=1 AND live_broadcast IS NULL) unk, SUM(list_source='UULV' AND is_live=0) arc FROM videos""").fetchone()
    print(f"live      now {lv['l'] or 0} | upcoming {lv['u'] or 0} | is_live without status {lv['unk'] or 0}"
          f" (run --refresh-live) | stream archives (UULV) {lv['arc'] or 0}")
    sh = con.execute("""SELECT SUM(shorts_status='done') d, SUM(shorts_status='empty') e, SUM(shorts_status='error') x,
          SUM(COALESCE(shorts_status,'') IN ('','listing')) todo FROM channels WHERE COALESCE(excluded,0)=0""").fetchone()
    sv = con.execute("SELECT COUNT(*) n, SUM(detail_fetched=0) p FROM videos WHERE list_source='UUSH'").fetchone()
    print(f"shorts    channels done {sh['d'] or 0} | empty {sh['e'] or 0} | error {sh['x'] or 0} | to do {sh['todo'] or 0}"
          f" | UUSH videos {sv['n'] or 0} (pending detail {sv['p'] or 0})")
    day = pt_day()
    q = con.execute("SELECT units, calls, note FROM quota_log WHERE day=?", (day,)).fetchone()
    u, calls, note = (q["units"], q["calls"], q["note"]) if q else (0, 0, None)
    print(f"quota     today {day} PT: {u}/{cap} units, {calls} calls{' (EXHAUSTED)' if note == 'exhausted' else ''}")
    # remaining estimate. keep = share of api videoCount that the listing actually yields (UULF drops Shorts).
    k = con.execute("""SELECT SUM(pulled_count) p, SUM(api_video_count) a, COUNT(*) n FROM channels
                       WHERE pull_status IN ('listed','done') AND api_video_count > 0""").fetchone()
    keep = (k["p"] / k["a"]) if k["n"] and k["n"] >= 5 and k["a"] else 1.0
    list_units = rem_videos = raw_rem = 0
    for r in con.execute("""SELECT COALESCE(api_video_count, video_count, 0) expct, pulled_count FROM channels
                            WHERE pull_status IN ('pending','listing')"""):
        raw = max(r["expct"] - (r["pulled_count"] or 0), 0)
        rem = max(r["expct"] * keep - (r["pulled_count"] or 0), 0)
        raw_rem += raw
        rem_videos += rem
        list_units += max(1, math.ceil(rem / BATCH)) + (1 if live_tab else 0)   # + one UULV call
    pend = v["n"] - (v["d"] or 0)
    detail_units = math.ceil((rem_videos + pend) / BATCH)
    total = list_units + detail_units
    print(f"estimate  remaining ≈ {int(rem_videos):,} videos to list (keep ratio {keep:.2f}"
          f"{' measured on ' + str(k['n']) + ' channels' if keep != 1.0 else ', unmeasured'}) + {pend:,} to detail")
    print(f"          ≈ {list_units:,} list + {detail_units:,} detail = {total:,} units ≈ {total / 9800:.1f} days at 9800/day"
          f"  (simple: {raw_rem:,}/50×2 = {math.ceil(raw_rem / 50 * 2):,} units)")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Pull FashionTube video lists from the YouTube Data API (quota-aware, resumable).")
    ap.add_argument("--status", action="store_true", help="print progress and quota (no API calls)")
    ap.add_argument("--loop", action="store_true", help="when the daily cap is hit, sleep until 00:02 PT and continue")
    ap.add_argument("--once", action="store_true", help="(default) exit when the daily cap is hit")
    ap.add_argument("--daily-cap", type=int, default=9800)
    ap.add_argument("--band", choices=list(db.BAND_RANK), metavar="{featured,listed,reserve}",
                    help="only channels in this band (the working list's Chinese names are accepted too)")
    ap.add_argument("--channel", action="append", help="UC… channel id (repeatable or comma-separated)")
    ap.add_argument("--limit-channels", type=int)
    ap.add_argument("--since-days", type=int, help="incremental mode for done channels (daily cron)")
    ap.add_argument("--live-tab", action=argparse.BooleanOptionalAction, default=True,
                    help="also list UULV (archived live streams, e.g. runway livestreams); --no-live-tab to skip")
    ap.add_argument("--retry-errors", action="store_true", help="reset selected channels in error back to pending")
    ap.add_argument("--refresh-stale", type=int, metavar="DAYS",
                    help="re-fetch videos/channels fetched more than DAYS ago or missing made_for_kids (30-day policy); "
                         "with --loop keeps going across PT days")
    ap.add_argument("--shorts", action="store_true",
                    help="Shorts pass: list UUSH<id> (YouTube's Shorts playlist) for every non-excluded channel, "
                         "then videos.list; rows get list_source=UUSH, is_short=1. Resumable, quota-aware like the main pass")
    ap.add_argument("--refresh-live", action="store_true",
                    help="only re-run videos.list for live/upcoming rows (is_live=1 or live_broadcast live|upcoming), "
                         "50 per call, then exit; safe to run beside a --loop puller")
    args = ap.parse_args(argv)
    if args.channel:
        args.channel = [c.strip() for s in args.channel for c in s.split(",") if c.strip()]

    con = db.connect()
    migrate(con)
    if args.status:
        print_status(con, args.daily_cap)
        return 0

    global _KEY
    _KEY = os.environ.get("YOUTUBE_API_KEY", "").strip()
    if not _KEY:
        print("YOUTUBE_API_KEY is not set", file=sys.stderr)
        return 2
    setup_logging()
    def _term(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, _term)

    if args.retry_errors:
        q = "UPDATE channels SET pull_status='pending', pull_error=NULL, next_page_token=NULL, list_source=NULL WHERE pull_status='error'"
        p: list = []
        if args.channel:
            q += f" AND channel_id IN ({','.join('?' * len(args.channel))})"
            p += args.channel
        if args.band:
            q += " AND band=?"
            p.append(args.band)
        n = con.execute(q, p).rowcount
        con.commit()
        log.info(f"reset {n} error channels to pending")
    if args.refresh_live:
        yt = YouTube(con, _KEY, args.daily_cap)
        try:
            refresh_live(yt, con)
        except QuotaExhausted:
            log.info(f"refresh-live: daily cap {args.daily_cap} reached; rerun after 00:00 PT ({yt.run_units} units used)")
        except KeyboardInterrupt:
            log.info(f"refresh-live interrupted; {yt.run_units} units used (batches already written are kept)")
            return 130
        except ApiError as e:
            log.info(f"FATAL {e}")
            return 1
        return 0
    if args.since_days is not None:
        # re-check recent live/upcoming rows (old zero-duration streams stay as they are)
        con.execute("UPDATE videos SET detail_fetched=0 WHERE is_live=1 AND detail_fetched=1 "
                    "AND (published_at IS NULL OR published_at >= date('now','-60 days'))")
        con.commit()

    yt = YouTube(con, _KEY, args.daily_cap)
    sel = " ".join(f"{k}={v}" for k, v in vars(args).items() if v not in (None, False) and k != "status")
    u0 = yt.usage()[0]
    log.info(f"start: {sel or 'all channels'} | today {yt.day} PT used {u0}/{args.daily_cap}")
    try:
        while True:
            try:
                if args.refresh_stale is not None:
                    n = refresh_stale(yt, con, args.refresh_stale)
                else:
                    n = run_shorts_pass(yt, con, args) if args.shorts else run_pass(yt, con, args)
                log.info(f"finished: {n} channels in selection processed; {yt.run_units} units this run")
                break
            except QuotaExhausted:
                u, calls, _ = yt.usage()
                log.info(f"quota day {pt_day()} PT: {u} units, {calls} calls — cap {args.daily_cap} reached")
                if not args.loop:
                    log.info(f"stopped (--once); {yt.run_units} units this run. Rerun after 00:00 PT to continue.")
                    print_status(con, args.daily_cap)
                    return 0
                sleep_until_next_pt_day(yt)
    except KeyboardInterrupt:
        con.rollback()
        log.info(f"interrupted; progress saved up to the last page. {yt.run_units} units this run. Rerun to resume.")
        return 130
    except ApiError as e:
        con.rollback()
        log.info(f"FATAL {e}")
        return 1
    u, calls, _ = yt.usage()
    log.info(f"quota day {pt_day()} PT so far: {u} units, {calls} calls")
    return 0


if __name__ == "__main__":
    sys.exit(main())
