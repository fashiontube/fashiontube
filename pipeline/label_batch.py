#!/usr/bin/env python3
"""label_batch.py — v2 labels (objective facts only) via the Claude Message Batches API.

Model claude-haiku-5-5, thinking off, effort low, 20 long videos (or 30 Shorts) per request, the v2
system prompt cached. Batch pricing is half the standard rate. Labels go to the `labels` table with
prompt_version 'v2' (Shorts: 'v2s'); failures go to `label_errors`. Field spec: prompts/label_v2.md.

Run with the project venv (needs the `anthropic` SDK) and ANTHROPIC_API_KEY in the environment:
  .venv/bin/python pipeline/label_batch.py --status
  .venv/bin/python pipeline/label_batch.py --estimate 200            # build 10 requests, count tokens (free)
  .venv/bin/python pipeline/label_batch.py --sync 2 --max-usd 0.5     # 2 requests now, standard price, prints labels
  .venv/bin/python pipeline/label_batch.py --submit --requests 70000 --max-usd 95
  .venv/bin/python pipeline/label_batch.py --collect [--wait]         # fetch finished batches into the DB
  add --shorts to work on Shorts instead of long videos.

Budget: every submit refuses to go past --max-usd counting money already spent (from real usage of
collected batches and sync runs) plus an estimate for batches still in flight.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db as ftdb  # noqa: E402
import label_videos as lv  # noqa: E402

MODEL = "claude-haiku-5-5"
PROMPT_FILE = Path(__file__).resolve().parent / "prompts" / "label_v2.md"
PRICE = {"in": 0.10, "cache_write": 0.125, "cache_read": 0.01, "out": 0.50}   # USD per M tokens, prompts <= 100k
BATCH_FACTOR = 0.5
DEFAULT_COST_PER_VIDEO = 0.00008          # measured 11-09 on 40 videos at batch price ($0.0000763), rounded up

MODES = {
    "long": {"pv": "v2", "per_req": 20, "desc": 1000, "max_tokens": 12000, "short": 0},
    "shorts": {"pv": "v2s", "per_req": 30, "desc": 300, "max_tokens": 12000, "short": 1},
}

FMT = {"runway", "backstage", "interview", "documentary", "tutorial", "review", "history", "news", "campaign",
       "lookbook", "lecture", "podcast", "vlog", "haul", "tryon", "grwm", "street_style", "red_carpet", "event",
       "fashion_film", "compilation", "other"}
COM = {"none", "selling", "sponsored", "brand_ad"}
USE = {"shows", "learn", "inspiration", "industry", "shopping", "entertainment"}
LVL = {"general", "beginner", "intermediate", "professional"}
TIME = {"breaking", "seasonal", "timeless"}
GEN = {"women", "men", "unisex", "kids", "mixed", "na"}
ENUM_LISTS = {
    "cat": {"apparel", "footwear", "bags", "jewelry", "watches", "eyewear", "accessories", "lingerie", "swimwear",
            "bridal", "makeup", "skincare", "haircare", "fragrance", "nails"},
    "tier": {"couture", "luxury", "designer", "contemporary", "high_street", "vintage", "secondhand", "diy"},
    "themes": {"business", "sustainability", "technology", "culture", "history", "craft", "body_inclusivity",
               "celebrity", "education", "art"},
    "biz": {"earnings", "acquisition", "appointment", "retail", "supply_chain", "labor", "legal", "marketing", "funding"},
    "body": {"plus_size", "petite", "tall", "mature", "teen", "pregnancy"},
}
ENUM_ONE = {
    "live": {"runway", "launch", "talk", "tutorial", "chat", "shopping", "other"},
    "milestone": {"debut", "farewell", "anniversary", "retrospective", "collab_launch"},
    "price": {"budget", "mid", "premium", "luxury"},
}
PEOPLE_ROLES = {"model", "celebrity", "stylist", "photographer", "journalist", "editor", "creator", "makeup_artist",
                "hairstylist", "artisan", "executive", "academic", "host", "other"}
CREDIT_ROLES = {"stylist", "casting", "set_design", "hair", "makeup", "music", "director", "photographer",
                "choreography", "creative_director", "other"}
STANCE = {"positive", "negative", "mixed", "neutral"}
TEXT_LISTS = ("designers", "events", "products", "refs", "collabs", "retailers", "markets", "music")
LOWER_LISTS = ("items", "materials", "techniques", "styles", "regions", "topics", "skin", "look")
BOOLS = ("reup", "nsfw", "diy")
STRINGS = ("venue", "city")


def load_system() -> str:
    text = PROMPT_FILE.read_text("utf-8")
    return text.split("=== SYSTEM ===", 1)[1].strip()


# ---------------------------------------------------------------- db

def migrate(con) -> None:
    lv.migrate(con)
    con.execute("""CREATE TABLE IF NOT EXISTS label_batches (
        batch_id TEXT PRIMARY KEY, pv TEXT, created_at TEXT, n_requests INTEGER, n_videos INTEGER,
        status TEXT, collected_at TEXT, cost REAL, in_tok INTEGER, cache_w INTEGER, cache_r INTEGER, out_tok INTEGER,
        ok INTEGER, failed INTEGER)""")
    con.execute("""CREATE TABLE IF NOT EXISTS label_batch_reqs (
        custom_id TEXT PRIMARY KEY, batch_id TEXT, video_ids TEXT)""")
    con.execute("CREATE INDEX IF NOT EXISTS idx_lbr_batch ON label_batch_reqs(batch_id)")
    con.execute("""CREATE TABLE IF NOT EXISTS label_spend (
        id INTEGER PRIMARY KEY, kind TEXT, ref TEXT, requests INTEGER, cost REAL, created_at TEXT)""")
    con.commit()


def eligible_sql(mode: dict) -> str:
    return (f"v.is_short={mode['short']} AND v.is_live=0 AND v.detail_fetched=1 "
            "AND COALESCE(v.privacy,'public')='public' AND COALESCE(v.embeddable,1)=1 "
            "AND COALESCE(v.duration_sec,0)>0 AND COALESCE(c.excluded,0)=0")


def pending_ids(con, pv: str) -> set[str]:
    out: set[str] = set()
    for (ids,) in con.execute("""SELECT r.video_ids FROM label_batch_reqs r JOIN label_batches b USING(batch_id)
                                 WHERE b.pv=? AND b.collected_at IS NULL""", (pv,)):
        out.update(json.loads(ids))
    return out


def todo_ids(con, mode: dict, limit: int) -> list[str]:
    pv = mode["pv"]
    skip = pending_ids(con, pv)
    q = f"""SELECT v.video_id FROM videos v JOIN channels c ON c.channel_id=v.channel_id
            WHERE {eligible_sql(mode)}
              AND NOT EXISTS (SELECT 1 FROM labels l WHERE l.video_id=v.video_id AND l.prompt_version=?)
              AND NOT EXISTS (SELECT 1 FROM label_errors e WHERE e.video_id=v.video_id AND e.prompt_version=?)
            ORDER BY {ftdb.channel_priority_sql().replace('band', 'c.band').replace('score', 'c.score')
                      .replace('subscribers', 'c.subscribers')}, v.channel_id, v.published_at DESC"""
    out = []
    for (vid,) in con.execute(q, (pv, pv)):
        if vid in skip:
            continue
        out.append(vid)
        if len(out) >= limit:
            break
    return out


VIDEO_SQL = """SELECT v.video_id, v.channel_id, v.title, v.description, v.tags, v.published_at, v.duration_sec, v.list_source,
  c.name AS ch, c.api_title, c.tier, c.region, c.language FROM videos v JOIN channels c ON c.channel_id=v.channel_id
  WHERE v.video_id=?"""


_BOILER: dict[str, set[str]] = {}


def _norm_line(line: str) -> str:
    return re.sub(r"\s+", " ", lv.URL_RE.sub(lambda m: f"[{m.group(1)}]", line)).strip()


def boilerplate(con, channel_id: str) -> set[str]:
    """Description lines repeated in >=40% of a channel's videos (social links, 'about us' blurbs)."""
    if channel_id not in _BOILER:
        descs = [r[0] or "" for r in con.execute(
            "SELECT description FROM videos WHERE channel_id=? ORDER BY published_at DESC LIMIT 200", (channel_id,))]
        counts: dict[str, int] = {}
        for d in descs:
            for line in {_norm_line(x) for x in d.splitlines()}:
                if len(line) >= 8:
                    counts[line] = counts.get(line, 0) + 1
        need = max(3, int(0.4 * len(descs)))
        _BOILER[channel_id] = {k for k, n in counts.items() if n >= need} if len(descs) >= 5 else set()
    return _BOILER[channel_id]


def video_line(con, vid: str, mode: dict, tiers: dict) -> str:
    r = con.execute(VIDEO_SQL, (vid,)).fetchone()
    skip = boilerplate(con, r["channel_id"])
    lines = [_norm_line(x) for x in (r["description"] or "").splitlines()]
    desc = "\n".join(x for x in lines if x and x not in skip).strip()
    if len(desc) > mode["desc"]:
        desc = desc[:mode["desc"]].rstrip() + " …"
    try:
        tags = [t for t in json.loads(r["tags"] or "[]")][:8]
    except ValueError:
        tags = []
    o = {"id": vid, "ch": r["ch"] or r["api_title"] or "?",
         "tier": f"{r['tier'] or '?'} {tiers.get(r['tier'] or '', '')}".strip(),
         "region": r["region"] or "", "lang": r["language"] or "",
         "pub": (r["published_at"] or "")[:7], "dur": lv.fmt_duration(r["duration_sec"]),
         "title": re.sub(r"\s+", " ", r["title"] or "").strip()}
    if r["list_source"] == "UULV":
        o["live"] = 1
    if tags:
        o["tags"] = tags
    if desc:
        o["desc"] = desc
    return json.dumps(o, ensure_ascii=False, separators=(",", ":"))


def build_params(con, ids: list[str], mode: dict, system: str, tiers: dict) -> dict:
    lines = [video_line(con, v, mode, tiers) for v in ids]
    return {
        "model": MODEL,
        "max_tokens": mode["max_tokens"],
        "system": [{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}],
        "thinking": {"type": "disabled"},
        "output_config": {"effort": "low"},
        "messages": [{"role": "user", "content": f"{len(lines)} videos:\n" + "\n".join(lines)}],
    }


# ---------------------------------------------------------------- validation

def _list(val, fn=None, cap=8):
    if not isinstance(val, list):
        return []
    out, seen = [], set()
    for x in val:
        if not isinstance(x, str):
            continue
        x = re.sub(r"\s+", " ", x).strip()
        if fn:
            x = fn(x)
        if not x or x.lower() in seen:
            continue
        seen.add(x.lower())
        out.append(x)
    return out[:cap]


FMT_SYN = {"behind_the_scenes": "backstage", "bts": "backstage", "making_of": "backstage", "q&a": "interview",
           "qa": "interview", "talk": "lecture", "panel": "lecture", "show": "runway", "presentation": "runway",
           "fashion_show": "runway", "film": "fashion_film", "short_film": "fashion_film", "unboxing": "haul",
           "try_on_haul": "tryon", "street_snap": "street_style", "advertisement": "campaign", "ad": "campaign",
           "commercial": "campaign", "trailer": "campaign", "teaser": "campaign", "how_to": "tutorial",
           "makeover": "tutorial", "transformation": "tutorial", "documentary_series": "documentary"}
PEOPLE_SYN = {"athlete": "celebrity", "actor": "celebrity", "actress": "celebrity", "singer": "celebrity",
              "musician": "celebrity", "rapper": "celebrity", "artist": "other", "influencer": "creator",
              "youtuber": "creator", "blogger": "creator", "content_creator": "creator", "ceo": "executive",
              "founder": "executive", "president": "executive", "professor": "academic", "curator": "academic",
              "historian": "academic", "researcher": "academic", "presenter": "host", "hair_stylist": "hairstylist",
              "makeup": "makeup_artist", "mua": "makeup_artist", "craftsman": "artisan", "craftsperson": "artisan"}
PEOPLE_TO_DESIGNERS = {"designer", "creative_director", "fashion_designer", "jewelry_designer", "founder_designer"}
PEOPLE_TO_CREDITS = {"director": "director", "film_director": "director", "choreographer": "choreography",
                     "composer": "music", "set_designer": "set_design", "casting_director": "casting"}
CREDIT_SYN = {"makeup_artist": "makeup", "mua": "makeup", "hairstylist": "hair", "hair_stylist": "hair",
              "styling": "stylist", "fashion_stylist": "stylist", "set_designer": "set_design", "set": "set_design",
              "composer": "music", "music_director": "music", "sound": "music", "choreographer": "choreography",
              "casting_director": "casting", "photography": "photographer", "film_director": "director",
              "creative_direction": "creative_director"}
FASHION_GOODS = {"watches", "jewelry", "eyewear", "bags", "footwear"}
MEDIA_TIERS = "DEFGHJS"
_MEDIA: set[str] = set()
_MEDIA_EXTRA = {"vogue", "elle", "harper's bazaar", "bazaar", "gq", "cosmopolitan", "marie claire", "i-d", "dazed",
                "w magazine", "wwd", "business of fashion", "the business of fashion", "hypebeast", "highsnobiety",
                "allure", "instyle", "glamour", "teen vogue", "esquire", "l'officiel", "numéro", "numero", "vanity fair",
                "the cut", "refinery29", "byrdie", "nylon", "paper magazine", "interview magazine", "032c", "kaltblut"}
_MEDIA_WORDS = re.compile(r"\b(magazine|mag|official|tv|channel|uk|us|usa|india|japan|korea|china|france|italia|italy|"
                          r"germany|deutschland|españa|spain|mexico|méxico|brasil|brazil|arabia|australia|taiwan|"
                          r"thailand|philippines|singapore|hong kong|ukraine|russia|polska|türkiye|turkey|netherlands|"
                          r"nederland|portugal|czechoslovakia|greece|hellas|middle east|com)\b", re.I)


def _media_key(name: str) -> str:
    k = _MEDIA_WORDS.sub(" ", name.lower().replace("’", "'"))
    return re.sub(r"[^a-z0-9'&\- ]+", " ", k).strip(" -").replace("  ", " ").strip()


def load_media(con) -> None:
    if _MEDIA:
        return
    for (n,) in con.execute(f"SELECT name FROM channels WHERE substr(tier,1,1) IN "
                            f"({','.join(repr(t) for t in MEDIA_TIERS)}) AND name IS NOT NULL"):
        k = _media_key(n)
        if len(k) >= 2:
            _MEDIA.add(k)
    _MEDIA.update(_media_key(x) for x in _MEDIA_EXTRA)
    # never treat a brand channel's name, or a short generic token, as media
    brands = {_media_key(n) for (n,) in con.execute(
        "SELECT name FROM channels WHERE substr(tier,1,1) NOT IN (%s) AND name IS NOT NULL"
        % ",".join(repr(t) for t in MEDIA_TIERS))}
    keep_short = {"gq", "i-d", "wwd", "ffw"}
    for k in list(_MEDIA):
        if k in brands or (len(k) <= 3 and k not in keep_short):
            _MEDIA.discard(k)


_MEDIA_FULL = {"w magazine", "w korea", "v magazine", "allure korea", "elle korea", "vogue korea", "gq korea",
               "harper's bazaar korea", "marie claire korea", "w japan", "v man", "esquire korea",
               "lips magazine", "lips", "allure", "fashionguide"}


def is_media(name: str) -> bool:
    n = name.lower().replace("’", "'").strip()
    return n in _MEDIA_FULL or (bool(_MEDIA) and _media_key(name) in _MEDIA)


def clean_label(obj: dict) -> tuple[dict | None, list[str], list]:
    """Returns (label or None, errors, dropped values)."""
    errs, dropped = [], []
    lab: dict = {}
    # Never reject a whole label over one off-list value: fmt falls back to "other", the rest are left out.
    for k, allowed in (("fmt", FMT), ("com", COM), ("lvl", LVL), ("time", TIME), ("gen", GEN)):
        raw = obj.get(k)
        v = str(raw if raw is not None else "").strip().lower().replace("-", "_").replace(" ", "_")
        if v == "try_on":
            v = "tryon"
        if k == "fmt" and v not in allowed and v in FMT_SYN:
            v = FMT_SYN[v]
        if v in allowed:
            lab[k] = v
        else:
            if raw not in (None, ""):
                dropped.append(f"{k}:{raw}")
            if k == "fmt":
                lab[k] = "other"
    try:
        rel = int(obj.get("rel"))
        if 0 <= rel <= 3:
            lab["rel"] = rel
    except (TypeError, ValueError):
        dropped.append(f"rel:{obj.get('rel')}")
    lab["use"] = [u for u in _list(obj.get("use"), str.lower) if u in USE]
    for k, allowed in ENUM_LISTS.items():
        vals = _list(obj.get(k), lambda s: s.lower().replace(" ", "_").replace("-", "_"))
        keep = [x for x in vals if x in allowed]
        dropped += [f"{k}:{x}" for x in vals if x not in allowed]
        if keep:
            lab[k] = keep
    for k, allowed in ENUM_ONE.items():
        v = obj.get(k)
        if isinstance(v, str) and v.strip():
            v = v.strip().lower().replace(" ", "_").replace("-", "_")
            if v in allowed:
                lab[k] = v
            else:
                dropped.append(f"{k}:{v}")
    houses = []
    for h in _list(obj.get("houses"), lv.norm_house, cap=12):
        if is_media(h):
            dropped.append(f"houses.media:{h}")
        else:
            houses.append(h)
    if houses:
        lab["houses"] = houses[:8]
    seasons = []
    for s in _list(obj.get("seasons")):
        n = lv.norm_season(s) or (s if re.fullmatch(r"(Couture )?(SS|FW)\d{2}( Menswear)?", s) else None)
        if n:
            seasons.append(n)
        else:
            dropped.append(f"seasons:{s}")
    if seasons:
        lab["seasons"] = list(dict.fromkeys(seasons))
    eras = [lv.norm_era(e) or e.lower() for e in _list(obj.get("eras"))]
    if eras:
        lab["eras"] = list(dict.fromkeys(eras))
    for k in TEXT_LISTS:
        v = _list(obj.get(k))
        if v:
            lab[k] = v
    for k in LOWER_LISTS:
        v = _list(obj.get(k), str.lower, cap=8 if k != "topics" else 4)
        if v:
            lab[k] = v
    moved_designers, moved_credits, moved_people = [], [], []
    for k, roles, key in (("people", PEOPLE_ROLES, "r"), ("credits", CREDIT_ROLES, "r")):
        out, seen = [], set()
        for p in obj.get(k) or []:
            if isinstance(p, dict) and isinstance(p.get("n"), str) and p["n"].strip():
                n = re.sub(r"\s+", " ", p["n"]).strip()
                r = str(p.get(key, "other")).strip().lower().replace(" ", "_").replace("-", "_")
                if k == "people":
                    if r in PEOPLE_TO_DESIGNERS:
                        moved_designers.append(n)
                        continue
                    if r in PEOPLE_TO_CREDITS:
                        moved_credits.append({"n": n, "r": PEOPLE_TO_CREDITS[r]})
                        continue
                    r = PEOPLE_SYN.get(r, r)
                else:
                    if r == "model":
                        moved_people.append({"n": n, "r": "model"})
                        continue
                    r = CREDIT_SYN.get(r, r)
                if r not in roles:
                    dropped.append(f"{k}.role:{r}")
                    r = "other"
                if (n.lower(), r) not in seen:
                    seen.add((n.lower(), r))
                    out.append({"n": n, "r": r})
        if k == "people":
            out += [p for p in moved_people if (p["n"].lower(), p["r"]) not in seen]
        if out:
            lab[k] = out[:12]
    if moved_designers:
        lab["designers"] = list(dict.fromkeys((lab.get("designers") or []) + moved_designers))[:8]
    if moved_credits:
        have = {(c["n"].lower(), c["r"]) for c in lab.get("credits", [])}
        lab["credits"] = (lab.get("credits") or []) + [c for c in moved_credits if (c["n"].lower(), c["r"]) not in have]
    if lab.get("rel") == 1 and FASHION_GOODS & set(lab.get("cat", [])):
        lab["rel"] = 2          # watches, jewelry, eyewear, bags, shoes are fashion (prompt rev 2 says so too)
        dropped.append("rel:1->2 fashion goods")
    st = []
    for p in obj.get("stance") or []:
        if isinstance(p, dict) and isinstance(p.get("h"), str) and str(p.get("s", "")).lower() in STANCE:
            st.append({"h": lv.norm_house(p["h"].strip()), "s": str(p["s"]).lower()})
    if st:
        lab["stance"] = st[:8]
    for k in BOOLS:
        if obj.get(k) is True or str(obj.get(k)).lower() == "true":
            lab[k] = True
    for k in STRINGS:
        v = obj.get(k)
        if isinstance(v, str) and v.strip():
            lab[k] = re.sub(r"\s+", " ", v).strip()[:120]
    return lab, [], dropped


def parse_reply(text: str) -> dict[str, dict]:
    """JSON Lines as asked; also accepts a JSON array (one line or many) and code fences."""
    out: dict[str, dict] = {}

    def take(o):
        if isinstance(o, dict) and isinstance(o.get("id"), str):
            out.setdefault(o["id"], o)
        elif isinstance(o, list):
            for x in o:
                take(x)

    t = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.M).strip()
    try:
        take(json.loads(t))
    except ValueError:
        pass
    for line in t.splitlines():
        line = line.strip().rstrip(",")
        if line.startswith("[") and not line.startswith("[{"):
            line = line[1:].strip()
        if line.endswith("]") and not line.endswith("}]") and line.count("[") < line.count("]"):
            line = line[:-1].strip()
        if not line or line[0] not in "[{":
            continue
        try:
            take(json.loads(line))
        except ValueError:
            if line.startswith("[{") and not line.endswith("]"):
                try:
                    take(json.loads(line + "]"))
                except ValueError:
                    pass
            elif line.startswith("{") and line.endswith("}]"):
                try:
                    take(json.loads(line[:-1]))
                except ValueError:
                    pass
    return out


def usage_cost(u, batch: bool) -> tuple[float, dict]:
    d = {"in": getattr(u, "input_tokens", 0) or 0,
         "cache_write": getattr(u, "cache_creation_input_tokens", 0) or 0,
         "cache_read": getattr(u, "cache_read_input_tokens", 0) or 0,
         "out": getattr(u, "output_tokens", 0) or 0}
    usd = sum(d[k] * PRICE[k] for k in d) / 1e6
    return usd * (BATCH_FACTOR if batch else 1.0), d


def store_reply(con, pv: str, ids: list[str], message, ref: str) -> tuple[int, int, str]:
    load_media(con)
    text = "".join(b.text for b in message.content if getattr(b, "type", "") == "text")
    got = parse_reply(text)
    u = message.usage
    share_in = ((u.input_tokens or 0) + (u.cache_read_input_tokens or 0) + (u.cache_creation_input_tokens or 0)) // max(1, len(ids))
    share_out = (u.output_tokens or 0) // max(1, len(ids))
    now = ftdb.now_iso()
    ok = bad = 0
    for vid in ids:
        obj = got.get(vid)
        if obj is None:
            err, raw = f"missing in reply (stop={message.stop_reason})", ""
        else:
            lab, errs, dropped = clean_label(obj)
            if lab is not None:
                con.execute("""INSERT OR REPLACE INTO labels(video_id, prompt_version, model, json, in_tokens, out_tokens,
                               created_at, input_meta) VALUES (?,?,?,?,?,?,?,?)""",
                            (vid, pv, f"anthropic:{MODEL}", json.dumps(lab, ensure_ascii=False, separators=(",", ":")),
                             share_in, share_out, now, json.dumps({"ref": ref, "dropped": dropped}, ensure_ascii=False)))
                con.execute("DELETE FROM label_errors WHERE video_id=? AND prompt_version=?", (vid, pv))
                ok += 1
                continue
            err, raw = "; ".join(errs), json.dumps(obj, ensure_ascii=False)[:4000]
        con.execute("""INSERT OR REPLACE INTO label_errors(video_id, prompt_version, model, error, raw, in_tokens,
                       out_tokens, created_at) VALUES (?,?,?,?,?,?,?,?)""",
                    (vid, pv, f"anthropic:{MODEL}", err, raw, share_in, share_out, now))
        bad += 1
    return ok, bad, text


# ---------------------------------------------------------------- spend

def spent(con) -> float:
    s1 = con.execute("SELECT COALESCE(SUM(cost),0) FROM label_spend").fetchone()[0]
    s2 = con.execute("SELECT COALESCE(SUM(cost),0) FROM label_batches WHERE collected_at IS NOT NULL").fetchone()[0]
    return float(s1) + float(s2)


def cost_per_video(con) -> float:
    r = con.execute("SELECT SUM(cost), SUM(n_videos) FROM label_batches WHERE collected_at IS NOT NULL AND n_videos>0").fetchone()
    if r[0] and r[1]:
        return r[0] / r[1]
    return DEFAULT_COST_PER_VIDEO


def inflight_estimate(con) -> float:
    n = con.execute("SELECT COALESCE(SUM(n_videos),0) FROM label_batches WHERE collected_at IS NULL").fetchone()[0]
    return n * cost_per_video(con)


# ---------------------------------------------------------------- commands

def client():
    import anthropic
    return anthropic.Anthropic()


def cmd_status(con):
    print(f"spent so far ≈ ${spent(con):.4f} | in flight ≈ ${inflight_estimate(con):.4f} | "
          f"cost/video ≈ ${cost_per_video(con):.6f}")
    for name, mode in MODES.items():
        pv = mode["pv"]
        n_ok = con.execute("SELECT COUNT(*) FROM labels WHERE prompt_version=?", (pv,)).fetchone()[0]
        n_err = con.execute("SELECT COUNT(*) FROM label_errors WHERE prompt_version=?", (pv,)).fetchone()[0]
        n_all = con.execute(f"SELECT COUNT(*) FROM videos v JOIN channels c ON c.channel_id=v.channel_id "
                            f"WHERE {eligible_sql(mode)}").fetchone()[0]
        print(f"{name:6} ({pv}): labeled {n_ok:,} | errors {n_err:,} | eligible {n_all:,} | in flight {len(pending_ids(con, pv)):,}")
    for b in con.execute("SELECT * FROM label_batches ORDER BY created_at DESC LIMIT 20"):
        print(f"  {b['batch_id']} {b['pv']} {b['status']:<11} req {b['n_requests']} vid {b['n_videos']} "
              f"ok {b['ok'] or '-'} failed {b['failed'] or '-'} cost {('$%.4f' % b['cost']) if b['cost'] is not None else '-'}")


def cmd_estimate(con, mode, n_videos, system, tiers):
    ids = todo_ids(con, mode, n_videos)
    c = client()
    per = mode["per_req"]
    tot_in = 0
    reqs = 0
    for i in range(0, len(ids), per):
        p = build_params(con, ids[i:i + per], mode, system, tiers)
        r = c.messages.count_tokens(model=MODEL, system=p["system"], messages=p["messages"])
        tot_in += r.input_tokens
        reqs += 1
    sys_tok = c.messages.count_tokens(model=MODEL, system=[{"type": "text", "text": system}],
                                      messages=[{"role": "user", "content": "x"}]).input_tokens
    per_video_user = (tot_in - reqs * sys_tok) / max(1, len(ids))
    print(f"{len(ids)} videos in {reqs} requests | system ≈ {sys_tok} tok | user ≈ {per_video_user:.0f} tok/video")


def cmd_sync(con, mode, n_requests, system, tiers, max_usd):
    if spent(con) + inflight_estimate(con) + n_requests * mode["per_req"] * DEFAULT_COST_PER_VIDEO * 2 > max_usd:
        sys.exit(f"refused: would pass --max-usd {max_usd}")
    c = client()
    ids = todo_ids(con, mode, n_requests * mode["per_req"])
    per = mode["per_req"]
    total = 0.0
    for i in range(0, len(ids), per):
        chunk = ids[i:i + per]
        p = build_params(con, chunk, mode, system, tiers)
        t0 = time.time()
        msg = c.messages.create(**p)
        cost, d = usage_cost(msg.usage, batch=False)
        ok, bad, text = store_reply(con, mode["pv"], chunk, msg, ref=f"sync:{msg.id}")
        con.execute("INSERT INTO label_spend(kind, ref, requests, cost, created_at) VALUES ('sync',?,1,?,?)",
                    (msg.id, cost, ftdb.now_iso()))
        con.commit()
        total += cost
        print(f"request {i // per + 1}: {len(chunk)} videos ok {ok} bad {bad} | {time.time() - t0:.1f}s | "
              f"tokens {d} | ${cost:.5f} (batch would be ${cost * BATCH_FACTOR:.5f}) | stop {msg.stop_reason}")
    print(f"sync total ${total:.5f}")


def cmd_submit(con, mode, n_requests, per_batch, system, tiers, max_usd):
    c = client()
    per = mode["per_req"]
    ids = todo_ids(con, mode, n_requests * per)
    if not ids:
        print("nothing to label")
        return
    est = len(ids) * cost_per_video(con)
    base = spent(con) + inflight_estimate(con)
    if base + est > max_usd:
        sys.exit(f"refused: spent+in-flight ${base:.2f} + this ${est:.2f} > --max-usd {max_usd}")
    from anthropic.types.message_create_params import MessageCreateParamsNonStreaming
    from anthropic.types.messages.batch_create_params import Request
    chunks = [ids[i:i + per] for i in range(0, len(ids), per)]
    for b0 in range(0, len(chunks), per_batch):
        part = chunks[b0:b0 + per_batch]
        reqs, rows = [], []
        stamp = int(time.time())
        for j, chunk in enumerate(part):
            cid = f"{mode['pv']}-{stamp}-{b0 + j}"
            reqs.append(Request(custom_id=cid, params=MessageCreateParamsNonStreaming(**build_params(con, chunk, mode, system, tiers))))
            rows.append((cid, json.dumps(chunk)))
        try:
            batch = c.messages.batches.create(requests=reqs)
        except Exception as e:  # rate/queue limits etc.: keep what was submitted, stop here
            print(f"stopped at request chunk {b0}: {type(e).__name__}: {str(e)[:300]}")
            return
        n_vid = sum(len(x) for x in part)
        con.execute("INSERT INTO label_batches(batch_id, pv, created_at, n_requests, n_videos, status) VALUES (?,?,?,?,?,?)",
                    (batch.id, mode["pv"], ftdb.now_iso(), len(part), n_vid, batch.processing_status))
        con.executemany("INSERT INTO label_batch_reqs(custom_id, batch_id, video_ids) VALUES (?,?,?)",
                        [(cid, batch.id, v) for cid, v in rows])
        con.commit()
        print(f"submitted {batch.id}: {len(part)} requests, {n_vid} videos")


def cmd_collect(con, wait: bool):
    c = client()
    while True:
        open_ = con.execute("SELECT batch_id, pv FROM label_batches WHERE collected_at IS NULL").fetchall()
        if not open_:
            print("no batches in flight")
            return
        waiting = 0
        for row in open_:
            b = c.messages.batches.retrieve(row["batch_id"])
            if b.processing_status != "ended":
                con.execute("UPDATE label_batches SET status=? WHERE batch_id=?", (b.processing_status, b.id))
                con.commit()
                rc = b.request_counts
                print(f"{b.id}: {b.processing_status} (processing {rc.processing}, succeeded {rc.succeeded})")
                waiting += 1
                continue
            req_ids = {cid: json.loads(v) for cid, v in
                       con.execute("SELECT custom_id, video_ids FROM label_batch_reqs WHERE batch_id=?", (b.id,))}
            tot = {"in": 0, "cache_write": 0, "cache_read": 0, "out": 0}
            cost = 0.0
            ok = bad = 0
            for res in c.messages.batches.results(b.id):
                ids = req_ids.get(res.custom_id, [])
                if res.result.type == "succeeded":
                    msg = res.result.message
                    cst, d = usage_cost(msg.usage, batch=True)
                    cost += cst
                    for k in tot:
                        tot[k] += d[k]
                    o, x, _ = store_reply(con, row["pv"], ids, msg, ref=f"batch:{b.id}:{res.custom_id}")
                    ok += o
                    bad += x
                else:
                    # errored / canceled / expired: leave the videos unlabeled so the next submit retries them
                    bad += len(ids)
            con.execute("""UPDATE label_batches SET status='ended', collected_at=?, cost=?, in_tok=?, cache_w=?, cache_r=?,
                           out_tok=?, ok=?, failed=? WHERE batch_id=?""",
                        (ftdb.now_iso(), cost, tot["in"], tot["cache_write"], tot["cache_read"], tot["out"], ok, bad, b.id))
            con.commit()
            print(f"{b.id}: collected ok {ok} failed {bad} | tokens {tot} | ${cost:.4f}")
        if not wait or not waiting:
            if not wait:
                return
        if waiting:
            time.sleep(60)
        else:
            return


def cmd_recollect(con):
    """Re-parse already collected batches (results stay downloadable 29 days; no new API cost)."""
    c = client()
    for row in con.execute("SELECT batch_id, pv FROM label_batches WHERE collected_at IS NOT NULL ORDER BY created_at").fetchall():
        req_ids = {cid: json.loads(v) for cid, v in
                   con.execute("SELECT custom_id, video_ids FROM label_batch_reqs WHERE batch_id=?", (row["batch_id"],))}
        ok = bad = 0
        for res in c.messages.batches.results(row["batch_id"]):
            ids = req_ids.get(res.custom_id, [])
            if res.result.type == "succeeded":
                o, x, _ = store_reply(con, row["pv"], ids, res.result.message,
                                      ref=f"batch:{row['batch_id']}:{res.custom_id}")
                ok += o
                bad += x
            else:
                bad += len(ids)
        con.execute("UPDATE label_batches SET ok=?, failed=? WHERE batch_id=?", (ok, bad, row["batch_id"]))
        con.commit()
        print(f"{row['batch_id']}: re-parsed ok {ok} failed {bad}")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--estimate", type=int, metavar="VIDEOS")
    ap.add_argument("--sync", type=int, metavar="REQUESTS")
    ap.add_argument("--submit", action="store_true")
    ap.add_argument("--requests", type=int, default=1000)
    ap.add_argument("--per-batch", type=int, default=4000, help="requests per batch (256 MB cap)")
    ap.add_argument("--collect", action="store_true")
    ap.add_argument("--wait", action="store_true")
    ap.add_argument("--recollect", action="store_true", help="re-parse collected batches with the current cleaner (free)")
    ap.add_argument("--shorts", action="store_true")
    ap.add_argument("--max-usd", type=float, default=0.0)
    args = ap.parse_args(argv)
    con = ftdb.connect()
    migrate(con)
    mode = MODES["shorts" if args.shorts else "long"]
    system, tiers = load_system(), lv.tier_names()
    if args.status:
        cmd_status(con)
    elif args.estimate:
        cmd_estimate(con, mode, args.estimate, system, tiers)
    elif args.sync:
        cmd_sync(con, mode, args.sync, system, tiers, args.max_usd)
    elif args.submit:
        if args.max_usd <= 0:
            sys.exit("--submit needs --max-usd")
        cmd_submit(con, mode, args.requests, args.per_batch, system, tiers, args.max_usd)
    elif args.collect:
        cmd_collect(con, args.wait)
    elif args.recollect:
        cmd_recollect(con)
    else:
        ap.print_help()


if __name__ == "__main__":
    main()
