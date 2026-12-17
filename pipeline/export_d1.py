"""export_d1.py — export data/fashiontube.db -> site/seed/*.sql (D1) + site/seed/r2_manifest.txt (R2).

Reads the shared SQLite store READ-ONLY (never writes to it) and writes batched
INSERT OR REPLACE files that `wrangler d1 execute DB --file ...` can apply. Re-running
is idempotent (FTS rowids are a deterministic hash of video_id).

  python3 pipeline/export_d1.py                 # real export (channels + whatever videos exist)
  python3 pipeline/export_d1.py --fixture       # if the videos table is empty: ~300 fake "[fixture]" videos
  python3 pipeline/export_d1.py --force-fixture # fixture even when real videos exist (UI work on transcripts)
  python3 pipeline/export_d1.py --reset         # also write 0000_reset.sql (DELETE everything first)
  python3 pipeline/export_d1.py --limit-channels 120 --only-labeled   # quick local subset (dev)
  python3 pipeline/export_d1.py --shorts-only   # ONLY the Shorts rows -> site/seed-shorts/ (incremental, see below)

Long-video filter: is_short=0, privacy missing/not public, embeddable=0, channels with excluded=1
(when that column exists). Labels: the v2 row wins over v1 (prompt_version 'v2' > 'v1'; mock and other
versions are never exported). Videos without a label keep the old behavior (exported, no shelf).
  v2 (pipeline/prompts/label_v2.md):
    com = selling                      -> skipped
    rel = 0                            -> skipped
    rel = 1, live in {chat, shopping}, nsfw = true
                                       -> exported with channel_only=1: on the channel page and in search only,
                                          never on home shelves, feeds, recommendations or related lists
    reup = true                        -> exported, videos.reup=1 (flag only)
  v1 (192 legacy rows): is_commercial true or fashion_relevance <= 1 -> skipped (unchanged).
Home shelf per video (videos.shelf, see shelf_of()): what the video IS, not the channel tier.
Entities (entities + video_entities) come from the v2 name lists (ENTITY_KEYS_V2); one entity per name
slug, its types/roles in entities.facets. Channel-only videos keep their video_entities rows (watch-page
chips) but do not count toward entities.count. No derived metrics are computed from YouTube statistics
(YouTube Developer Policies III.E.4: no scores that factor in views/likes).

Live streams are exported (not dropped) with videos.live_status:
  live | upcoming   from videos.live_broadcast (snippet.liveBroadcastContent, set by pull_videos.py)
  archive           a finished stream: duration > 0 and (from the UULV live tab or has actual_start)
  none              everything else
Rows with is_live=1 but no live_broadcast yet (detailed before the column existed) are guessed only when
published in the last 2 days, otherwise skipped; run `pull_videos.py --refresh-live` before exporting.
Excluded channels also get DELETE statements (NNNN_excluded.sql) so a non --reset import drops them from D1.

Shorts (videos.is_short = 1, site/migrations/0006_shorts.sql; apply it before importing any export that has them):
  exported only with a 'v2s' label (pipeline/label_batch.py --shorts; same fields as v2), same rules as long
  videos: com selling / rel 0 -> not exported (and DELETEd if an earlier export put them in D1), rel 1 / nsfw / live
  chat|shopping -> channel_only=1, made_for_kids -> videos.mfk. Always shelf NULL and live_status 'none' (never on
  the long-video shelves). They carry fetched_at from the pipeline DB (the Worker's 30-day refresh orders by it; on
  conflict the newer value wins). Their names link to EXISTING entity pages only and never count toward
  entities.count or channels.site_videos (both stay long-video numbers).
  --shorts-only   incremental: writes nothing but the Shorts (videos UPSERT keeps embedded_at, FTS rows, entity
                  links, DELETEs for label-dropped Shorts and Shorts of excluded channels, meta 'shorts*'). Long videos,
                  channels and entities are not touched, there is no reset. Entity links are filtered in SQL against
                  the entities table of the D1 they are applied to (INSERT … SELECT … WHERE slug IN entities), and a
                  Short's old links are deleted first, so re-runs are idempotent. Default out: site/seed-shorts/.
  --labels-since 2026-11-12T12:00:00Z   with --shorts-only: only Shorts labeled since then (top-up import; each
                  run otherwise re-upserts every labeled Short, i.e. pays the rows written again).
  --no-shorts     the full export without Shorts (the pre-0006 behaviour).
  --dev-unlabeled-shorts   LOCAL DEV ONLY (off by default): also export Shorts that have no v2s label yet, as listed
                  rows without tags, so the UI can be tried while labels are still landing. Default out:
                  site/seed-dev/; every file starts with a DEV ONLY banner (seed-remote.sh refuses it). Never --remote.

Outputs (the seed dir is cleared of old *.sql first):
  site/seed/NNNN_<table>.sql       each file < --max-file-mb, each statement < ~90 KB (D1 limit 100 KB)
  site/seed/r2_manifest.txt        "<local path>\t<r2 key>" per line (subs/ and tr/)
  site/seed/fixture-subs/...       only in fixture mode: fake subtitle/translation JSON for local R2

Stdlib only (Python 3.14).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import random
import re
import shutil
import sqlite3
import sys
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402  (paths + priority order only; we never call db.connect, it writes schema)

ROOT = db.ROOT
SEED_DIR = ROOT / "site" / "seed"
STMT_MAX = 90_000  # bytes per INSERT statement (D1 caps a statement at 100 KB)

LABEL_VERSIONS = ("v2", "v1")  # long videos, preference order; anything else (mock, v2s) is not used for them
SHORTS_LABEL = "v2s"  # Shorts: label_batch.py --shorts, same JSON shape as v2 (prompts/label_v2.md)
ISO_Z_RE = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
DEV_BANNER = ("-- DEV ONLY: generated with --dev-unlabeled-shorts (Shorts without labels). Local D1 only; never apply "
              "with --remote.\n")

# label json key -> entity type, in per-video priority order: when one name appears under several keys in the
# same video, the first key wins that video's row (a credited makeup artist is a "credit", not a "person").
# Values: plain lists of names; people/credits are [{"n": name, "r": role}]; venue/city are strings.
ENTITY_KEYS_V2 = {
    "designers": "designer", "houses": "house", "credits": "credit", "people": "person", "seasons": "season",
    "events": "event", "products": "product", "items": "item", "materials": "material", "techniques": "technique",
    "styles": "style", "eras": "era", "regions": "region", "collabs": "collab", "refs": "ref",
    "retailers": "retailer", "music": "music", "venue": "venue", "city": "city",
}
TYPE_ORDER = {t: i for i, t in enumerate(ENTITY_KEYS_V2.values())}  # entity type ties: the earlier key wins
ENTITY_KEYS_V1 = {
    "designers": "designer", "houses": "house", "people": "person", "seasons": "season", "eras": "era",
    "garments": "item", "techniques": "technique", "topics": "topic",
}
BEAUTY_CATS = {"makeup", "skincare", "haircare", "fragrance", "nails"}
SHELVES = ("runway", "interviews", "craft", "history", "beauty", "red_carpet")
TIME_TO_EVERGREEN = {"timeless": 3, "seasonal": 1, "breaking": 0}  # v1 evergreen scale, for the AI's prior
FACT_KEYS = ("designers", "houses", "seasons", "events", "people", "credits", "products", "items", "styles",
             "eras", "materials", "techniques")
# Live and upcoming streams are not labeled until they end; a title that literally says live shopping keeps
# the stream off the Live shelf (labels decide everything else).
LIVE_SHOP_RE = re.compile(r"live\s*shopping|shopping\s*live|live\s*shop\b|ライブコマース|ライブショッピング|直播带货|直播帶貨|라이브\s*커머스|라방", re.I)
CJK_RE = re.compile(r"([぀-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ])")


# ---------------------------------------------------------------- helpers

def sql_lit(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        return repr(v) if v == v else "NULL"
    s = str(v).replace("\x00", "")
    return "'" + s.replace("'", "''") + "'"


def cjk_split(s: str | None) -> str:
    """One token per CJK character so FTS5 unicode61 can match substrings (query side does the same)."""
    if not s:
        return ""
    return re.sub(r"\s+", " ", CJK_RE.sub(r" \1 ", s)).strip()


def fts_rowid(video_id: str) -> int:
    return int.from_bytes(hashlib.blake2b(video_id.encode(), digest_size=8).digest(), "big") >> 1


def slugify(name: str) -> str:
    s = unicodedata.normalize("NFKD", name)
    s = "".join(ch for ch in s if not unicodedata.combining(ch)).lower()
    s = re.sub(r"[^\w]+", "-", s).strip("-_")
    return s[:80]


def as_int(v):
    if v is None or v == "":
        return None
    if isinstance(v, bool):
        return int(v)
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def as_bool_int(v):
    if v is None:
        return None
    if isinstance(v, str):
        return 1 if v.strip().lower() in ("1", "true", "yes") else 0
    return 1 if v else 0


# ---------------------------------------------------------------- labels -> site fields

def _names(v) -> list[str]:
    """A label list (or a single string) as clean names."""
    if isinstance(v, str):
        v = [v]
    if not isinstance(v, list):
        return []
    return [x.strip()[:120] for x in v if isinstance(x, str) and x.strip()]


def label_entities(pv: str, lab: dict) -> list[tuple[str, str, str | None]]:
    """[(type, name, role)] in priority order (see ENTITY_KEYS_V2)."""
    out = []
    for key, etype in (ENTITY_KEYS_V2 if pv == "v2" else ENTITY_KEYS_V1).items():
        vals = lab.get(key)
        if key in ("people", "credits") and pv == "v2":
            for p in vals if isinstance(vals, list) else []:
                if isinstance(p, dict) and isinstance(p.get("n"), str) and p["n"].strip():
                    role = p.get("r") if isinstance(p.get("r"), str) else None
                    out.append((etype, p["n"].strip()[:120], (role or "other")[:32]))
                elif isinstance(p, str) and p.strip():
                    out.append((etype, p.strip()[:120], None))
            continue
        for name in _names(vals):
            out.append((etype, name, None))
    return out


def shelf_of(fmt: str | None, time: str | None, cats: list[str]) -> str | None:
    """Home shelf by what the video is (first match wins; the page orders shelves separately):
    runway = fmt runway (any channel tier) · red_carpet = fmt red_carpet · interviews = fmt interview ·
    history = fmt history/documentary that is timeless · beauty = any cat in BEAUTY_CATS · craft = fmt tutorial."""
    if fmt == "runway":
        return "runway"
    if fmt == "red_carpet":
        return "red_carpet"
    if fmt == "interview":
        return "interviews"
    if fmt in ("history", "documentary") and time == "timeless":
        return "history"
    if BEAUTY_CATS.intersection(cats):
        return "beauty"
    if fmt == "tutorial":
        return "craft"
    return None


def facts_line(pv: str, lab: dict, max_chars: int = 240) -> str | None:
    """Short names line for the AI (hydrated rows, embedding text) and the FTS index: up to 3 per kind."""
    parts: list[str] = []
    seen: set[str] = set()
    keys = FACT_KEYS if pv == "v2" else ("designers", "houses", "seasons", "people", "garments", "eras", "techniques")
    for key in keys:
        vals = lab.get(key)
        names = ([p.get("n") for p in vals if isinstance(p, dict)] if key in ("people", "credits") and isinstance(vals, list)
                 else _names(vals))
        for n in [x for x in names if isinstance(x, str) and x.strip()][:3]:
            if n.lower() not in seen:
                seen.add(n.lower())
                parts.append(n.strip())
    s = "; ".join(parts)
    return s[:max_chars] or None


def label_view(pv: str | None, lab: dict | None) -> dict:
    """Everything the export needs from one label row. skip = reason string when the video must not be exported."""
    out = {"pv": None, "skip": None, "channel_only": 0, "reup": 0, "fmt": None, "rel": None, "evergreen": None,
           "quality": None, "is_commercial": None, "summary_en": None, "summary_zh": None, "cats": [],
           "shelf": None, "facts": None, "entities": []}
    if not lab or pv not in LABEL_VERSIONS:
        return out
    out["pv"] = pv
    if pv == "v2":
        fmt = lab.get("fmt") if isinstance(lab.get("fmt"), str) else None
        rel = as_int(lab.get("rel"))
        com = lab.get("com")
        if com == "selling":
            out["skip"] = "selling"
            return out
        if rel == 0:
            out["skip"] = "rel0"
            return out
        cats = [c for c in _names(lab.get("cat")) if re.fullmatch(r"[a-z_]{2,20}", c)]
        live = lab.get("live")
        channel_only = rel == 1 or live in ("chat", "shopping") or lab.get("nsfw") is True
        time = lab.get("time") if isinstance(lab.get("time"), str) else None
        out.update(
            fmt=fmt, rel=rel, cats=cats, channel_only=1 if channel_only else 0, reup=1 if lab.get("reup") is True else 0,
            evergreen=TIME_TO_EVERGREEN.get(time or ""),
            shelf=None if channel_only else shelf_of(fmt, time, cats),
        )
    else:  # v1: the old rules
        if as_bool_int(lab.get("is_commercial")) == 1:
            out["skip"] = "v1_commercial"
            return out
        fr = as_int(lab.get("fashion_relevance"))
        if fr is not None and fr <= 1:
            out["skip"] = "v1_relevance"
            return out
        fmt = lab.get("content_type") if isinstance(lab.get("content_type"), str) else None
        fmt = "tryon" if fmt == "try-on" else fmt
        ev = as_int(lab.get("evergreen"))
        out.update(
            fmt=fmt, rel=fr, evergreen=ev, quality=as_int(lab.get("quality")),
            is_commercial=as_bool_int(lab.get("is_commercial")),
            summary_en=lab.get("summary_en") or None, summary_zh=lab.get("summary_zh") or None,
            shelf=shelf_of(fmt, "timeless" if (ev or 0) >= 2 else None, []),
        )
    out["facts"] = facts_line(pv, lab)
    out["entities"] = label_entities(pv, lab)
    return out


class Ent:
    """Entity aggregate, kept small: 1M+ distinct names at full scale. name/types grow into dicts on demand."""
    __slots__ = ("count", "name", "types", "roles")

    def __init__(self):
        self.count = 0
        self.name: str | dict = ""
        self.types: str | dict = ""
        self.roles: dict | None = None

    @staticmethod
    def _bump(cur, key):
        if cur == "":
            return key
        if isinstance(cur, str):
            if cur == key:
                return {key: 2}
            return {cur: 1, key: 1}
        cur[key] = cur.get(key, 0) + 1
        return cur

    def add(self, etype: str, name: str, role: str | None):
        self.count += 1
        self.name = self._bump(self.name, name)
        self.types = self._bump(self.types, etype)
        if role:
            self.roles = self.roles or {}
            self.roles[role] = self.roles.get(role, 0) + 1

    @staticmethod
    def _top(v, order: dict[str, int] | None = None) -> str:
        if isinstance(v, str):
            return v
        return max(v.items(), key=lambda kv: (kv[1], -(order or {}).get(kv[0], 0)))[0]

    def best_name(self) -> str:
        return self._top(self.name)

    def best_type(self) -> str:
        return self._top(self.types, TYPE_ORDER)

    def facets(self) -> str | None:
        t = self.types if isinstance(self.types, dict) else ({self.types: self.count} if self.types else {})
        if len(t) <= 1 and not self.roles:
            return None
        o: dict = {"t": dict(sorted(t.items(), key=lambda kv: -kv[1]))}
        if self.roles:
            o["r"] = dict(sorted(self.roles.items(), key=lambda kv: -kv[1])[:6])
        return json.dumps(o, ensure_ascii=False, separators=(",", ":"))


# Videos taken down at a rights holder's request (the Worker's POST /admin/takedown) keep a row in the D1 they are applied
# to: ingest_videos, state 'takedown', kept for good. The INSERTs into videos, video_fts and video_entities skip those ids
# there, so no export (full or --shorts-only) puts one back. The ids live in D1 only, never in this repository.
TAKEDOWN_IDS = "SELECT video_id FROM ingest_videos WHERE state = 'takedown'"


def rows_not_taken_down(cols: list[str], rows: list[str]) -> str:
    """SELECT over a VALUES list that leaves out taken-down video ids (column<n> = the video_id column)."""
    vid = f"column{cols.index('video_id') + 1}"
    return ("SELECT * FROM (VALUES\n" + ",\n".join(rows) + f")\nWHERE {vid} NOT IN ({TAKEDOWN_IDS})")


class SeedWriter:
    """Batched INSERT OR REPLACE writer, rotating files at max_bytes. Numbering is global.
    A stream is one (table, column list); `stream` names a second stream into the same table (the Shorts rows,
    which carry two more columns than the long-video rows)."""

    def __init__(self, out: Path, max_bytes: int, banner: str = ""):
        self.out = out
        self.max_bytes = max_bytes
        self.banner = banner
        self.counter = 0
        self.streams: dict[str, dict] = {}
        self.files: list[Path] = []
        self.rows: dict[str, int] = {}

    def reserve(self) -> int:
        self.counter += 1
        return self.counter

    def _open(self, name: str, number: int | None = None):
        n = number if number is not None else self.reserve()
        path = self.out / f"{n:04d}_{name}.sql"
        f = path.open("w", encoding="utf-8")
        f.write(self.banner + f"-- FashionTube seed: {name} (generated by pipeline/export_d1.py)\n")
        self.files.append(path)
        return {"f": f, "size": 0, "path": path}

    def add(self, table: str, cols: list[str], values: list, number: int | None = None, stream: str | None = None):
        key = stream or table
        st = self.streams.get(key)
        if st is None:
            st = self.streams[key] = {"file": self._open(key, number), "table": table, "cols": cols, "buf": [], "buf_size": 0}
        row = "(" + ",".join(sql_lit(v) for v in values) + ")"
        if st["buf"] and st["buf_size"] + len(row.encode()) > STMT_MAX:
            self._flush(key)
        st["buf"].append(row)
        st["buf_size"] += len(row.encode()) + 2
        self.rows[key] = self.rows.get(key, 0) + 1

    def _flush(self, key: str):
        st = self.streams[key]
        table = st["table"]
        if not st["buf"]:
            return
        if table == "videos":
            # UPSERT so re-exports keep server-side columns (embedded_at) instead of resetting them
            sets = ", ".join(f"{c}=excluded.{c}" for c in st["cols"] if c not in ("video_id", "fetched_at"))
            if "facts" in st["cols"]:  # embedding text includes facts: changed facts -> re-embed (SET reads old values)
                sets += ", embedded_at=CASE WHEN videos.facts IS excluded.facts THEN videos.embedded_at ELSE NULL END"
            if "fetched_at" in st["cols"]:  # the Worker's 30-day refresh may have fetched the row since: newer wins
                sets += (", fetched_at=CASE WHEN videos.fetched_at IS NULL OR excluded.fetched_at > videos.fetched_at "
                         "THEN excluded.fetched_at ELSE videos.fetched_at END")
            stmt = (f"INSERT INTO videos ({','.join(st['cols'])})\n{rows_not_taken_down(st['cols'], st['buf'])}"
                    + f"\nON CONFLICT(video_id) DO UPDATE SET {sets};\n")
        elif table in ("video_fts", "video_entities"):
            stmt = (f"INSERT OR REPLACE INTO {table} ({','.join(st['cols'])})\n"
                    + rows_not_taken_down(st["cols"], st["buf"]) + ";\n")
        else:
            stmt = f"INSERT OR REPLACE INTO {table} ({','.join(st['cols'])}) VALUES\n" + ",\n".join(st["buf"]) + ";\n"
        b = len(stmt.encode())
        fh = st["file"]
        if fh["size"] and fh["size"] + b > self.max_bytes:
            fh["f"].close()
            fh = st["file"] = self._open(key)
        fh["f"].write(stmt)
        fh["size"] += b
        st["buf"], st["buf_size"] = [], 0

    def raw_statements(self, name: str, header: str, stmts: list[str]):
        """Plain statements (DELETEs) split over files of < max_bytes."""
        header = self.banner + header
        buf, size = [header], len(header.encode())
        for st in stmts:
            b = len(st.encode()) + 1
            if size + b > self.max_bytes and len(buf) > 1:
                self.raw(name, "\n".join(buf) + "\n")
                buf, size = [header], len(header.encode())
            buf.append(st)
            size += b
        if len(buf) > 1:
            self.raw(name, "\n".join(buf) + "\n")

    def raw(self, name: str, sql: str, number: int | None = None):
        n = number if number is not None else self.reserve()
        path = self.out / f"{n:04d}_{name}.sql"
        path.write_text(sql if sql.startswith(self.banner) else self.banner + sql, encoding="utf-8")
        self.files.append(path)

    def close(self):
        for key, st in self.streams.items():
            self._flush(key)
            st["file"]["f"].close()


# ---------------------------------------------------------------- sources

def open_ro(path: Path) -> sqlite3.Connection:
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=60)
    con.row_factory = sqlite3.Row
    return con


def columns(con, table: str) -> set[str]:
    """Columns present right now. Other scripts add columns with ALTER TABLE (pull_videos.migrate, the
    exclusion pass), so every optional column is checked instead of assumed."""
    return {r[1] for r in con.execute(f"PRAGMA table_info({table})")}


def is_excluded(c: dict) -> bool:
    return as_int(c.get("excluded")) == 1


_WHY_BOOK = re.compile(r"复判|归 ?[A-Z]\b|改 ?[A-Z]\b|留 ?[A-Z]\b|[a-zA-Z]+ ?组|去重|规则|用户点名|口径|STANDARD|brief|频道搜索|订阅不到"
                       r"|不到 50 万|≥|拿不准|派单|标准点名|简介即|英国 Professional Beauty 未找到")


def clean_why(s: str) -> str:
    """channels.why was written for the people building the list, and about 240 lines end with filing remarks in
    parentheses (which filing rule put the channel in a tier, the date it was judged again, which gate failed).
    Readers get the description without them. The patterns are the Chinese words of those remarks; an English
    reason (the published list) passes unchanged."""
    def paren(m):
        t = m.group(1)
        if not _WHY_BOOK.search(t):
            return m.group(0)
        if t.startswith("授权版"):
            return "（授权版）"
        if "WIP 线另归" in t:
            return "（WIP 线另收）"
        if t.startswith("JINS PR 号"):
            return "（JINS PR 号）"
        if "美妆占比高" in t:
            return "（美妆占比高，时尚约一半）"
        return ""
    s = re.sub(r"（([^（）]*)）", paren, s)
    s = re.sub(r"，G[1-5] 不过", "", s)
    s = s.replace("，留着让你看到", "").replace("，美妆计入 G2 后回收", "").replace("，按香水归 O", "")
    s = re.sub(r"^关于页写明是", "", s)
    return s.strip(" ；，")


def load_why_en() -> dict:
    """channels/why-en.tsv: channel_id <tab> English "why it is here" line (channels.why_en). The working repository
    has it next to its Chinese list; the published list carries the English line as `why` itself (no file: {})."""
    path = Path(__file__).resolve().parent.parent / "channels" / "why-en.tsv"
    out = {}
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8").splitlines():
        cid, _, text = line.partition("\t")
        if cid and text.strip():
            out[cid] = text.strip()
    return out


def why_en_of(c: dict, why_en: dict) -> str | None:
    """channels.why_en: the channel's line in why-en.tsv; failing that, `why` itself when it is English (no CJK)."""
    if not c.get("why"):
        return None
    return why_en.get(c["channel_id"]) or (None if CJK_RE.search(c["why"]) else c["why"])


# Words OpenCC s2twp gets wrong in the channel lines (all 3,874 converted and read on 2026-11-26): "hair extensions"
# comes out with the character for "send" instead of the one for "hair"; the other hair words come out right.
HANT_FIXES = {"接發": "接髮"}


def hant_converter():
    """Simplified -> Traditional (Taiwan phrasing) for channels.why_hant, with HANT_FIXES after it. Needs
    opencc-python-reimplemented (in the project .venv); without it the export stops rather than silently blanking the
    column online."""
    try:
        from opencc import OpenCC
    except ImportError:
        sys.exit("export_d1: opencc is missing; run with .venv/bin/python (pip install opencc-python-reimplemented)")
    convert = OpenCC("s2twp").convert

    def to_hant(text: str) -> str:
        out = convert(text)
        for wrong, right in HANT_FIXES.items():
            out = out.replace(wrong, right)
        return out

    return to_hant


def load_channels(con) -> list[dict]:
    rows = con.execute(f"SELECT * FROM channels ORDER BY {db.channel_priority_sql()}").fetchall()
    return [dict(r) for r in rows]


LIVE_GUESS_DAYS = 2  # is_live=1 rows without live_broadcast: only trust them when this fresh


def live_status(v: dict, now: datetime) -> str | None:
    """'live' | 'upcoming' | 'archive' | 'none', or None = do not export (unknown/stale live row)."""
    lb = (v.get("live_broadcast") or "").lower() or None
    dur = as_int(v.get("duration_sec"))
    if lb in ("live", "upcoming"):
        return lb
    if as_int(v.get("is_live")) == 1:
        if lb is not None:  # liveBroadcastContent none but zero duration: processing / broken row
            return None
        pub = v.get("published_at") or ""
        if pub >= (now - timedelta(days=LIVE_GUESS_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ"):
            return "live" if dur == 0 else "upcoming"
        return None
    if dur and dur > 0 and (v.get("list_source") == "UULV" or v.get("actual_start")):
        return "archive"
    return "none"


def pick_channels(channels: list[dict], args) -> set[str] | None:
    """--channel / --limit-channels: the channel ids whose videos are exported (None = all)."""
    if args.channel:
        return set(args.channel)
    if args.limit_channels:
        live = [c for c in channels if not is_excluded(c)]  # already in priority order
        return {c["channel_id"] for c in live[: args.limit_channels]}
    return None


def real_videos(con, args, channels_by_id, only_channels: set[str] | None = None):
    """Yield (video dict, label_view() dict, sub_langs list, sub paths list) for exportable videos."""
    have = columns(con, "videos")
    opt = [f"v.{c}" if c in have else f"NULL AS {c}"
           for c in ("list_source", "embeddable", "live_broadcast", "scheduled_start", "actual_start")]
    # status.madeForKids, once the pull pipeline stores it (YouTube Developer Policies III.E.4: no tracking on
    # Made For Kids videos; the site's watch logging runs only where this is known to be 0)
    mfk_col = next((c for c in ("made_for_kids", "mfk") if c in have), None)
    opt.append(f"v.{mfk_col} AS made_for_kids" if mfk_col else "NULL AS made_for_kids")
    where = ["v.is_short = 0", "v.privacy IS NOT NULL", "v.privacy = 'public'"]
    params: list = []
    if only_channels is not None:
        ids = sorted(only_channels)
        where.append(f"v.channel_id IN ({','.join('?' * len(ids))})")
        params += ids
    if args.only_labeled:
        where.append("(l2.json IS NOT NULL OR l1.json IS NOT NULL)")
    # PK (video_id, prompt_version) lookups: v2 wins over v1; other prompt versions (mock, v2s) are ignored
    sql = f"""
      SELECT v.video_id, v.channel_id, v.title, v.description, v.published_at, v.duration_sec,
             v.is_short, v.is_live, v.view_count, v.has_caption, v.thumbnail, v.privacy,
             v.default_audio_language, {', '.join(opt)},
             l2.json AS label_v2, l1.json AS label_v1
      FROM videos v
      LEFT JOIN labels l2 ON l2.video_id = v.video_id AND l2.prompt_version = 'v2'
      LEFT JOIN labels l1 ON l1.video_id = v.video_id AND l1.prompt_version = 'v1'
      WHERE {' AND '.join(where)}
      ORDER BY v.channel_id, v.published_at DESC"""
    skipped = {"label": 0, "channel": 0, "excluded": 0, "not_embeddable": 0, "live_unknown": 0}
    skipped_ids: list[str] = []  # dropped by their label: DELETEd from D1 too (they may be there from older exports)
    real_videos.skipped_ids = skipped_ids  # type: ignore[attr-defined]
    live_counts: dict[str, int] = {}
    now = datetime.now(timezone.utc)
    for r in con.execute(sql, params):
        v = dict(r)
        ch = channels_by_id.get(v["channel_id"])
        if not ch:
            skipped["channel"] += 1
            continue
        if is_excluded(ch):
            skipped["excluded"] += 1
            continue
        if as_int(v.get("embeddable")) == 0:
            skipped["not_embeddable"] += 1
            continue
        status = live_status(v, now)
        if status is None:
            skipped["live_unknown"] += 1
            continue
        label = None
        for pv in LABEL_VERSIONS:
            raw = v.get(f"label_{pv}")
            if not raw:
                continue
            try:
                obj = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                label = (pv, obj)
                break
        lv = label_view(*label) if label else label_view(None, None)
        if label:
            if lv["skip"]:
                skipped["label"] += 1
                skipped[f"label_{lv['skip']}"] = skipped.get(f"label_{lv['skip']}", 0) + 1
                skipped_ids.append(v["video_id"])
                continue
        if status in ("live", "upcoming") and not lv["pv"] and LIVE_SHOP_RE.search(v.get("title") or ""):
            lv["channel_only"] = 1  # unlabeled stream whose title says it is live shopping: channel page only
        v["live_status"] = status
        live_counts[status] = live_counts.get(status, 0) + 1
        subs = con.execute(
            "SELECT lang, path FROM subtitles WHERE video_id=? AND status='ok'", (v["video_id"],)
        ).fetchall()
        orig = (v.get("default_audio_language") or ch.get("language") or "").split("-")[0]
        subs = sorted(subs, key=lambda s: (0 if s["lang"].split("-")[0] == orig else 1, s["lang"]))
        langs, paths = [], []
        for s in subs:
            local = Path(s["path"]) if s["path"] else db.SUBS_DIR / v["video_id"] / f"{s['lang']}.json.gz"
            if not local.is_absolute():
                local = ROOT / local
            if local.exists():
                langs.append(s["lang"])
                paths.append((local, f"subs/{v['video_id']}/{s['lang']}.json"))
        yield v, lv, langs, paths
    real_videos.skipped = skipped  # type: ignore[attr-defined]
    real_videos.live_counts = live_counts  # type: ignore[attr-defined]


def real_shorts(con, args, channels_by_id, only_channels: set[str] | None = None):
    """Yield (video dict, label_view() dict) for exportable Shorts: a v2s label (any Short with --dev-unlabeled-shorts),
    public, embeddable, channel on the site. Label-dropped ids go to real_shorts.skipped_ids (DELETEd from D1)."""
    have = columns(con, "videos")
    opt = [f"v.{c}" if c in have else f"NULL AS {c}"
           for c in ("list_source", "embeddable", "live_broadcast", "scheduled_start", "actual_start", "fetched_at")]
    mfk_col = next((c for c in ("made_for_kids", "mfk") if c in have), None)
    opt.append(f"v.{mfk_col} AS made_for_kids" if mfk_col else "NULL AS made_for_kids")
    where = ["v.is_short = 1", "v.privacy IS NOT NULL", "v.privacy = 'public'"]
    params: list = []
    if only_channels is not None:
        ids = sorted(only_channels)
        where.append(f"v.channel_id IN ({','.join('?' * len(ids))})")
        params += ids
    if not args.dev_unlabeled_shorts:
        where.append("ls.json IS NOT NULL")
    if args.labels_since:  # a later top-up: only Shorts whose v2s label was written since then
        where.append("ls.created_at >= ?")
        params.append(args.labels_since)
    sql = f"""
      SELECT v.video_id, v.channel_id, v.title, v.description, v.published_at, v.duration_sec, v.is_short, v.is_live,
             v.view_count, v.has_caption, v.thumbnail, v.privacy, {', '.join(opt)}, ls.json AS label_v2s
      FROM videos v
      LEFT JOIN labels ls ON ls.video_id = v.video_id AND ls.prompt_version = '{SHORTS_LABEL}'
      WHERE {' AND '.join(where)}"""
    skipped = {"label": 0, "channel": 0, "excluded": 0, "not_embeddable": 0, "live": 0, "bad_label": 0, "unlabeled": 0}
    skipped_ids: list[str] = []
    real_shorts.skipped_ids = skipped_ids  # type: ignore[attr-defined]
    real_shorts.skipped = skipped  # type: ignore[attr-defined]
    now = datetime.now(timezone.utc)
    for r in con.execute(sql, params):
        v = dict(r)
        ch = channels_by_id.get(v["channel_id"])
        if not ch:
            skipped["channel"] += 1
            continue
        if is_excluded(ch):
            skipped["excluded"] += 1
            continue
        if as_int(v.get("embeddable")) == 0:
            skipped["not_embeddable"] += 1
            continue
        if live_status(v, now) not in ("none", "archive"):  # a live / upcoming / broken vertical stream: not a Short yet
            skipped["live"] += 1
            continue
        lab = None
        if v.get("label_v2s"):
            try:
                lab = json.loads(v["label_v2s"])
            except json.JSONDecodeError:
                lab = None
            if not isinstance(lab, dict):
                skipped["bad_label"] += 1
                continue
        if lab is not None:
            lv = label_view("v2", lab)  # same JSON shape and rules as long videos
            if lv["skip"]:
                skipped["label"] += 1
                skipped[f"label_{lv['skip']}"] = skipped.get(f"label_{lv['skip']}", 0) + 1
                skipped_ids.append(v["video_id"])
                continue
            lv["pv"] = SHORTS_LABEL
        else:  # --dev-unlabeled-shorts only (the SQL requires a label otherwise)
            lv = label_view(None, None)
            skipped["unlabeled"] += 1  # counted, not skipped: exported as a listed row without tags
        lv["shelf"] = None  # Shorts never sit on the long-video home shelves
        v["live_status"] = "none"
        fa = v.get("fetched_at")
        v["fetched_at"] = fa if isinstance(fa, str) and ISO_Z_RE.match(fa) else None
        yield v, lv


def short_links_sql(ids: list[str], links):
    """--shorts-only entity links (statements, streamed): first drop the old links of every exported Short, then link
    the names that have a page in the D1 this runs on (no page = no link; Shorts never create pages or change
    entities.count). links: iterable of (slug, video_id, type, role)."""
    for chunk in (ids[i:i + 1500] for i in range(0, len(ids), 1500)):
        yield f"DELETE FROM video_entities WHERE video_id IN ({','.join(sql_lit(x) for x in chunk)});"
    buf: list[str] = []
    size = 0

    def stmt():
        return ("INSERT OR REPLACE INTO video_entities (slug, video_id, type, role)\n"
                "SELECT column1, column2, column3, column4 FROM (VALUES\n" + ",\n".join(buf)
                + f")\nWHERE column1 IN (SELECT slug FROM entities) AND column2 NOT IN ({TAKEDOWN_IDS});")

    for slug, vid, etype, role in links:
        row = "(" + ",".join(sql_lit(x) for x in (slug, vid, etype, role)) + ")"
        if buf and size + len(row.encode()) > STMT_MAX:
            yield stmt()
            buf, size = [], 0
        buf.append(row)
        size += len(row.encode()) + 2
    if buf:
        yield stmt()


def excluded_shorts_sql(con, channels: list[dict]) -> list[str]:
    """--shorts-only: DELETEs for the Shorts of excluded channels (by id; long videos are not touched)."""
    ids = [c["channel_id"] for c in channels if is_excluded(c)]
    out: list[str] = []
    for chunk in (ids[i:i + 400] for i in range(0, len(ids), 400)):
        vids = [r[0] for r in con.execute(
            f"SELECT video_id FROM videos WHERE is_short = 1 AND channel_id IN ({','.join('?' * len(chunk))})", chunk)]
        for vchunk in (vids[i:i + 1500] for i in range(0, len(vids), 1500)):
            q = ",".join(sql_lit(x) for x in vchunk)
            out.append(f"DELETE FROM video_fts WHERE rowid IN ({','.join(str(fts_rowid(x)) for x in vchunk)});")
            out.append(f"DELETE FROM video_entities WHERE video_id IN ({q});")
            out.append(f"DELETE FROM videos WHERE video_id IN ({q}) AND is_short = 1;")
    return out


def excluded_sql(con, channels: list[dict]) -> str | None:
    """DELETEs that drop excluded channels and everything of theirs from D1 (no-op on a fresh import).
    FTS rows are removed by rowid (the same hash the exporter assigns), so no FTS scan is needed."""
    ids = [c["channel_id"] for c in channels if is_excluded(c)]
    if not ids:
        return None
    out = ["-- channels marked excluded=1 in the pipeline DB: remove them and their videos from D1"]
    for chunk in (ids[i:i + 400] for i in range(0, len(ids), 400)):
        q = ",".join(sql_lit(x) for x in chunk)
        vids = [r[0] for r in con.execute(
            f"SELECT video_id FROM videos WHERE channel_id IN ({','.join('?' * len(chunk))})", chunk)]
        for vchunk in (vids[i:i + 1500] for i in range(0, len(vids), 1500)):
            out.append(f"DELETE FROM video_fts WHERE rowid IN ({','.join(str(fts_rowid(x)) for x in vchunk)});")
            out.append(f"DELETE FROM video_entities WHERE video_id IN ({','.join(sql_lit(x) for x in vchunk)});")
        out.append(f"DELETE FROM videos WHERE channel_id IN ({q});")
        out.append(f"DELETE FROM channels WHERE channel_id IN ({q});")
    return "\n".join(out) + "\n"


def translation_paths(con) -> list[tuple[Path, str]]:
    out = []
    try:
        rows = con.execute("SELECT video_id, lang, path FROM translations").fetchall()
    except sqlite3.OperationalError:
        return out
    for r in rows:
        if not r["path"]:
            continue
        p = Path(r["path"])
        if not p.is_absolute():
            p = ROOT / p
        if p.exists():
            out.append((p, f"tr/{r['video_id']}/{r['lang']}.json"))
    return out


# ---------------------------------------------------------------- fixture

FIX_ENTITIES = {
    "houses": ["Maison Fixture", "Atelier Exemple", "Casa Prova"],
    "designers": ["Jane Fixture", "Kenji Sample", "Marta Prueba"],
    "people": ["Alex Placeholder"],
    "eras": ["1990s", "1970s"],
    "seasons": ["SS25", "FW24"],
    "items": ["trench coat", "tailored blazer", "selvedge denim"],
    "techniques": ["draping", "pattern cutting"],
    "styles": ["minimalism", "deconstruction", "quiet luxury"],
}
FIX_TYPES = ["runway", "review", "interview", "documentary", "tutorial", "history", "lookbook", "podcast", "news",
             "red_carpet"]
FIX_TITLES = [
    "{house} {season} runway, look by look",
    "Why the {garment} never went away",
    "{designer} on {technique} and the {era}",
    "Inside {house}: the archive tour",
    "How to sew a {garment} with {technique}",
    "The {era} in ten looks",
    "{season} trend report: what actually mattered",
    "A conversation with {designer}",
]
FIX_LINES_EN = [
    "Welcome back to the channel.", "Today we look at how this collection was built.",
    "The fabric is a dense wool twill, cut on the bias.", "Notice how the shoulder line softens here.",
    "This look references the archive from the early nineties.", "The hem is finished by hand.",
    "Let's compare it with the previous season.", "The palette is mostly ink, bone and rust.",
    "Proportion is doing most of the work in this silhouette.", "That is the part most people miss.",
]
FIX_LINES_JA = [
    "チャンネルへようこそ。", "今日はこのコレクションの作り方を見ていきます。", "生地は目の詰まったウールのツイルです。",
    "肩のラインがここで柔らかくなっています。", "九十年代初めのアーカイブを参照しています。", "裾は手縫いで仕上げています。",
]
FIX_LINES_FR = [
    "Bienvenue sur la chaîne.", "Aujourd'hui, on regarde comment cette collection a été construite.",
    "Le tissu est un sergé de laine dense, coupé dans le biais.", "Remarquez l'épaule qui s'adoucit ici.",
    "Ce look cite les archives du début des années quatre-vingt-dix.", "L'ourlet est fini à la main.",
]
FIX_LINES_ZH = [
    "欢迎回到频道。", "今天我们看看这个系列是怎么做出来的。", "面料是紧密的羊毛斜纹，斜裁。",
    "注意这里的肩线变得柔和。", "这一套引用了九十年代初的档案。", "下摆是手工收边的。",
    "我们和上一季对比一下。", "主色是墨色、骨白和铁锈红。", "这个廓形主要靠比例。", "这是大多数人会错过的地方。",
]


def fixture_channels(channels: list[dict], n: int = 40) -> list[dict]:
    by_tier: dict[str, list[dict]] = {}
    for c in channels:  # already in priority order
        by_tier.setdefault(c["tier"] or "?", []).append(c)
    picked, seen = [], set()
    for tier in sorted(by_tier):
        c = by_tier[tier][0]
        picked.append(c)
        seen.add(c["channel_id"])
    # add more featured channels, those with non-en languages first for subtitle variety, then by priority
    extra = [c for c in channels if c["channel_id"] not in seen and db.band_rank(c["band"]) == 0]
    extra.sort(key=lambda c: (c["language"] == "en", -(c["score"] or 0)))
    for c in extra:
        if len(picked) >= n:
            break
        picked.append(c)
        seen.add(c["channel_id"])
    return picked[:n]


def fixture_videos(channels: list[dict], out: Path, n_videos: int = 300):
    rng = random.Random(20261103)
    picked = fixture_channels(channels)
    now = datetime.now(timezone.utc).replace(microsecond=0)
    subs_root = out / "fixture-subs"
    if subs_root.exists():
        shutil.rmtree(subs_root)
    with_subs, ja_subs = 0, 0
    for i in range(n_videos):
        ch = picked[i % len(picked)]
        vid = f"fx{i:09d}"
        ents = {}
        pick = {k: rng.choice(v) for k, v in FIX_ENTITIES.items()}
        for k in rng.sample(list(FIX_ENTITIES), rng.randint(1, 4)):
            ents[k] = [pick[k]]
        title = "[fixture] " + rng.choice(FIX_TITLES).format(
            house=pick["houses"], designer=pick["designers"], garment=pick["items"],
            technique=pick["techniques"], era=pick["eras"], season=pick["seasons"])
        days = int(rng.random() ** 2 * 420)  # skew recent
        published = now - timedelta(days=days, minutes=rng.randint(0, 1440))
        dur = rng.choice([rng.randint(240, 720), rng.randint(720, 1800), rng.randint(1800, 4200)])
        if "people" in ents:
            ents["people"] = [{"n": ents["people"][0], "r": "model"}]
        label = {  # v2 shape (pipeline/prompts/label_v2.md); fixture labels have no summaries, like v2
            "fmt": rng.choice(FIX_TYPES), "rel": rng.choice([2, 3, 3, 1]), "com": "none", "use": ["inspiration"],
            "lvl": "general", "time": rng.choice(["timeless", "seasonal", "breaking"]), "gen": "women",
            "cat": rng.choice([["apparel"], ["apparel", "bags"], ["makeup"]]),
            **ents,
        }
        v = {
            "video_id": vid, "channel_id": ch["channel_id"], "title": title,
            "description": ("[fixture] Generated test video for local development; not a real YouTube video. "
                            "Quotes ' and \" and semicolons; are here to test escaping.\n\nChapters:\n0:00 Intro\n"
                            f"1:30 {pick['items'].title()}"),
            "published_at": published.strftime("%Y-%m-%dT%H:%M:%SZ"), "duration_sec": dur,
            "view_count": int(rng.random() ** 3 * 2_000_000), "has_caption": 1, "thumbnail": None,
            "live_status": "none",
        }
        if i in (3, 4):  # two fake streams so /live has something locally: one live, one upcoming
            v["live_status"], v["duration_sec"] = ("live", 0) if i == 3 else ("upcoming", 0)
            v["published_at"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
            v["scheduled_start"] = (now + timedelta(hours=-1 if i == 3 else 30)).strftime("%Y-%m-%dT%H:%M:%SZ")
            v["actual_start"] = v["scheduled_start"] if i == 3 else None
        elif i % 25 == 7:
            v["live_status"] = "archive"
        langs, paths = [], []
        lang = (ch.get("language") or "en").split("-")[0]
        lang = lang if lang in ("en", "ja", "fr") else "en"
        # ~16 fixture videos get subtitles in local R2 (the first 12 + a few Japanese channels)
        if i < 12 or (lang == "ja" and ja_subs < 4):
            with_subs += 1
            ja_subs += lang == "ja"
            pool = {"en": FIX_LINES_EN, "ja": FIX_LINES_JA, "fr": FIX_LINES_FR}[lang]
            n_lines = max(20, min(120, dur // 6))
            lines, tr_lines, t = [], [], 0
            for j in range(n_lines):
                d = rng.randint(2500, 6000)
                lines.append({"s": t, "d": d, "t": f"{pool[j % len(pool)]} ({j + 1})"})
                tr_lines.append({"s": t, "d": d, "t": f"{FIX_LINES_ZH[j % len(FIX_LINES_ZH)]}（{j + 1}）"})
                t += d + rng.randint(0, 400)
            doc = {"video_id": vid, "lang": lang, "is_auto": False, "source": "fixture", "lines": lines}
            p = subs_root / "subs" / vid / f"{lang}.json"
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
            langs.append(lang)
            paths.append((p, f"subs/{vid}/{lang}.json"))
            if i % 2 == 0:  # half of them get a zh translation in tr/
                tp = subs_root / "tr" / vid / "zh.json"
                tp.parent.mkdir(parents=True, exist_ok=True)
                tp.write_text(json.dumps({**doc, "lang": "zh", "source": "fixture-tr", "lines": tr_lines},
                                         ensure_ascii=False), encoding="utf-8")
                paths.append((tp, f"tr/{vid}/zh.json"))
        yield v, label_view("v2", label), langs, paths


# ---------------------------------------------------------------- main

SHORTS_DIR = ROOT / "site" / "seed-shorts"
DEV_DIR = ROOT / "site" / "seed-dev"
# needs site/migrations 0002 (live_*) and 0004 (label_v … facts, mfk) applied first; Shorts rows also 0006 (is_short)
VCOLS = ["video_id", "channel_id", "title", "description", "published_at", "duration_sec", "view_count",
         "has_caption", "thumbnail", "tier", "band_rank", "content_type", "is_commercial", "fashion_relevance",
         "evergreen", "quality", "summary_en", "summary_zh", "sub_langs", "live_status", "scheduled_start",
         "actual_start", "label_v", "channel_only", "reup", "cats", "shelf", "facts", "mfk"]
SCOLS = VCOLS + ["is_short", "fetched_at"]  # Shorts rows (stream "videos_shorts")
FCOLS = ["rowid", "video_id", "title", "description", "summary_en", "summary_zh"]


def video_values(v: dict, lv: dict, ch: dict, langs: list[str], desc: str) -> list:
    """One videos row in VCOLS order."""
    return [
        v["video_id"], v["channel_id"], v.get("title"), desc, v.get("published_at"), as_int(v.get("duration_sec")),
        as_int(v.get("view_count")), as_int(v.get("has_caption")), v.get("thumbnail"), ch.get("tier"),
        db.band_rank(ch.get("band")), lv["fmt"], lv["is_commercial"], lv["rel"], lv["evergreen"],
        lv["quality"], lv["summary_en"], lv["summary_zh"], ",".join(langs) or None,
        v.get("live_status") or "none", v.get("scheduled_start"), v.get("actual_start"),
        lv["pv"], lv["channel_only"], lv["reup"], ",".join(lv["cats"]) or None, lv["shelf"], lv["facts"],
        as_bool_int(v.get("made_for_kids")),
    ]


def fts_values(v: dict, lv: dict, desc: str, args) -> list:
    # v2 has no summaries, so the summary_en column carries the names line (houses, designers, seasons …)
    return [fts_rowid(v["video_id"]), v["video_id"], cjk_split(v.get("title")), cjk_split(desc[: args.fts_desc_max]),
            cjk_split(lv["summary_en"] or lv["facts"]), cjk_split(lv["summary_zh"])]


def video_slugs(lv: dict) -> list[tuple[str, str, str, str | None]]:
    """(slug, etype, name, role) per name of one video, one row per slug (export_d1: the first key wins)."""
    out, seen = [], set()
    for etype, name, role in lv["entities"]:
        slug = slugify(name)
        if not slug or slug in seen:
            continue
        seen.add(slug)
        role = " ".join(str(role).split())[:32] or None if role else None
        out.append((slug, etype, name, role))
    return out


def write_shorts(w: SeedWriter, con, args, by_id: dict, only: set[str] | None, links_path: Path) -> dict:
    """Shorts rows + FTS rows into w; their (slug, video_id, type, role) links to links_path (TSV). Returns stats."""
    st = {"n": 0, "labeled": 0, "unlabeled": 0, "channel_only": 0, "mfk_known": 0, "links": 0, "ids": [],
          "channels": set()}
    with links_path.open("w", encoding="utf-8") as lf:
        for v, lv in real_shorts(con, args, by_id, only):
            ch = by_id[v["channel_id"]]
            desc = (v.get("description") or "")[: args.desc_max]
            w.add("videos", SCOLS, video_values(v, lv, ch, [], desc) + [1, v.get("fetched_at")], stream="videos_shorts")
            w.add("video_fts", FCOLS, fts_values(v, lv, desc, args))
            for slug, etype, _name, role in video_slugs(lv):
                lf.write(f"{slug}\t{v['video_id']}\t{etype}\t{role or ''}\n")
                st["links"] += 1
            st["n"] += 1
            st["labeled" if lv["pv"] else "unlabeled"] += 1
            st["channel_only"] += lv["channel_only"]
            st["mfk_known"] += as_bool_int(v.get("made_for_kids")) is not None
            st["ids"].append(v["video_id"])
            st["channels"].add(v["channel_id"])
            if st["n"] % 50_000 == 0:
                print(f"  … {st['n']} Shorts", flush=True)
    return st


def read_links(path: Path):
    with path.open(encoding="utf-8") as f:
        for line in f:
            slug, vid, etype, role = line.rstrip("\n").split("\t")
            yield slug, vid, etype, role or None


def label_skipped_stmts(ids: list[str], shorts: bool = False) -> list[str]:
    stmts = []
    for chunk in (ids[i:i + 1500] for i in range(0, len(ids), 1500)):
        q = ",".join(sql_lit(x) for x in chunk)
        stmts.append(f"DELETE FROM video_fts WHERE rowid IN ({','.join(str(fts_rowid(x)) for x in chunk)});")
        stmts.append(f"DELETE FROM video_entities WHERE video_id IN ({q});")
        stmts.append(f"DELETE FROM videos WHERE video_id IN ({q}){' AND is_short = 1' if shorts else ''};")
    return stmts


def print_shorts(st: dict):
    sk = getattr(real_shorts, "skipped", {})
    by_reason = ", ".join(f"{k[6:]} {val}" for k, val in sorted(sk.items()) if k.startswith("label_"))
    dev = f", {st['unlabeled']} UNLABELED (dev)" if st["unlabeled"] else ""
    print(f"  Shorts: {st['n']} exported ({st['labeled']} with a {SHORTS_LABEL} label{dev})"
          f" from {len(st['channels'])} channels · channel-only {st['channel_only']} · made-for-kids known {st['mfk_known']}"
          f" · {st['links']} name links before the entity-page filter")
    print(f"    skipped by labels: {sk.get('label', 0)}{f' ({by_reason})' if by_reason else ''}, live/broken stream rows: "
          f"{sk.get('live', 0)}, not embeddable: {sk.get('not_embeddable', 0)}, excluded channels: {sk.get('excluded', 0)}, "
          f"unknown channel: {sk.get('channel', 0)}, unreadable label: {sk.get('bad_label', 0)}")


def main_shorts_only(args, con, out: Path, all_channels: list[dict], by_id: dict, only: set[str] | None, banner: str) -> int:
    """--shorts-only: the incremental Shorts import (see the module docstring)."""
    started = datetime.now(timezone.utc)
    # next top-up: labels written since a bit before this run's read began (a label committed while this run was
    # reading is not in its snapshot; the hour of overlap only re-upserts a few rows)
    next_since = (started - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    w = SeedWriter(out, int(args.max_file_mb * 1024 * 1024), banner)
    ex = excluded_shorts_sql(con, all_channels)
    if ex:
        w.raw_statements("excluded_shorts", "-- Shorts of channels marked excluded=1 in the pipeline DB: remove from D1\n", ex)
    links_path = out / ".short_links.tmp"
    st = write_shorts(w, con, args, by_id, only, links_path)
    w.close()
    w.raw_statements(
        "short_links",
        "-- Shorts -> entity pages: old links of these Shorts first, then names that have a page in this D1\n",
        short_links_sql(st["ids"], read_links(links_path)),
    )
    links_path.unlink()
    gone = getattr(real_shorts, "skipped_ids", [])
    if gone:
        w.raw_statements("label_skipped_shorts", "-- Shorts dropped by their label (com selling / rel 0): remove from D1\n",
                         label_skipped_stmts(gone, shorts=True))
    exported_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    meta_rows = {"shorts": str(st["n"]), "shorts_exported_at": exported_at, "shorts_labeled": str(st["labeled"])}
    if args.labels_since:  # a top-up adds to the earlier import: do not overwrite its totals
        meta_rows = {"shorts_topup": str(st["n"]), "shorts_topup_at": exported_at, "shorts_topup_since": args.labels_since}
    if st["unlabeled"]:
        meta_rows["shorts_dev_unlabeled"] = str(st["unlabeled"])
    w.raw("meta_shorts", "INSERT OR REPLACE INTO meta (key, value) VALUES\n"
          + ",\n".join(f"({sql_lit(k)},{sql_lit(val)})" for k, val in meta_rows.items()) + ";\n")
    total = sum(p.stat().st_size for p in w.files)
    print(f"exported Shorts ONLY (incremental) at {exported_at}: {len(w.files)} SQL files, {total / 1e6:.1f} MB -> {out}"
          + (f" (labels since {args.labels_since})" if args.labels_since else "")
          + f"\n  next top-up: python3 pipeline/export_d1.py --shorts-only --labels-since {next_since}")
    print_shorts(st)
    print(f"  label-dropped Shorts DELETEd: {len(gone)} · excluded-channel Shorts DELETE statements: {len(ex) // 3}")
    print(f"  rows: videos {w.rows.get('videos_shorts', 0)}, video_fts {w.rows.get('video_fts', 0)}")
    print("  apply AFTER site/migrations/0006_shorts.sql; long videos, channels and entities are not touched")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", type=Path, default=db.DB_PATH)
    ap.add_argument("--out", type=Path, default=None,
                    help="default site/seed (full), site/seed-shorts (--shorts-only), site/seed-dev (--dev-unlabeled-shorts)")
    ap.add_argument("--fixture", action="store_true", help="generate ~300 fake videos when the videos table is empty")
    ap.add_argument("--force-fixture", action="store_true", help="fixture even if real videos exist (UI work)")
    ap.add_argument("--fixture-count", type=int, default=300)
    ap.add_argument("--reset", action="store_true", help="also write 0000_reset.sql that empties every table")
    ap.add_argument("--reset-entities", action="store_true",
                    help="write 0000_reset.sql that empties only entities + video_entities (first v2 import: drops v1 "
                         "entity rows without touching videos, so embeddings stay)")
    ap.add_argument("--max-file-mb", type=float, default=4.8)
    ap.add_argument("--desc-max", type=int, default=1500, help="truncate descriptions stored in D1")
    ap.add_argument("--fts-desc-max", type=int, default=600, help="description chars indexed in FTS")
    ap.add_argument("--min-entity-count", type=int, default=2,
                    help="entities (pages) need this many listed videos; rarer names get no page and no video_entities rows")
    ap.add_argument("--shorts-only", action="store_true",
                    help="incremental: only the Shorts rows (UPSERT, keeps embedded_at; no long videos, no reset)")
    ap.add_argument("--no-shorts", action="store_true", help="full export without Shorts (the pre-0006 behaviour)")
    ap.add_argument("--labels-since", default="",
                    help="with --shorts-only: only Shorts whose v2s label was created at/after this ISO time (a top-up "
                         "import after an earlier one; e.g. the shorts_exported_at the previous run printed)")
    ap.add_argument("--dev-unlabeled-shorts", action="store_true",
                    help="LOCAL DEV ONLY: also Shorts without a v2s label (untagged, listed). Never import these remotely")
    # dev options: a quick local subset (channel rows are always exported in full)
    ap.add_argument("--limit-channels", type=int, default=0, help="dev: only videos of the first N channels (priority order)")
    ap.add_argument("--channel", action="append", default=[], help="dev: only videos of this channel id (repeatable)")
    ap.add_argument("--only-labeled", action="store_true", help="dev: only videos that have a v2 or v1 label")
    args = ap.parse_args()

    if args.shorts_only and (args.no_shorts or args.reset or args.reset_entities or args.fixture or args.force_fixture):
        print("--shorts-only cannot be combined with --no-shorts, --reset, --reset-entities or fixtures", file=sys.stderr)
        return 2
    if args.labels_since and (not args.shorts_only or args.dev_unlabeled_shorts or not ISO_Z_RE.match(args.labels_since)):
        print("--labels-since needs --shorts-only (without --dev-unlabeled-shorts) and a time like 2026-11-12T12:00:00Z",
              file=sys.stderr)
        return 2
    if not args.db.exists():
        print(f"no database at {args.db}", file=sys.stderr)
        return 1
    out: Path = args.out or (DEV_DIR if args.dev_unlabeled_shorts else SHORTS_DIR if args.shorts_only else SEED_DIR)
    banner = DEV_BANNER if args.dev_unlabeled_shorts else ""
    if args.dev_unlabeled_shorts:
        print("!! --dev-unlabeled-shorts: Shorts WITHOUT labels are included. LOCAL D1 ONLY, never --remote.", file=sys.stderr)
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*.sql"):
        old.unlink()

    con = open_ro(args.db)
    all_channels = load_channels(con)
    has_excluded = "excluded" in columns(con, "channels")
    channels = [c for c in all_channels if not is_excluded(c)]
    n_excluded = len(all_channels) - len(channels)
    by_id = {c["channel_id"]: c for c in all_channels}
    only = pick_channels(channels, args)
    if args.shorts_only:
        return main_shorts_only(args, con, out, all_channels, by_id, only, banner)
    n_videos_db = con.execute("SELECT COUNT(*) FROM videos").fetchone()[0]

    use_fixture = False
    if (args.fixture and n_videos_db == 0) or args.force_fixture:
        use_fixture = True
        source = fixture_videos(channels, out, args.fixture_count)
    else:
        if args.fixture:
            print(f"--fixture ignored: videos table has {n_videos_db} rows, exporting real data")
        source = real_videos(con, args, by_id, only)

    w = SeedWriter(out, int(args.max_file_mb * 1024 * 1024), banner)
    if args.reset:
        w.raw("reset", "-- empty every table before a full re-import (behavior tables bh_* are kept)\n"
              "DELETE FROM video_entities;\nDELETE FROM entities;\nDELETE FROM video_fts;\n"
              "DELETE FROM videos;\nDELETE FROM channels;\nDELETE FROM meta;\n", number=0)
    elif args.reset_entities:
        w.raw("reset", "-- empty the entity tables only (videos, FTS, embeddings and bh_* stay)\n"
              "DELETE FROM video_entities;\nDELETE FROM entities;\n", number=0)
    ex_sql = excluded_sql(con, all_channels)  # by channel: removes their Shorts too
    if ex_sql:
        w.raw("excluded", ex_sql)
    ch_number = w.reserve()  # channels file is written last (needs site_videos) but sorts first

    site_videos: dict[str, int] = {}
    ent: dict[str, Ent] = {}
    manifest: list[tuple[Path, str]] = []
    stats = {"v2": 0, "v1": 0, "unlabeled": 0, "channel_only": 0, "reup": 0, "mfk_known": 0}
    shelf_counts: dict[str, int] = {}
    # video_entities rows wait in a temp file until entity counts are final (--min-entity-count filter)
    ve_tmp_path = out / ".video_entities.tmp"
    ve_tmp = ve_tmp_path.open("w", encoding="utf-8")
    n = 0
    for v, lv, langs, paths in source:
        ch = by_id[v["channel_id"]]
        desc = (v.get("description") or "")[: args.desc_max]
        stats[lv["pv"] or "unlabeled"] += 1
        stats["channel_only"] += lv["channel_only"]
        stats["reup"] += lv["reup"]
        if lv["shelf"]:
            shelf_counts[lv["shelf"]] = shelf_counts.get(lv["shelf"], 0) + 1
        stats["mfk_known"] += as_bool_int(v.get("made_for_kids")) is not None
        w.add("videos", VCOLS, video_values(v, lv, ch, langs, desc))
        w.add("video_fts", FCOLS, fts_values(v, lv, desc, args))
        for slug, etype, name, role in video_slugs(lv):
            if not lv["channel_only"]:  # channel-only videos keep their chips but do not make or grow entity pages
                e = ent.get(slug)
                if e is None:
                    e = ent[slug] = Ent()
                e.add(etype, name, role)
            ve_tmp.write(f"{slug}\t{v['video_id']}\t{etype}\t{role or ''}\n")
        manifest.extend(paths)
        site_videos[v["channel_id"]] = site_videos.get(v["channel_id"], 0) + 1
        n += 1
        if n % 50_000 == 0:
            print(f"  … {n} videos, {len(ent)} names", flush=True)
    ve_tmp.close()

    # Shorts: rows now, links after the entity counts (they only link to pages that long videos made)
    short_links_path = out / ".short_links.tmp"
    sst = None
    if not use_fixture and not args.no_shorts:
        sst = write_shorts(w, con, args, by_id, only, short_links_path)

    # entities (counts known now): only names with >= --min-entity-count listed videos get a page
    n_ent = 0
    for slug, e in sorted(ent.items(), key=lambda kv: -kv[1].count):
        if e.count < args.min_entity_count:
            continue
        w.add("entities", ["slug", "type", "name", "count", "facets"], [slug, e.best_type(), e.best_name(), e.count, e.facets()])
        n_ent += 1
    keep = {slug for slug, e in ent.items() if e.count >= args.min_entity_count}
    n_ve = 0
    for slug, vid, etype, role in read_links(ve_tmp_path):
        if slug in keep:
            w.add("video_entities", ["slug", "video_id", "type", "role"], [slug, vid, etype, role])
            n_ve += 1
    ve_tmp_path.unlink()
    n_ve_shorts = 0
    if sst is not None:
        for slug, vid, etype, role in read_links(short_links_path):
            if slug in keep:
                w.add("video_entities", ["slug", "video_id", "type", "role"], [slug, vid, etype, role])
                n_ve_shorts += 1
        short_links_path.unlink()
    n_names = len(ent)
    del ent, keep

    ccols = ["channel_id", "handle", "name", "tier", "category", "language", "region", "gender", "kind", "band",
             "band_rank", "score", "subscribers", "video_count", "site_videos", "api_thumbnail", "why", "why_hant", "why_en"]
    to_hant = hant_converter()
    why_en = load_why_en()
    for c in channels:
        w.add("channels", ccols, [
            c["channel_id"], c.get("handle"), c.get("api_title") or c.get("name"), c.get("tier"), c.get("category"),
            c.get("language"), c.get("region"), c.get("gender"), c.get("kind"), c.get("band"),
            db.band_rank(c.get("band")), as_int(c.get("score")),
            as_int(c.get("api_subscribers")) or as_int(c.get("subscribers")),
            as_int(c.get("api_video_count")) or as_int(c.get("video_count")),
            site_videos.get(c["channel_id"], 0), c.get("api_thumbnail"), clean_why(c["why"]) if c.get("why") else None,
            to_hant(clean_why(c["why"])) if c.get("why") else None,
            why_en_of(c, why_en),
        ], number=ch_number)

    exported_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    meta_rows = {"exported_at": exported_at, "fixture": "1" if use_fixture else "0",
                 "videos": str(n), "channels": str(len(channels)), "entities": str(n_ent),
                 "labeled_v2": str(stats["v2"]), "labeled_v1": str(stats["v1"]),
                 "channel_only": str(stats["channel_only"])}
    if sst is not None:
        meta_rows.update(shorts=str(sst["n"]), shorts_exported_at=exported_at, shorts_labeled=str(sst["labeled"]))
        if sst["unlabeled"]:
            meta_rows["shorts_dev_unlabeled"] = str(sst["unlabeled"])
    for k, val in meta_rows.items():
        w.add("meta", ["key", "value"], [k, val])
    w.close()

    # videos their label now drops (com selling, rel 0, v1 rules): remove them if an older export put them in D1
    gone = getattr(real_videos, "skipped_ids", []) if not use_fixture else []
    if gone:
        w.raw_statements("label_skipped", "-- videos dropped by their label (export_d1.py label_view): remove from D1",
                         label_skipped_stmts(gone))
    gone_shorts = getattr(real_shorts, "skipped_ids", []) if sst is not None else []
    if gone_shorts:
        w.raw_statements("label_skipped_shorts", "-- Shorts dropped by their label (com selling / rel 0): remove from D1\n",
                         label_skipped_stmts(gone_shorts, shorts=True))

    if not use_fixture:
        manifest.extend(translation_paths(con))
    with (out / "r2_manifest.txt").open("w", encoding="utf-8") as f:
        f.write("# local file (relative to repo root)\tR2 key in the SUBS bucket. *.gz = gzip bytes; "
                "the Worker decompresses on read.\n")
        for src, key in manifest:
            try:
                rel = src.resolve().relative_to(ROOT)
            except ValueError:
                rel = src
            f.write(f"{rel}\t{key}\n")

    total = sum(p.stat().st_size for p in w.files)
    print(f"exported {'FIXTURE ' if use_fixture else ''}{n} videos, {len(channels)} channels, "
          f"{n_ent} entities (of {n_names} names; min {args.min_entity_count} videos), {n_ve} video_entities rows, "
          f"{len(manifest)} R2 objects")
    print(f"  {len(w.files)} SQL files, {total / 1e6:.1f} MB -> {out}")
    print(f"  labels: v2 {stats['v2']}, v1 {stats['v1']}, none {stats['unlabeled']} · channel-only {stats['channel_only']}"
          f" · reup {stats['reup']} · made-for-kids status known {stats['mfk_known']}")
    print("  shelves: " + ", ".join(f"{k} {shelf_counts.get(k, 0)}" for k in SHELVES))
    skipped = getattr(real_videos, "skipped", None)
    if skipped and not use_fixture:
        by_reason = ", ".join(f"{k[6:]} {val}" for k, val in sorted(skipped.items()) if k.startswith("label_"))
        print(f"  skipped by labels: {skipped['label']}{f' ({by_reason})' if by_reason else ''}, "
              f"unknown channel: {skipped['channel']}, "
              f"excluded channels' videos: {skipped['excluded']}, not embeddable: {skipped['not_embeddable']}, "
              f"live rows without status (stale; run pull_videos.py --refresh-live): {skipped['live_unknown']}")
        lc = getattr(real_videos, "live_counts", {})
        print(f"  live_status: " + ", ".join(f"{k} {lc.get(k, 0)}" for k in ("live", "upcoming", "archive", "none")))
    if sst is not None:
        print_shorts(sst)
        print(f"    {n_ve_shorts} Shorts -> entity page links (names with a page), {len(gone_shorts)} label-dropped Shorts DELETEd")
    print(f"  channels: {len(channels)} exported" + (f", {n_excluded} excluded (DELETEs in *_excluded.sql)"
          if has_excluded else " (no channels.excluded column yet)"))
    if n == 0 and not use_fixture:
        print("  note: videos table is empty; run with --fixture to generate local test videos")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
