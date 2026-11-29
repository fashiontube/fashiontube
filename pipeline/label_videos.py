#!/usr/bin/env python3
"""label_videos.py — AI labels for FashionTube videos. Python 3.14 stdlib only.

Per video the model gets: channel (name, tier + tier name, band, region, language), publish date,
duration, title, description (URLs shortened to their domain, then cut to 1500 chars) and the first
~1200 words of the transcript (original language, else English) when data/subs/<id>/<lang>.json.gz exists.
It returns one JSON label (schema in docs/LABELS.md), which is validated and canonicalised before it is
stored in `labels`. An invalid reply gets one repair call; still invalid -> row in `label_errors`.

Modes
  --mock (default)  no network. Labels are stored under prompt_version "<v>-mock" so they never block
                    or mix with real labels. --purge-mock removes them.
  --live            calls a paid model. Refuses to start unless --provider, --sample N, --max-usd X,
                    --price-in and --price-out are given and the provider env vars are set. Stops
                    dispatching before the running cost (+ in-flight worst case) would pass --max-usd.

Examples
  python3 pipeline/label_videos.py --status
  python3 pipeline/label_videos.py --sample 200                                  # mock-label the sample
  python3 pipeline/label_videos.py --sample 200 --estimate --price-in 0.10 --price-out 0.50
  python3 pipeline/label_videos.py --show-prompt VIDEO_ID
  python3 pipeline/label_videos.py --live --provider anthropic --sample 200 --max-usd 1 \\
      --price-in 0.10 --price-out 0.50 --concurrency 4 --rate 60

Resumable: rows already in `labels` (and in `label_errors`, unless --retry-errors) for the prompt version
are skipped. Ctrl-C stops dispatching, saves finished work, and exits; re-run to continue.
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import random
import re
import shutil
import statistics
import sys
import threading
import time
from collections import Counter, defaultdict
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db as ftdb  # noqa: E402
import llm  # noqa: E402

PROMPTS_DIR = Path(__file__).resolve().parent / "prompts"
DESC_CHARS = 1500
TRANSCRIPT_WORDS = 1200
TRANSCRIPT_CJK_CHARS = 1500          # CJK has no spaces; ~1500 chars ≈ the token cost of 1200 English words
ASSUMED_OUT_TOKENS = 350
MAX_LIST = 10
ELIGIBLE = "v.is_short=0 AND v.is_live=0 AND v.detail_fetched=1 AND v.channel_id NOT IN (SELECT channel_id FROM channels WHERE excluded=1)"
BAND_EN = {"主推": "featured", "收录": "listed", "候补": "waitlist"}   # the band in the label input: frozen (stored labels used it)

CONTENT_TYPES = ("runway", "review", "interview", "documentary", "tutorial", "history", "haul", "try-on",
                 "vlog", "news", "podcast", "lookbook", "campaign", "other")
SCORE_FIELDS = ("fashion_relevance", "evergreen", "quality")
LIST_FIELDS = ("topics", "houses", "designers", "people", "seasons", "eras", "garments", "techniques")
LABEL_KEYS = ("content_type", "is_commercial", *SCORE_FIELDS, "summary_en", "summary_zh", *LIST_FIELDS)

# ---------------------------------------------------------------- canonicalisation

HOUSE_ALIASES = {
    "christian dior": "Dior", "dior beauty": "Dior", "dior homme": "Dior", "dior men": "Dior", "maison dior": "Dior",
    "lv": "Louis Vuitton", "louis vuitton": "Louis Vuitton",
    "ysl": "Saint Laurent", "yves saint laurent": "Saint Laurent", "saint laurent paris": "Saint Laurent",
    "ysl beauty": "Saint Laurent", "saint laurent": "Saint Laurent",
    "margiela": "Maison Margiela", "maison martin margiela": "Maison Margiela", "martin margiela": "Maison Margiela",
    "cdg": "Comme des Garçons", "comme des garcons": "Comme des Garçons", "comme des garçons": "Comme des Garçons",
    "hermes": "Hermès", "hermès": "Hermès",
    "d&g": "Dolce & Gabbana", "dolce and gabbana": "Dolce & Gabbana", "dolce gabbana": "Dolce & Gabbana",
    "chanel beauty": "Chanel", "chanel": "Chanel",
    "celine": "Celine", "céline": "Celine", "bottega": "Bottega Veneta", "miumiu": "Miu Miu",
    "givenchy beauty": "Givenchy", "armani": "Giorgio Armani", "armani beauty": "Giorgio Armani",
    "mcqueen": "Alexander McQueen", "alexander mcqueen": "Alexander McQueen", "valentino garavani": "Valentino",
    "tom ford beauty": "Tom Ford", "acne": "Acne Studios", "apc": "A.P.C.", "a.p.c.": "A.P.C.",
    "mr porter": "Mr Porter", "mrporter": "Mr Porter", "net a porter": "Net-a-Porter", "net-a-porter": "Net-a-Porter",
    "h & m": "H&M", "h&m": "H&M", "hm": "H&M", "levis": "Levi's", "levi's": "Levi's", "levi strauss": "Levi's",
    "adidas": "adidas", "tnf": "The North Face", "the north face": "The North Face", "stussy": "Stüssy",
    "stüssy": "Stüssy", "bape": "Bape", "a bathing ape": "Bape", "air jordan": "Jordan", "jordan brand": "Jordan",
    "polo ralph lauren": "Ralph Lauren", "ralph lauren": "Ralph Lauren", "ssense": "SSENSE", "asos": "ASOS",
    "cos": "COS", "uniqlo": "Uniqlo", "mytheresa": "Mytheresa", "jw anderson": "JW Anderson",
    "j.w. anderson": "JW Anderson", "the row": "The Row", "dries": "Dries Van Noten",
}

SEASON_FORMS = re.compile(r"^(?:SS|FW)\d{2}$|^Couture (?:SS|FW)\d{2}$|^(?:Resort|Pre-Fall|Pre-Spring) \d{4}$")
NAMED_ERAS = {k.lower(): k for k in (
    "Victorian", "Edwardian", "Regency", "Georgian", "Elizabethan", "Tudor", "Renaissance", "Baroque", "Rococo",
    "Belle Époque", "Art Deco", "Art Nouveau", "Jazz Age", "Medieval", "Y2K")}
NAMED_ERAS["belle epoque"] = "Belle Époque"

_YEAR = r"'?(\d{4}|\d{2})(?:\s?[/-]\s?'?\d{2,4})?"


def _yy(y: str) -> str:
    return y[-2:]


def _yyyy(y: str) -> str:
    if len(y) == 4:
        return y
    return ("19" if int(y) > 40 else "20") + y


def norm_season(s: str) -> str | None:
    t = re.sub(r"\s+", " ", str(s).strip().replace("’", "'"))
    if SEASON_FORMS.match(t):
        return t
    t = t.lower()
    couture = "couture" in t
    t = re.sub(r"\b(haute )?couture\b", " ", t)
    t = re.sub(r"\b(collection|ready[- ]to[- ]wear|rtw|menswear|womenswear|men'?s|women'?s|show|season|"
               r"campaign)\b", " ", t)
    t = re.sub(r"\s+", " ", t).strip(" -,")
    c = "Couture " if couture else ""
    m = re.fullmatch(r"(ss|s/s|fw|f/w|aw|a/w)\s?" + _YEAR, t)
    if m:
        return f"{c}{'SS' if m.group(1)[0] == 's' else 'FW'}{_yy(m.group(2))}"
    words = r"(spring[ /-]?summer|fall[ /-]?winter|autumn[ /-]?winter|spring|summer|fall|autumn|winter)"
    m = re.fullmatch(words + r"\s?" + _YEAR, t) or re.fullmatch(r"(\d{4}|\d{2})\s" + words, t)
    if m:
        season, year = (m.group(1), m.group(2)) if not m.group(1)[0].isdigit() else (m.group(2), m.group(1))
        return f"{c}{'SS' if season.startswith(('spring', 'summer')) else 'FW'}{_yy(year)}"
    m = re.fullmatch(r"(resort|cruise|pre[- ]?fall|pre[- ]?spring)\s?" + _YEAR, t) \
        or re.fullmatch(r"(\d{4})\s(resort|cruise|pre[- ]?fall|pre[- ]?spring)", t)
    if m:
        kind, year = (m.group(1), m.group(2)) if not m.group(1)[0].isdigit() else (m.group(2), m.group(1))
        kind = {"resort": "Resort", "cruise": "Resort"}.get(kind, "Pre-Fall" if "fall" in kind else "Pre-Spring")
        return f"{kind} {_yyyy(year)}"
    return None


def norm_era(s: str) -> str | None:
    t = re.sub(r"\s+", " ", str(s).strip().lower().replace("’", "'")).removeprefix("the ")
    m = re.fullmatch(r"'?(\d)0'?s", t)
    if m:
        d = int(m.group(1))
        return f"{'20' if d <= 1 else '19'}{d}0s"
    m = re.fullmatch(r"(1\d|20)(\d)0'?s", t)
    if m:
        return f"{m.group(1)}{m.group(2)}0s"
    m = re.fullmatch(r"(1\d|20)(\d)\d", t)  # a single year -> its decade
    if m:
        return f"{m.group(1)}{m.group(2)}0s"
    m = re.fullmatch(r"(\d{1,2})(st|nd|rd|th)[- ]century", t)
    if m:
        return f"{m.group(1)}{m.group(2)} century"
    return NAMED_ERAS.get(t.removesuffix(" era").removesuffix(" period"))


def norm_house(s: str) -> str:
    t = re.sub(r"\s+", " ", s.strip())
    hit = HOUSE_ALIASES.get(t.lower())
    if hit:
        return hit
    if len(t) > 4 and t.isupper() and re.fullmatch(r"[A-Z ]+", t):   # CHANEL -> Chanel, PRADA -> Prada
        return t.title()
    return t


def _clean_list(val, fn=None, lower=False, dropped=None, field_name=""):
    out, seen = [], set()
    for x in val:
        if not isinstance(x, str):
            continue
        x = re.sub(r"\s+", " ", x).strip().strip(".,;")
        if not x:
            continue
        if lower:
            x = x.lower()
        if fn:
            y = fn(x)
            if y is None:
                if dropped is not None:
                    dropped.append(f"{field_name}:{x}")
                continue
            x = y
        k = x.casefold()
        if k not in seen:
            seen.add(k)
            out.append(x)
    return out[:MAX_LIST]


def _cjk_count(s: str) -> int:
    return sum(1 for ch in s if "぀" <= ch <= "ヿ" or "㐀" <= ch <= "鿿"
               or "가" <= ch <= "힯" or "豈" <= ch <= "﫿")


def extract_json(text: str):
    t = (text or "").strip()
    t = re.sub(r"<think>.*?</think>", "", t, flags=re.DOTALL).strip()  # Qwen3 thinking, if any leaks through
    t = re.sub(r"^```(?:json)?\s*", "", t)
    t = re.sub(r"\s*```$", "", t)
    try:
        return json.loads(t)
    except json.JSONDecodeError:
        pass
    i, j = t.find("{"), t.rfind("}")
    if i >= 0 and j > i:
        return json.loads(t[i:j + 1])
    raise json.JSONDecodeError("no JSON object found", t, 0)


def validate_label(obj) -> tuple[dict | None, list[str], list[str]]:
    """Return (clean_label, errors, dropped_values). errors non-empty -> invalid (repair or reject)."""
    if not isinstance(obj, dict):
        return None, ["reply is not a JSON object"], []
    errs, dropped = [], []
    missing = [k for k in LABEL_KEYS if k not in obj]
    if missing:
        errs.append("missing keys: " + ", ".join(missing))

    def bad(k: str, msg: str):           # a missing key is reported once above, not again per field
        if k in obj:
            errs.append(msg)
    out: dict = {}
    ct = obj.get("content_type")
    if isinstance(ct, str):
        ct = re.sub(r"[\s_]+", "-", ct.strip().lower())
        ct = {"tryon": "try-on", "try-ons": "try-on"}.get(ct, ct)
    if ct not in CONTENT_TYPES:
        bad("content_type", f"content_type must be one of {'|'.join(CONTENT_TYPES)}, got {obj.get('content_type')!r}")
    out["content_type"] = ct
    ic = obj.get("is_commercial")
    if isinstance(ic, str) and ic.strip().lower() in ("true", "false"):
        ic = ic.strip().lower() == "true"
    if not isinstance(ic, bool):
        bad("is_commercial", f"is_commercial must be true or false, got {obj.get('is_commercial')!r}")
    out["is_commercial"] = ic
    for k in SCORE_FIELDS:
        v = obj.get(k)
        if isinstance(v, str) and v.strip().isdigit():
            v = int(v.strip())
        if isinstance(v, float) and v.is_integer():
            v = int(v)
        if isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= 3:
            bad(k, f"{k} must be an integer 0-3, got {obj.get(k)!r}")
        out[k] = v
    se = obj.get("summary_en")
    se = re.sub(r"\s+", " ", se).strip() if isinstance(se, str) else se
    if not isinstance(se, str) or not se:
        bad("summary_en", "summary_en must be a non-empty string")
    elif len(se.split()) > 60:
        errs.append(f"summary_en has {len(se.split())} words, max 60")
    out["summary_en"] = se
    sz = obj.get("summary_zh")
    sz = sz.strip() if isinstance(sz, str) else sz
    if not isinstance(sz, str) or not sz:
        bad("summary_zh", "summary_zh must be a non-empty string")
    else:
        n = len(re.sub(r"\s", "", sz))
        if n > 80:
            errs.append(f"summary_zh has {n} characters, max 80")
        if _cjk_count(sz) == 0:
            errs.append("summary_zh must be written in Simplified Chinese")
    out["summary_zh"] = sz
    for k in LIST_FIELDS:
        v = obj.get(k)
        if v is None:
            v = []
        if not isinstance(v, list):
            errs.append(f"{k} must be a JSON array of strings")
            v = []
        if k == "houses":
            out[k] = _clean_list(v, norm_house)
        elif k == "seasons":
            out[k] = _clean_list(v, norm_season, dropped=dropped, field_name=k)
        elif k == "eras":
            out[k] = _clean_list(v, norm_era, dropped=dropped, field_name=k)
        elif k in ("topics", "garments", "techniques"):
            out[k] = _clean_list(v, lower=True)
        else:
            out[k] = _clean_list(v)
    return (None if errs else out), errs, dropped


def parse_label(text: str):
    try:
        obj = extract_json(text)
    except json.JSONDecodeError as e:
        return None, [f"reply is not valid JSON ({e.msg})"], []
    return validate_label(obj)


def repair_prompt(user: str, raw: str, errors: list[str]) -> str:
    return (f"{user}\n\n{llm.MockAdapter.REPAIR_MARKER}: {'; '.join(errors)}.\n"
            f"Previous reply (truncated):\n{(raw or '')[:1500]}\n\nReply again with only the corrected JSON object.")


# ---------------------------------------------------------------- prompt + inputs

class Prompt:
    def __init__(self, version: str):
        self.version = version
        self.path = PROMPTS_DIR / f"label_{version}.md"
        if not self.path.exists():
            sys.exit(f"prompt file not found: {self.path}")
        text = self.path.read_text("utf-8")
        m = re.search(r"^=== SYSTEM ===[ \t]*\n(.*?)^=== USER ===[ \t]*\n(.*)\Z", text, re.M | re.S)
        if not m:
            sys.exit(f"{self.path}: needs '=== SYSTEM ===' and '=== USER ===' lines")
        self.system = m.group(1).strip()
        self.user_tpl = m.group(2).strip()

    def render(self, slots: dict) -> str:
        return re.sub(r"\{\{(\w+)\}\}", lambda m: str(slots[m.group(1)]), self.user_tpl)


def est_tokens(s: str) -> int:
    """The spec's rough estimate: characters / 4."""
    return math.ceil(len(s) / 4)


def est_tokens_script(s: str) -> int:
    """Script-aware estimate: CJK ≈ 1 token/char, other non-Latin ≈ 0.5, the rest chars/4 (more honest for ja/ko/zh/ar)."""
    cjk = _cjk_count(s)
    other = sum(1 for ch in s if ord(ch) > 0x24F) - cjk
    return math.ceil((len(s) - cjk - other) / 4 + cjk + other * 0.5)


def tier_names() -> dict:
    """The tier names the label input carries: in Chinese, as every stored label was made with them (TIERS in
    verify_channels.py; the Worker's labeling has the same table, TIER_NAMES_ZH in site/src/ingest/label.ts)."""
    from verify_channels import TIERS
    return dict(TIERS)


URL_RE = re.compile(r"https?://(?:www\.)?([^/\s?#]+)\S*")


def clean_description(d: str | None) -> str:
    d = URL_RE.sub(lambda m: f"[{m.group(1)}]", d or "")
    d = re.sub(r"[ \t]+", " ", d)
    d = re.sub(r"\n\s*\n\s*\n+", "\n\n", d).strip()
    if len(d) > DESC_CHARS:
        d = d[:DESC_CHARS].rstrip() + " …"
    return d or "(none)"


def primary_lang(lang: str | None) -> str | None:
    p = (lang or "").replace("_", "-").split("-")[0].lower()
    return None if p in ("", "und", "zxx", "multi", "mul") else p


def fmt_duration(sec) -> str:
    if not sec:
        return "?"
    sec = int(sec)
    h, m, s = sec // 3600, sec % 3600 // 60, sec % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


@dataclass
class Ctx:
    con: object
    db_path: Path
    subs_dir: Path
    base: Path
    tiers: dict
    sample_path: Path | None = None


def _resolve(p: str, ctx: Ctx) -> Path | None:
    path = Path(p)
    cands = [path] if path.is_absolute() else [ftdb.ROOT / path, ctx.base / path, ctx.subs_dir / path, ctx.db_path.parent / path]
    for c in cands:
        if c.exists():
            return c
    return None


def find_transcript(ctx: Ctx, vid: str, orig: str | None):
    cands: dict[str, tuple[Path, int | None]] = {}
    for r in ctx.con.execute("SELECT lang, path, is_auto FROM subtitles WHERE video_id=? AND status='ok'", (vid,)):
        p = _resolve(r["path"], ctx) if r["path"] else None
        p = p or _resolve(str(ctx.subs_dir / vid / f"{r['lang']}.json.gz"), ctx)
        if p:
            cands[r["lang"]] = (p, r["is_auto"])
    d = ctx.subs_dir / vid
    if d.is_dir():
        for f in d.glob("*.json.gz"):
            cands.setdefault(f.name[:-len(".json.gz")], (f, None))

    def rank(lang, is_auto):
        pl = primary_lang(lang)
        if orig and lang.lower() == orig:
            base = 0
        elif orig and pl == orig:
            base = 1
        elif pl == "en":
            base = 2
        elif not orig:
            base = 3
        else:
            return None
        return (base, 1 if is_auto else 0, len(lang), lang)

    ranked = sorted((rank(l, a), l) for l, (_, a) in cands.items() if rank(l, a) is not None)
    if not ranked:
        return None
    lang = ranked[0][1]
    return lang, cands[lang][0]


def read_transcript(path: Path) -> tuple[str, bool | None]:
    with gzip.open(path, "rt", encoding="utf-8") as f:
        data = json.load(f)
    text = " ".join(str(l.get("t", "")).strip() for l in data.get("lines") or [] if l.get("t"))
    return re.sub(r"\s+", " ", text).strip(), data.get("is_auto")


@dataclass
class Job:
    vid: str
    user: str
    meta: dict
    stratum: str


VIDEO_SQL = """SELECT v.video_id, v.title, v.description, v.published_at, v.duration_sec, v.default_language,
  v.default_audio_language, c.name AS channel_name, c.api_title, c.tier, c.band, c.region, c.language AS channel_language
FROM videos v LEFT JOIN channels c ON c.channel_id = v.channel_id WHERE v.video_id = ?"""


def build_job(ctx: Ctx, prompt: Prompt, vid: str) -> Job | None:
    r = ctx.con.execute(VIDEO_SQL, (vid,)).fetchone()
    if not r:
        return None
    orig = primary_lang(r["default_audio_language"]) or primary_lang(r["default_language"]) \
        or primary_lang(r["channel_language"])
    meta: dict = {"orig_lang": orig, "transcript_lang": None}
    transcript, tinfo = "", "not available"
    found = find_transcript(ctx, vid, orig)
    if found:
        lang, path = found
        try:
            text, is_auto = read_transcript(path)
        except (OSError, ValueError, EOFError) as e:
            text, is_auto = "", None
            meta["transcript_error"] = f"{type(e).__name__}: {e}"[:200]
        if text:
            kind = "auto" if is_auto else ("manual" if is_auto is False else "")
            if _cjk_count(text) > 0.3 * len(text):
                transcript = text[:TRANSCRIPT_CJK_CHARS]
                total, used, unit = len(text), len(transcript), "chars"
            else:
                words = text.split()
                transcript = " ".join(words[:TRANSCRIPT_WORDS])
                total, used, unit = len(words), min(len(words), TRANSCRIPT_WORDS), "words"
            span = f"first {used} of {total} {unit}" if used < total else f"all {total} {unit}"
            tinfo = ", ".join(x for x in (lang, kind, span) if x)
            meta.update(transcript_lang=lang, transcript_auto=is_auto, transcript_used=used,
                        transcript_total=total, transcript_unit=unit)
    desc = clean_description(r["description"])
    band = ftdb.band_zh(r["band"]) or "?"   # the label input names the band as the first labels had it, whatever the list stores
    slots = {
        "channel_name": r["channel_name"] or r["api_title"] or "?",
        "tier": r["tier"] or "?",
        "tier_name": ctx.tiers.get(r["tier"] or "", ""),
        "band": f"{band}/{BAND_EN[band]}" if band in BAND_EN else band,
        "region": r["region"] or "?",
        "language": r["channel_language"] or "?",
        "published": (r["published_at"] or "?")[:10],
        "duration": fmt_duration(r["duration_sec"]),
        "title": re.sub(r"\s+", " ", r["title"] or "").strip() or "(untitled)",
        "description": desc,
        "transcript_info": tinfo,
        "transcript": transcript,
    }
    user = prompt.render(slots)
    meta["desc_chars"] = len(desc)
    meta["prompt_chars"] = len(prompt.system) + len(user)
    return Job(vid, user, meta, f"{band}/{r['tier'] or '?'}")


# ---------------------------------------------------------------- db helpers

def has_table(con, name: str) -> bool:
    return con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def migrate(con) -> list[str]:
    """Schema additions this script needs beyond db.SCHEMA. Adds only what is missing, so it is safe on every run."""
    done = []
    cols = {r[1] for r in con.execute("PRAGMA table_info(labels)")}
    if "input_meta" not in cols:
        con.execute("ALTER TABLE labels ADD COLUMN input_meta TEXT")   # JSON: transcript lang/words, dropped values
        done.append("labels.input_meta")
    if not has_table(con, "label_errors"):
        con.execute("""CREATE TABLE label_errors (
            video_id TEXT NOT NULL, prompt_version TEXT NOT NULL, model TEXT,
            error TEXT, raw TEXT, in_tokens INTEGER, out_tokens INTEGER, created_at TEXT,
            PRIMARY KEY (video_id, prompt_version))""")
        done.append("label_errors")
    con.commit()
    return done


def not_done_sql(con, retry_errors: bool) -> str:
    s = "NOT EXISTS (SELECT 1 FROM labels l WHERE l.video_id=v.video_id AND l.prompt_version=:pv)"
    if not retry_errors and has_table(con, "label_errors"):
        s += " AND NOT EXISTS (SELECT 1 FROM label_errors e WHERE e.video_id=v.video_id AND e.prompt_version=:pv)"
    return s


def filter_todo(con, ids: list[str], pv: str, retry_errors: bool) -> list[str]:
    keep = set()
    nd = not_done_sql(con, retry_errors)
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        ph = ",".join(f":id{j}" for j in range(len(chunk)))
        params = {"pv": pv, **{f"id{j}": x for j, x in enumerate(chunk)}}
        for (vid,) in con.execute(f"SELECT v.video_id FROM videos v WHERE v.video_id IN ({ph}) AND {ELIGIBLE} AND {nd}",
                                  params):
            keep.add(vid)
    return [x for x in ids if x in keep]


# ---------------------------------------------------------------- sample

def build_sample(con, n: int, seed: int) -> tuple[list[str], dict]:
    rows = con.execute(f"""SELECT v.video_id, COALESCE(c.band,'?'), COALESCE(c.tier,'?') FROM videos v
        LEFT JOIN channels c ON c.channel_id=v.channel_id WHERE {ELIGIBLE} ORDER BY v.video_id""").fetchall()
    strata: dict[tuple, list[str]] = defaultdict(list)
    for vid, band, tier in rows:
        strata[(band, tier)].append(vid)
    rng = random.Random(seed)
    keys = sorted(strata)
    n = min(n, len(rows))
    alloc = {k: 0 for k in keys}
    if n < len(keys):                       # fewer slots than strata: one each from n random strata
        for k in rng.sample(keys, n):
            alloc[k] = 1
    else:                                   # one per stratum, the rest proportional (largest remainder)
        for k in keys:
            alloc[k] = 1
        rest = n - len(keys)
        cap = {k: len(strata[k]) - 1 for k in keys}
        while rest > 0:
            live = [k for k in keys if cap[k] > 0]
            capsum = sum(cap[k] for k in live)
            if not capsum:
                break
            quota = {k: rest * cap[k] / capsum for k in live}
            give = {k: min(cap[k], int(quota[k])) for k in live}
            if not sum(give.values()):
                for k in sorted(live, key=lambda k: (-(quota[k] - int(quota[k])), k))[:rest]:
                    give[k] = 1
            for k, g in give.items():
                alloc[k] += g
                cap[k] -= g
            rest -= sum(give.values())
    ids = []
    for k in keys:
        ids += rng.sample(strata[k], alloc[k])
    rng.shuffle(ids)    # a budget stop part-way still leaves a spread across strata
    info = {f"{b}/{t}": [alloc[(b, t)], len(strata[(b, t)])] for (b, t) in keys}
    return ids, info


def load_or_build_sample(con, path: Path, n: int, seed: int, resample: bool, db_path: Path) -> list[str]:
    if path.exists() and not resample:
        d = json.loads(path.read_text("utf-8"))
        avail = con.execute(f"SELECT COUNT(*) FROM videos v WHERE {ELIGIBLE}").fetchone()[0]
        if d.get("n_requested") == n and d.get("seed") == seed and len(d["video_ids"]) >= min(n, avail):
            built_from = d.get("eligible_at_creation") or 0
            n_strata = sum(1 for v in (d.get("strata") or {}).values() if v and v[0])
            print(f"sample: reusing {len(d['video_ids'])} ids ({n_strata} band/tier strata) from {path}"
                  f" (created {d.get('created_at')} from {built_from:,} eligible)")
            if avail > 2 * max(built_from, 1):
                print(f"  NOTE: {avail:,} videos are eligible now, more than twice the pool this sample was drawn"
                      f" from. Add --resample for a fresh, wider sample (the old file is kept as a backup).")
            return d["video_ids"]
        print(f"sample: {path} has n={d.get('n')} of {d.get('n_requested')} requested, seed={d.get('seed')}"
              f" ({avail:,} eligible now); building a new one")
    if path.exists():
        backup = path.with_name(f"{path.stem}.prev-{time.strftime('%Y%m%d-%H%M%S')}.json")
        shutil.copy2(path, backup)
        print(f"sample: previous file kept as {backup}")
    ids, info = build_sample(con, n, seed)
    if not ids:
        print("sample: no eligible videos yet (videos table empty or no detail_fetched=1); nothing written")
        return []
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "created_at": ftdb.now_iso(), "seed": seed, "n_requested": n, "n": len(ids), "db": str(db_path),
        "eligible_at_creation": sum(v[1] for v in info.values()),
        "strata": info, "video_ids": ids}, ensure_ascii=False, indent=1), "utf-8")
    print(f"sample: {len(ids)} ids across {sum(1 for v in info.values() if v[0])} band/tier strata -> {path}")
    return ids


# ---------------------------------------------------------------- run machinery

def usd(in_t: float, out_t: float, pin: float | None, pout: float | None) -> float:
    return ((in_t * (pin or 0)) + (out_t * (pout or 0))) / 1e6


class Budget:
    """Reserve worst-case cost before each call, settle with real usage after. With max_usd set, a call is
    refused when spent + reserved + this call's worst case would exceed it, so the cap is never crossed."""

    def __init__(self, max_usd, pin, pout):
        self.max_usd, self.pin, self.pout = max_usd, pin, pout
        self.spent = self.reserved = 0.0
        self.exhausted = False
        self._lock = threading.Lock()

    def reserve(self, est_in: int, max_out: int):
        amt = usd(est_in * 1.25, max_out, self.pin, self.pout)
        with self._lock:
            if self.max_usd is not None and self.spent + self.reserved + amt > self.max_usd:
                self.exhausted = True
                return None
            self.reserved += amt
            return amt

    def settle(self, amt: float, in_t: int, out_t: int):
        with self._lock:
            self.reserved -= amt
            self.spent += usd(in_t, out_t, self.pin, self.pout)

    def release(self, amt: float):
        with self._lock:
            self.reserved -= amt


class RateLimiter:
    def __init__(self, per_min: float | None):
        self.interval = 60.0 / per_min if per_min else 0.0
        self._next = 0.0
        self._lock = threading.Lock()

    def wait(self):
        if not self.interval:
            return
        with self._lock:
            now = time.monotonic()
            t = max(now, self._next)
            self._next = t + self.interval
        if t > now:
            time.sleep(t - now)


@dataclass
class Result:
    vid: str
    status: str                       # ok | invalid | api_error | fatal | budget
    label: dict | None = None
    raw: str | None = None
    error: str | None = None
    in_t: int = 0
    out_t: int = 0
    calls: int = 0
    dropped: list = field(default_factory=list)


def label_one(adapter, system: str, job: Job, max_tokens: int, budget: Budget, limiter: RateLimiter) -> Result:
    res = Result(job.vid, "invalid")
    errors: list[str] = []
    for attempt in range(2):
        user = job.user if attempt == 0 else repair_prompt(job.user, res.raw, errors)
        hold = budget.reserve(est_tokens_script(system + user), max_tokens)
        if hold is None:
            if attempt == 0:
                res.status = "budget"
            else:
                res.error = "; ".join(errors) + " (repair skipped: budget)"
            return res
        limiter.wait()
        try:
            text, i, o = adapter.complete(system, user, max_tokens)
        except llm.LLMError as e:
            budget.release(hold)
            res.status, res.error = ("fatal" if e.status in (401, 403) else "api_error"), str(e)
            return res
        except Exception as e:  # noqa: BLE001 — keep the run alive, report it
            budget.release(hold)
            res.status, res.error = "api_error", llm.scrub(f"{type(e).__name__}: {e}")
            return res
        budget.settle(hold, i, o)
        res.in_t += i
        res.out_t += o
        res.calls += 1
        label, errors, dropped = parse_label(text)
        if not errors:
            res.status, res.label, res.dropped, res.raw = "ok", label, dropped, None
            return res
        res.raw = text
    res.error = "; ".join(errors)
    return res


def save_result(con, res: Result, store_pv: str, model: str, meta: dict):
    now = ftdb.now_iso()
    if res.status == "ok":
        m = dict(meta, calls=res.calls)
        if res.dropped:
            m["dropped"] = res.dropped
        con.execute("""INSERT OR REPLACE INTO labels (video_id, prompt_version, model, json, in_tokens, out_tokens,
                       created_at, input_meta) VALUES (?,?,?,?,?,?,?,?)""",
                    (res.vid, store_pv, model, json.dumps(res.label, ensure_ascii=False), res.in_t, res.out_t, now,
                     json.dumps(m, ensure_ascii=False)))
        con.execute("DELETE FROM label_errors WHERE video_id=? AND prompt_version=?", (res.vid, store_pv))
    elif res.status == "invalid":
        con.execute("""INSERT OR REPLACE INTO label_errors (video_id, prompt_version, model, error, raw, in_tokens,
                       out_tokens, created_at) VALUES (?,?,?,?,?,?,?,?)""",
                    (res.vid, store_pv, model, (res.error or "")[:1000], (res.raw or "")[:4000], res.in_t,
                     res.out_t, now))


def run(ctx: Ctx, args, prompt: Prompt, adapter, ids: list[str], store_pv: str, budget: Budget):
    limiter = RateLimiter(args.rate)
    log_path = ctx.base / "label.log"
    log = log_path.open("a", encoding="utf-8")
    counts: Counter = Counter()
    tok_in = tok_out = 0
    consecutive_api = 0
    stop_reason = None
    total = len(ids)
    it = iter(ids)
    inflight: dict = {}
    metas: dict = {}
    last_print = 0.0
    pool = ThreadPoolExecutor(max_workers=args.concurrency)
    print(f"run: {total} videos · {adapter.name} · prompt {prompt.version} -> labels.prompt_version={store_pv!r}"
          f" · concurrency {args.concurrency} · rate {args.rate or '∞'}/min"
          + (f" · cap ${args.max_usd}" if args.max_usd is not None else ""))

    def progress(force=False):
        nonlocal last_print
        if not force and time.monotonic() - last_print < 3:
            return
        last_print = time.monotonic()
        done = sum(counts.values())
        cost = f" · ${budget.spent:.4f}" + (f" / ${args.max_usd}" if args.max_usd is not None else "") \
            if (args.price_in is not None or args.price_out is not None) else ""
        print(f"  [{done}/{total}] ok {counts['ok']} · invalid {counts['invalid']} · api {counts['api_error']}"
              f" · in {tok_in:,} out {tok_out:,}{cost}", flush=True)

    try:
        while True:
            while stop_reason is None and len(inflight) < args.concurrency * 2 and not budget.exhausted:
                vid = next(it, None)
                if vid is None:
                    break
                job = build_job(ctx, prompt, vid)
                if job is None:
                    counts["missing"] += 1
                    continue
                metas[vid] = job.meta
                inflight[pool.submit(label_one, adapter, prompt.system, job, args.max_tokens, budget, limiter)] = vid
            if not inflight:
                break
            done, _ = wait(inflight, return_when=FIRST_COMPLETED)
            for fut in done:
                vid = inflight.pop(fut)
                res: Result = fut.result()
                counts[res.status] += 1
                tok_in += res.in_t
                tok_out += res.out_t
                save_result(ctx.con, res, store_pv, adapter.name, metas.pop(vid, {}))
                log.write(f"{ftdb.now_iso()} {store_pv} {vid} {res.status} in={res.in_t} out={res.out_t} "
                          f"calls={res.calls}{' ' + llm.scrub(res.error)[:300] if res.error else ''}\n")
                if res.status == "api_error":
                    consecutive_api += 1
                    print(f"  api error {vid}: {(res.error or '')[:200]}", flush=True)
                    if consecutive_api >= 5 and stop_reason is None:
                        stop_reason = "5 API errors in a row"
                elif res.status == "fatal":
                    stop_reason = stop_reason or f"auth/permission error: {(res.error or '')[:200]}"
                else:
                    consecutive_api = 0
            ctx.con.commit()
            log.flush()
            if budget.exhausted and stop_reason is None:
                stop_reason = f"budget: next call could pass --max-usd {args.max_usd}"
            progress()
    except KeyboardInterrupt:
        stop_reason = "interrupted (Ctrl-C)"
        for f in inflight:
            f.cancel()
        print("\n  interrupted: waiting for calls already running (Ctrl-C again to abort)…", flush=True)
        try:
            for fut in list(inflight):
                if fut.cancelled():
                    continue
                res = fut.result()
                counts[res.status] += 1
                tok_in += res.in_t
                tok_out += res.out_t
                save_result(ctx.con, res, store_pv, adapter.name, metas.pop(inflight[fut], {}))
        except KeyboardInterrupt:
            pass
        ctx.con.commit()
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
        log.close()
    progress(force=True)
    print(f"done{(' — stopped: ' + stop_reason) if stop_reason else ''}. "
          f"ok {counts['ok']} · invalid→label_errors {counts['invalid']} · api errors {counts['api_error']}"
          f" · budget-skipped {counts['budget']} · log {log_path}")
    if budget.pin is not None or budget.pout is not None:
        print(f"cost: ${budget.spent:.4f} for in {tok_in:,} + out {tok_out:,} tokens")
    return 1 if stop_reason and stop_reason.startswith("auth") else 0


# ---------------------------------------------------------------- commands

def cmd_status(ctx: Ctx, args):
    con = ctx.con
    q = lambda sql, *p: con.execute(sql, p).fetchone()[0]  # noqa: E731
    print(f"db: {ctx.db_path}")
    print(f"videos: {q('SELECT COUNT(*) FROM videos'):,} total · {q(f'SELECT COUNT(*) FROM videos v WHERE {ELIGIBLE}'):,}"
          f" eligible (long, not live, details fetched)")
    rows = con.execute("""SELECT prompt_version, COUNT(*), COALESCE(SUM(in_tokens),0), COALESCE(SUM(out_tokens),0),
        GROUP_CONCAT(DISTINCT model) FROM labels GROUP BY prompt_version ORDER BY prompt_version""").fetchall()
    if not rows:
        print("labels: none yet")
    for pv, n, ti, to, models in rows:
        print(f"labels {pv}: {n:,} rows · in {ti:,} · out {to:,} tok · avg {ti // max(n, 1):,}/{to // max(n, 1):,}"
              f" · models {models}")
        ct = con.execute("""SELECT json_extract(json,'$.content_type') c, COUNT(*) FROM labels WHERE prompt_version=?
            GROUP BY c ORDER BY 2 DESC""", (pv,)).fetchall()
        com = q("SELECT AVG(json_extract(json,'$.is_commercial')) FROM labels WHERE prompt_version=?", pv) or 0
        print("   types: " + ", ".join(f"{c} {k}" for c, k in ct) + f" · commercial {com:.0%}")
    if has_table(con, "label_errors"):
        for pv, n, ti, to in con.execute("""SELECT prompt_version, COUNT(*), COALESCE(SUM(in_tokens),0),
                COALESCE(SUM(out_tokens),0) FROM label_errors GROUP BY prompt_version"""):
            print(f"label_errors {pv}: {n:,} rows · in {ti:,} · out {to:,} tok (re-run with --retry-errors)")
    for pv in (args.prompt_version, args.prompt_version + "-mock"):
        left = con.execute(f"SELECT COUNT(*) FROM videos v WHERE {ELIGIBLE} AND {not_done_sql(con, False)}",
                           {"pv": pv}).fetchone()[0]
        print(f"remaining for {pv}: {left:,}")
    sp = ctx.sample_path
    if sp.exists():
        d = json.loads(sp.read_text("utf-8"))
        print(f"sample file: {sp} · n={d.get('n')} seed={d.get('seed')} created {d.get('created_at')}")


def cmd_estimate(ctx: Ctx, args, prompt: Prompt):
    con = ctx.con
    if args.sample:
        ids = load_or_build_sample(con, ctx.sample_path, args.sample, args.seed, args.resample, ctx.db_path)
        scope = f"sample of {len(ids)}"
    else:
        ids = [r[0] for r in con.execute(
            f"SELECT v.video_id FROM videos v WHERE {ELIGIBLE} AND {not_done_sql(con, False)}", {"pv": args.prompt_version})]
        scope = f"all {len(ids):,} eligible not yet labeled {args.prompt_version}"
    per: dict[str, list] = defaultdict(list)
    ins, ins_s, has_tr = [], [], 0
    for i, vid in enumerate(ids):
        job = build_job(ctx, prompt, vid)
        if not job:
            continue
        text = prompt.system + job.user
        a, b = est_tokens(text), est_tokens_script(text)
        ins.append(a)
        ins_s.append(b)
        per[job.stratum].append((a, b))
        has_tr += bool(job.meta.get("transcript_lang"))
        if len(ids) > 5000 and i % 5000 == 0:
            print(f"  …{i:,}/{len(ids):,}", flush=True)
    if not ins:
        print("estimate: no eligible videos (videos table empty or nothing with detail_fetched=1).")
        return
    out = args.assume_out
    n = len(ins)
    sys_t = est_tokens(prompt.system)
    print(f"estimate · prompt {prompt.version} · system prompt ≈{sys_t:,} tok · output assumed {out} tok/video")
    print(f"{scope}: transcripts {has_tr}/{n} ({has_tr / n:.0%})")
    print(f"  input tok/video (chars/4)   mean {statistics.mean(ins):,.0f} · median {statistics.median(ins):,.0f}"
          f" · min {min(ins):,} · max {max(ins):,}")
    print(f"  input tok/video (script-aware) mean {statistics.mean(ins_s):,.0f}")
    tin, tout, tin_s = sum(ins), n * out, sum(ins_s)
    price = args.price_in is not None and args.price_out is not None

    def money(i, o):
        return f" ≈ ${usd(i, o, args.price_in, args.price_out):,.4f}" if price else ""
    print(f"  totals: in {tin:,} + out {tout:,} tok{money(tin, tout)}"
          f"   (script-aware in {tin_s:,}{money(tin_s, tout)})")
    if args.sample:
        params = {"pv": args.prompt_version}
        rows = con.execute(f"""SELECT COALESCE(c.band,'?') || '/' || COALESCE(c.tier,'?') s, COUNT(*) FROM videos v
            LEFT JOIN channels c ON c.channel_id=v.channel_id WHERE {ELIGIBLE} AND {not_done_sql(con, False)}
            GROUP BY s""", params).fetchall()
        mean_all = (statistics.mean(ins), statistics.mean(ins_s))
        ei = es = cnt = 0
        for s, k in rows:
            vals = per.get(s)
            ma = (statistics.mean(v[0] for v in vals), statistics.mean(v[1] for v in vals)) if vals else mean_all
            ei += ma[0] * k
            es += ma[1] * k
            cnt += k
        eo = cnt * out
        print(f"extrapolated to {cnt:,} eligible videos not yet labeled {args.prompt_version} (stratified by band×tier):")
        print(f"  in {ei:,.0f} + out {eo:,} tok{money(ei, eo)}   (script-aware in {es:,.0f}{money(es, eo)})")
    if not price:
        print("  (add --price-in and --price-out, USD per 1M tokens, to see cost)")
    print("  not included: repair calls (≤1 extra call per invalid reply) and any thinking/reasoning tokens"
          " the model bills as output.")


def cmd_show_prompt(ctx: Ctx, prompt: Prompt, vid: str):
    job = build_job(ctx, prompt, vid)
    if not job:
        sys.exit(f"video {vid} not found")
    print("=== SYSTEM ===\n" + prompt.system + "\n=== USER ===\n" + job.user)
    t = prompt.system + job.user
    print(f"\n--- {len(t):,} chars · ≈{est_tokens(t):,} tok (chars/4) · ≈{est_tokens_script(t):,} tok (script-aware)"
          f" · meta {json.dumps(job.meta, ensure_ascii=False)}")


def live_preflight(args):
    need = []
    if not args.provider:
        need.append("--provider openai-compat|anthropic")
    if not args.sample:
        need.append("--sample N (live runs only on the saved sample)")
    if args.max_usd is None or args.max_usd <= 0:
        need.append("--max-usd X (> 0)")
    if args.price_in is None or args.price_out is None:
        need.append("--price-in and --price-out (USD per 1M tokens) so the running cost can be enforced")
    if args.limit or args.all:
        need.append("no --limit/--all with --live")
    if args.provider:
        miss = llm.missing_env(args.provider)
        if miss:
            need.append("env vars set: " + ", ".join(miss))
    if need:
        print("refusing --live. Needed:\n  - " + "\n  - ".join(need), file=sys.stderr)
        sys.exit(2)


def main(argv=None):
    ap = argparse.ArgumentParser(description="FashionTube AI labeling. Default --mock.",
                                 formatter_class=argparse.RawDescriptionHelpFormatter, epilog=__doc__.split("Examples")[1])
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--mock", action="store_true", help="offline fake labels (default)")
    mode.add_argument("--live", action="store_true", help="call a paid model (strict preconditions)")
    ap.add_argument("--provider", choices=("openai-compat", "anthropic"), help="live provider")
    ap.add_argument("--sample", type=int, metavar="N", help="stratified sample of N (saved, reused if same N+seed)")
    ap.add_argument("--seed", type=int, default=20261103)
    ap.add_argument("--resample", action="store_true", help="rebuild the sample file even if N+seed match")
    ap.add_argument("--limit", type=int, metavar="N", help="mock: label the first N eligible by channel priority")
    ap.add_argument("--all", action="store_true", help="mock: label every eligible video")
    ap.add_argument("--estimate", action="store_true", help="token/cost estimate only, no API calls")
    ap.add_argument("--price-in", type=float, metavar="USD", help="USD per 1M input tokens")
    ap.add_argument("--price-out", type=float, metavar="USD", help="USD per 1M output tokens")
    ap.add_argument("--assume-out", type=int, default=ASSUMED_OUT_TOKENS, help="output tokens/video for --estimate")
    ap.add_argument("--max-usd", type=float, metavar="X", help="hard spend cap (required for --live)")
    ap.add_argument("--concurrency", type=int, default=4, metavar="K")
    ap.add_argument("--rate", type=float, metavar="N", help="max calls per minute (live default 60, mock unlimited)")
    ap.add_argument("--max-tokens", type=int, default=800, help="max output tokens per call")
    ap.add_argument("--prompt-version", default="v1")
    ap.add_argument("--retry-errors", action="store_true", help="also retry videos in label_errors")
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--show-prompt", metavar="VIDEO_ID", help="print the exact prompt for one video")
    ap.add_argument("--purge-mock", action="store_true", help="delete mock labels (prompt_version *-mock)")
    ap.add_argument("--db", metavar="PATH", help=f"SQLite file (default {ftdb.DB_PATH})")
    ap.add_argument("--subs-dir", metavar="PATH", help="subtitle dir (default data/subs, or <db dir>/subs with --db)")
    ap.add_argument("--sample-file", metavar="PATH", help="default data/label_sample.json, or <db dir>/… with --db")
    ap.add_argument("--mock-bad-every", type=int, default=0, metavar="N", help=argparse.SUPPRESS)
    args = ap.parse_args(argv)

    db_path = Path(args.db).expanduser().resolve() if args.db else ftdb.DB_PATH
    default_db = db_path == ftdb.DB_PATH.resolve()
    base = ftdb.DATA if default_db else db_path.parent
    con = ftdb.connect(db_path)
    ctx = Ctx(con=con, db_path=db_path, base=base, tiers=tier_names(),
              subs_dir=Path(args.subs_dir).expanduser() if args.subs_dir else (ftdb.SUBS_DIR if default_db else base / "subs"),
              sample_path=Path(args.sample_file).expanduser() if args.sample_file else base / "label_sample.json")
    prompt = Prompt(args.prompt_version)

    if args.status:
        return cmd_status(ctx, args)
    if args.show_prompt:
        return cmd_show_prompt(ctx, prompt, args.show_prompt)
    if args.estimate:
        return cmd_estimate(ctx, args, prompt)
    if args.purge_mock:
        if has_table(con, "label_errors"):
            con.execute("DELETE FROM label_errors WHERE prompt_version LIKE '%-mock'")
        n = con.execute("DELETE FROM labels WHERE prompt_version LIKE '%-mock'").rowcount
        con.commit()
        print(f"purged {n} mock label rows")
        return 0

    if args.live:
        live_preflight(args)
    elif not (args.sample or args.limit or args.all):
        ap.error("choose what to label: --sample N, --limit N or --all (or use --status / --estimate)")
    added = migrate(con)
    if added:
        print("schema: added " + ", ".join(added))
    store_pv = args.prompt_version if args.live else args.prompt_version + "-mock"
    if args.sample:
        ids = load_or_build_sample(con, ctx.sample_path, args.sample, args.seed, args.resample, db_path)
        todo = filter_todo(con, ids, store_pv, args.retry_errors)
        print(f"sample: {len(ids)} ids · {len(ids) - len(todo)} already done for {store_pv} · {len(todo)} to label")
    else:
        sql = (f"SELECT v.video_id FROM videos v LEFT JOIN channels c ON c.channel_id=v.channel_id WHERE {ELIGIBLE} "
               f"AND {not_done_sql(con, args.retry_errors)} ORDER BY {ftdb.channel_priority_sql()}, v.published_at DESC")
        if args.limit:
            sql += f" LIMIT {int(args.limit)}"
        todo = [r[0] for r in con.execute(sql, {"pv": store_pv})]
    if not todo:
        print("nothing to label.")
        return 0

    if args.live:
        args.rate = 60 if args.rate is None else args.rate
        try:
            adapter = llm.make_adapter(args.provider)
        except llm.LLMError as e:
            sys.exit(f"refusing --live: {e}")
        jobs_est = [build_job(ctx, prompt, v) for v in todo]
        est_in = sum(est_tokens_script(prompt.system + j.user) for j in jobs_est if j)
        est = usd(est_in, len(todo) * args.assume_out, args.price_in, args.price_out)
        print(f"pre-flight: {len(todo)} videos · ≈{est_in:,} in + {len(todo) * args.assume_out:,} out tok"
              f" ≈ ${est:.4f} (cap ${args.max_usd})")
    else:
        adapter = llm.MockAdapter(bad_every=args.mock_bad_every)
    budget = Budget(args.max_usd, args.price_in, args.price_out)
    return run(ctx, args, prompt, adapter, todo, store_pv, budget)


if __name__ == "__main__":
    sys.exit(main() or 0)
