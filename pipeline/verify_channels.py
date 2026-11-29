#!/usr/bin/env python3
"""Verify the seed channel list against public YouTube pages. No API key.

For each seed line, try each @handle page and read channelId, title and
subscriber count. If no handle gives a channel whose title matches the seed
name, search YouTube (channels only) and take the first matching result.
A handle written as !handle is accepted even when the title does not match.

1-2 s between requests, one retry on failure. Fetched pages are cached in
data/verify_cache.json, so a re-run only fetches what is new.

Seed line (v3, 10 fields + optional query):
  tier | name | handles | category | language | region | gender(w/m/u) | kind | fashion | why | query
  kind: official / pro / creator-pro / creator (blank = official for D–R, creator-pro otherwise)
  fashion: core / major / half (blank = core).  Fetches the /videos tab: id, subscribers,
  video count, latest upload → score per docs/STANDARD.md.
  Lines starting with # are comments; a ? before the tier marks a candidate that is listed apart and not counted.
  An example (an invented channel):
  T | Example Studio | !examplestudio | styling | en | gb | w | creator-pro | core | A stylist on building a wardrobe | Example Studio outfits
The maintainers' seed files (channels/seed-v3-<group>.txt) and this script's per-group outputs are working files and
are not in the public repository; merge_channels.py turns the outputs into channels/channels-v3.jsonl.

Usage:
  python3 -I pipeline/verify_channels.py --seed S --out O --cache C [--sleep-min 1.5 --sleep-max 3]
  python3 -I pipeline/verify_channels.py --seed S --out O --cache C --offline   # rebuild outputs from the cache only
  e.g. --seed channels/seed-v3-extra.txt --out channels/channels-v3-extra --cache data/verify_cache_extra.json
merge_channels.py and fix_missing_dates.py import TIERS, score() and the fetch helpers from this module.
"""
import datetime
import gzip
import html
import json
import pathlib
import random
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
def _arg(flag, default):
    return sys.argv[sys.argv.index(flag) + 1] if flag in sys.argv else default

# Run as a script, all three paths must be given, so a run never overwrites a group's files by default. Imported
# (merge_channels.py, fix_missing_dates.py), the module only needs TIERS and score() and must not exit.
if __name__ == "__main__" and not all(f in sys.argv for f in ("--seed", "--out", "--cache")):
    sys.exit("usage: python3 -I pipeline/verify_channels.py --seed S --out O --cache C [--sleep-min 1.5 --sleep-max 3]")
SEED = ROOT / _arg("--seed", "channels/seed-v3-extra.txt")
_OUT = ROOT / _arg("--out", "channels/channels-v3-extra")
OUT_JSONL = _OUT.with_suffix(".jsonl")
OUT_MD = _OUT.with_suffix(".md")
CACHE = ROOT / _arg("--cache", "data/verify_cache_extra.json")

TIERS = {
    "A": "评论与视频论文", "B": "时尚史与服装史", "C": "工艺、制版与设计教学",
    "D": "国际大刊各国版", "E": "独立与文化先锋刊", "F": "男装刊与男装媒体",
    "G": "街头、球鞋与潮流媒体", "H": "日本与各国本土媒体", "I": "美妆与个护品牌官方",
    "J": "行业与商业媒体", "K": "奢侈品与设计师品牌官方", "L": "街头、运动、户外与潮牌官方",
    "M": "高街、快时尚与零售电商官方", "N": "腕表、珠宝、鞋包、眼镜与配饰官方", "O": "内衣、泳装与贴身衣物官方",
    "P": "秀场档案、时装周、展会与奖项", "Q": "博物馆、档案馆与基金会", "R": "院校与教育机构",
    "S": "纪录片、访谈、播客与时尚影像", "T": "穿搭、造型与衣橱", "U": "古着、二手与档案时装",
    "V": "工装、牛仔、复刻与美式传统", "W": "定制、西装与经典男装", "X": "名人、顶流博主与行业创意人",
    "Y": "美妆媒体、化妆师与美妆创作者", "Z": "可持续、面料与供应链",
}
OFFICIAL_TIERS = set("DEFGHIJKLMNOPQR")           # default kind=official
ARCHIVE_TIERS = set("E")                           # official channels here bypass G3/G4 (independent magazine archives)
KIND_PTS = {"official": 40, "pro": 32, "creator-pro": 24, "creator": 12}
FASHION_PTS = {"core": 20, "major": 14, "half": 8}
SLEEP = (float(_arg("--sleep-min", "2")), float(_arg("--sleep-max", "4")))
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/130.0 Safari/537.36",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip",
}
STOP = {"the", "of", "de", "la", "le", "and", "official", "magazine", "channel", "tv"}
OFFLINE = "--offline" in sys.argv

cache = json.loads(CACHE.read_text()) if CACHE.exists() else {}


def save_cache():
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_text(json.dumps(cache, ensure_ascii=False, indent=1))


def fetch(url):
    """Return (status, text). One retry on non-404 failure."""
    for attempt in (1, 2):
        time.sleep(random.uniform(*SLEEP))
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=30) as r:
                body = r.read()
                if r.headers.get("Content-Encoding") == "gzip":
                    body = gzip.decompress(body)
                text = body.decode("utf-8", "replace")
                if "/sorry/" in r.url or "unusual traffic" in text[:20000]:
                    print("    soft-blocked by YouTube, sleeping 120 s", file=sys.stderr)
                    time.sleep(120)
                    continue
                return r.status, text
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return 404, ""
            if e.code == 429:
                print("    429 from YouTube, sleeping 120 s", file=sys.stderr)
                time.sleep(120)
            err = e.code
        except Exception as e:  # network hiccup
            err = repr(e)
        print(f"    retry {attempt}: {url} -> {err}", file=sys.stderr)
        time.sleep(3)
    return -1, ""


def parse_subs(text):
    if not text:
        return None
    m = re.match(r"([\d.,]+)\s*([KMB]?)", text.replace(" ", " "))
    if not m:
        return None
    n = float(m.group(1).replace(",", ""))
    return int(round(n * {"": 1, "K": 1e3, "M": 1e6, "B": 1e9}[m.group(2)]))


def ago_days(n, unit):
    n = int(n)
    return {"h": 0, "hr": 0, "hour": 0, "m": 0, "min": 0, "d": n, "day": n, "w": 7 * n, "week": 7 * n,
            "mo": 30 * n, "month": 30 * n, "y": 365 * n, "year": 365 * n}[unit]


def score(row):
    """Channel standard v1 (docs/STANDARD.md): authority 40 + fashion share 20 + activity 15 + size 15 + depth 10,
    after the hard gates. -> (score, band, failed gates), in the working list's spelling: the band and the gate notes
    in Chinese (db.BAND_EN gives the English band names of the published list)."""
    kind, subs = row.get("kind", "creator"), row.get("subscribers") or 0
    vids, days = row.get("videos"), row.get("last_upload_days")
    gates = []
    archive_ok = (vids or 0) >= 100 and (kind in ("official", "pro") or subs >= 10000)  # a creator with ≥100 videos and ≥10,000 subscribers is an archive too
    indie_archive = row.get("tier") in ARCHIVE_TIERS and kind == "official"
    dormant_designer = (row.get("tier") == "K" and kind == "official" and (vids or 0) >= 20
                        and days is not None and days > 730 and not archive_ok)  # dormant designer labels pass, at most reserve
    if vids is not None and vids < 10 and not indie_archive:
        gates.append("G3 视频不足10条")
    if days is not None and days > 730 and not archive_ok and not indie_archive and not dormant_designer:
        gates.append("G4 停更超2年")
    if subs < 1000 and kind in ("creator", "creator-pro"):
        gates.append("G5 创作者订阅不足1000")
    act = 0 if days is None else (15 if days <= 30 else 12 if days <= 90 else 9 if days <= 365 else 5 if days <= 730 else (2 if archive_ok else 0))
    reach = 15 if subs >= 1e6 else 12 if subs >= 1e5 else 9 if subs >= 1e4 else 6 if subs >= 1e3 else 3
    depth = 0 if vids is None else (10 if vids >= 500 else 8 if vids >= 100 else 5 if vids >= 30 else 2 if vids >= 10 else 0)
    total = KIND_PTS[kind] + FASHION_PTS[row.get("fashion", "core")] + act + reach + depth
    band = "不收" if gates else ("主推" if total >= 85 and subs >= 10000 else "收录" if total >= 60 else "候补" if total >= 45 else "不收")
    if dormant_designer and band in ("主推", "收录"):
        band = "候补"
    return total, band, gates


def channel_page(handle):
    key = "h:" + handle.lower()
    if key in cache and ("videos" in cache[key] or "channel_id" not in cache[key] or OFFLINE):
        return cache[key]
    if OFFLINE:
        return None
    status, s = fetch("https://www.youtube.com/@" + urllib.parse.quote(handle) + "/videos")
    res = {"status": status}
    if status == 200:
        cid = re.search(r'"externalId":"(UC[\w-]{22})"', s) or \
            re.search(r'<meta itemprop="identifier" content="(UC[\w-]{22})"', s)
        title = re.search(r'<meta property="og:title" content="([^"]*)"', s)
        subs = re.search(r'"content":"([\d.,]+\s?[KMB]?) subscribers?"', s)
        vanity = re.search(r'"vanityChannelUrl":"https?://www\.youtube\.com/@([^"]+)"', s)
        vids = re.search(r'"content":"([\d.,]+\s?[KMB]?) videos?"', s)
        ago = re.search(r'"content":"(?:Streamed |Premiered )?(\d+)\s*(h|hr|hour|d|day|w|week|mo|month|y|year|m|min)[a-z]*\s+ago"', s) or \
            re.search(r'"(?:Streamed |Premiered )?(\d+)\s*(h|hr|hour|d|day|w|week|mo|month|y|year|m|min)[a-z]*\s+ago"', s)
        if cid:
            res.update(channel_id=cid.group(1),
                       title=html.unescape(title.group(1)) if title else "",
                       subs_text=subs.group(1) if subs else None,
                       handle="@" + urllib.parse.unquote(vanity.group(1)) if vanity else "@" + handle,
                       videos=parse_subs(vids.group(1)) if vids else (0 if '"content":"No videos"' in s else None),
                       last_upload_days=ago_days(ago.group(1), ago.group(2)) if ago else None)
        else:
            res["status"] = "no-id"
    if status != -1:  # don't cache network failures
        cache[key] = res
        save_cache()
    return res


def search(query):
    key = "s:" + query.lower()
    if key in cache:
        return cache[key]
    if OFFLINE:
        return None
    q = urllib.parse.urlencode({"search_query": query, "sp": "EgIQAg=="})
    status, s = fetch("https://www.youtube.com/results?" + q)
    out = []
    m = re.search(r"var ytInitialData = (\{.*?\});</script>", s)
    if m:
        def walk(o):
            if isinstance(o, dict):
                c = o.get("channelRenderer")
                if c:
                    h = (c.get("subscriberCountText") or {}).get("simpleText", "")
                    url = c.get("navigationEndpoint", {}).get("browseEndpoint", {}).get("canonicalBaseUrl", "")
                    out.append({
                        "channel_id": c.get("channelId"),
                        "title": (c.get("title") or {}).get("simpleText", ""),
                        "handle": h if h.startswith("@") else urllib.parse.unquote(url.lstrip("/")),
                        "subs_text": ((c.get("videoCountText") or {}).get("simpleText", "") or "").replace(" subscribers", "").replace(" subscriber", ""),
                    })
                for v in o.values():
                    walk(v)
            elif isinstance(o, list):
                for v in o:
                    walk(v)
        walk(json.loads(m.group(1)))
    if status == 200:
        cache[key] = out[:6]
        save_cache()
    return out[:6]


def norm(s):
    s = unicodedata.normalize("NFKD", s.lower())
    return "".join(ch for ch in s if ch.isalnum() and not unicodedata.combining(ch))


def words(s):
    s = unicodedata.normalize("NFKD", s.lower())
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    return [w for w in re.split(r"[^\w]+", s) if w]


def matches(expected, title):
    ne, nt = norm(expected), norm(title)
    if ne and nt and min(len(ne), len(nt)) >= 3 and (ne in nt or (nt in ne and len(nt) >= 0.7 * len(ne))):
        return True
    toks = [w for w in words(expected) if w not in STOP] or words(expected)
    tt = set(words(title))
    hit = sum(1 for w in toks if w in tt or (len(w) >= 4 and w in nt))
    return bool(toks) and hit / len(toks) >= 0.6


def resolve(entry):
    first_hit = None
    for h in entry["handles"]:
        force = h.startswith("!")
        h = h.lstrip("!@")
        r = channel_page(h)
        if not r or "channel_id" not in r:
            continue
        if force or matches(entry["name"], r["title"]):
            return dict(r, via="handle", verified=True)
        first_hit = first_hit or r
    cands = search(entry["query"]) or []
    for c in cands:
        if c.get("channel_id") and matches(entry["name"], c["title"]):
            full = channel_page(c["handle"].lstrip("@")) if c.get("handle", "").startswith("@") else None
            if full and "channel_id" in full:
                return dict(full, via="search", verified=True)
            return dict(c, via="search", verified=True)
    if first_hit:
        return dict(first_hit, via="handle-mismatch", verified=False, candidates=cands[:3])
    return {"verified": False, "via": "not-found", "candidates": cands[:3]}


def load_seed():
    entries = []
    for line in SEED.read_text().splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        parts = [p.strip() for p in line.split("|")]
        if len(parts) < 10:
            print(f"BAD SEED LINE (need 10 fields): {line}", file=sys.stderr)
            continue
        tier, name, handles, cat, lang, region, gender, kind, fashion, why = parts[:10]
        t = tier.lstrip("?")
        entries.append({
            "tier": t, "unsure": tier.startswith("?"), "name": name,
            "handles": handles.split(), "category": cat, "language": lang,
            "region": region or "global", "gender": gender or "u",
            "kind": kind or ("official" if t in OFFICIAL_TIERS else "creator-pro"),
            "fashion": fashion or "core", "why": why,
            "query": parts[10] if len(parts) > 10 and parts[10] else name,
        })
        assert entries[-1]["kind"] in KIND_PTS and entries[-1]["fashion"] in FASHION_PTS and entries[-1]["gender"] in ("w", "m", "u"), line
    return entries


def human(n):
    if n is None:
        return "—"
    if n >= 1e6:
        return f"{n / 1e6:.1f}M".replace(".0M", "M")
    if n >= 1e3:
        return f"{n / 1e3:.0f}K"
    return str(n)


def main():
    entries = load_seed()
    rows, review = [], []
    for i, e in enumerate(entries, 1):
        r = resolve(e)
        subs = parse_subs(r.get("subs_text"))
        flag = "OK " if r["verified"] else "?? "
        print(f"{flag}{i:3d} {e['tier']} {e['name']} -> {r.get('handle', '-')} | {r.get('title', '-')} | {r.get('subs_text')} | {r.get('videos')} vids | {r.get('last_upload_days')} d | {r['via']}")
        if not r["verified"]:
            review.append((e, r))
        row = {
            "handle": r.get("handle") if r["verified"] else ("@" + e["handles"][0].lstrip("!@") if e["handles"] else None),
            "channel_id": r.get("channel_id") if r["verified"] else None,
            "name": r.get("title") if r["verified"] else e["name"],
            "tier": e["tier"], "category": e["category"], "language": e["language"],
            "region": e["region"], "gender": e["gender"], "kind": e["kind"], "fashion": e["fashion"],
            "subscribers": subs if r["verified"] else None,
            "videos": r.get("videos") if r["verified"] else None,
            "last_upload_days": r.get("last_upload_days") if r["verified"] else None,
            "why": e["why"], "verified": r["verified"],
            "_label": e["name"], "_unsure": e["unsure"],
        }
        row["score"], row["band"], row["gates"] = score(row) if r["verified"] else (0, "未核实", [])
        rows.append(row)

    main_rows = [r for r in rows if not r["_unsure"]]
    with OUT_JSONL.open("w") as f:
        for r in main_rows:
            f.write(json.dumps({k: v for k, v in r.items() if not k.startswith("_")}, ensure_ascii=False) + "\n")
    write_md(main_rows, [r for r in rows if r["_unsure"]])

    if review:
        print("\nNEEDS REVIEW:")
        for e, r in review:
            print(f"- {e['tier']} {e['name']} ({r['via']}) hit={r.get('handle')}|{r.get('title')}")
            for c in r.get("candidates", []):
                print(f"    cand {c.get('handle')} | {c.get('title')} | {c.get('subs_text')} | {c.get('channel_id')}")


def read_date():
    """The date the pages were read (merge_channels.py shows it): today, or with --offline, where nothing is fetched,
    the date already in the output .md."""
    if OFFLINE and OUT_MD.exists():
        m = re.search(r"抓自 YouTube 页面（(\d{4}-\d\d-\d\d)）", OUT_MD.read_text())
        if m:
            return m.group(1)
    return datetime.date.today().isoformat()


def write_md(rows, unsure):
    unverified = [r for r in rows if not r["verified"]]
    counts = " · ".join(f"{t} {sum(r['tier'] == t for r in rows)}" for t in TIERS)
    L = [f"# FashionTube 频道名单（{OUT_MD.stem}）", "",
         f"共 **{len(rows)}** 个 · 未核实 **{len(unverified)}** · 订阅数抓自 YouTube 页面（{read_date()}）", "",
         f"各档：{counts}", ""]
    L += [ln.lstrip("# ") + "\n" for ln in SEED.read_text().splitlines() if ln.startswith("# 未找到")]
    for t, label in TIERS.items():
        tr = sorted([r for r in rows if r["tier"] == t],
                    key=lambda r: (not r["verified"], -(r["subscribers"] or 0)))
        L += [f"## {t} {label}（{len(tr)}）", "", "| 名字 | handle | 订阅 | 视频 | 最近更新 | 分 | 档 | 为什么信它 |", "|---|---|---|---|---|---|---|---|"]
        for r in tr:
            mark = "" if r["verified"] else " ⚠️未核实"
            d = r.get("last_upload_days")
            L.append(f"| {r['_label']}{mark} | {r['handle'] or '—'} | {human(r['subscribers'])} | {r.get('videos') if r.get('videos') is not None else '—'} | {'—' if d is None else f'{d}天前'} | {r['score']} | {r['band']}{(' ' + ';'.join(r['gates'])) if r['gates'] else ''} | {r['why']} |")
        L.append("")
    L += ["## 待定（不在上面总数里）", "", "| 候选 | handle | 订阅 | 拿不准在哪 |", "|---|---|---|---|"]   # heading parsed by merge_channels.py
    for r in unsure:
        mark = "" if r["verified"] else " ⚠️未核实"
        L.append(f"| {r['_label']}{mark} | {r['handle'] or '—'} | {human(r['subscribers'])} | {r['why']} |")
    OUT_MD.write_text("\n".join(L) + "\n")


if __name__ == "__main__":
    main()
