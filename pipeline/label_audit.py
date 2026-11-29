#!/usr/bin/env python3
"""label_audit.py — read-only quality checks for v2 labels (run after each collected batch).

  python3 pipeline/label_audit.py [--pv v2] [--sample 30]

Prints: coverage and failure reasons, real cost per video, field distributions, red flags
(media outlets or a creator's own channel name listed as a house, off-list values dropped,
replies cut off by max_tokens, non-fashion share by tier), and a stratified sample to eyeball.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db as ftdb  # noqa: E402

MEDIA_TIERS = set("DEFGHJS")      # magazines, independent press, menswear press, street media, local media, trade, docs
CREATOR_TIERS = set("TXY")


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--pv", default="v2")
    ap.add_argument("--sample", type=int, default=30)
    a = ap.parse_args(argv)
    con = ftdb.connect()
    pv = a.pv

    n_ok = con.execute("SELECT COUNT(*) FROM labels WHERE prompt_version=?", (pv,)).fetchone()[0]
    errs = Counter(r[0].split(" (")[0] for r in con.execute(
        "SELECT error FROM label_errors WHERE prompt_version=?", (pv,)))
    b = con.execute("""SELECT COUNT(*), SUM(n_videos), SUM(cost), SUM(ok), SUM(failed), SUM(out_tok), SUM(in_tok),
                       SUM(cache_r), SUM(cache_w) FROM label_batches WHERE pv=? AND collected_at IS NOT NULL""", (pv,)).fetchone()
    print(f"== coverage ({pv})\nlabels {n_ok:,} | errors {sum(errs.values()):,} {dict(errs.most_common(5))}")
    if b[0]:
        print(f"collected batches {b[0]} | videos {b[1]:,} | ok {b[3]:,} failed {b[4]:,} "
              f"({100 * (b[4] or 0) / max(1, b[1]):.2f}%) | cost ${b[2]:.2f} = ${b[2] / max(1, b[3]):.6f}/labeled video")
        print(f"tokens: in {b[6]:,} cache_read {b[7]:,} cache_write {b[8]:,} out {b[5]:,} "
              f"(out/video {b[5] / max(1, b[1]):.0f})")

    rows = con.execute("""SELECT l.video_id, l.json, l.input_meta, c.tier, c.name AS ch, v.title FROM labels l
                          JOIN videos v USING(video_id) JOIN channels c ON c.channel_id=v.channel_id
                          WHERE l.prompt_version=?""", (pv,)).fetchall()
    if not rows:
        return
    fmt, com, rel, dropped = Counter(), Counter(), Counter(), Counter()
    has = Counter()
    media_house, own_house = Counter(), Counter()
    media_names = {r[0].lower() for r in con.execute("SELECT name FROM channels WHERE substr(tier,1,1) IN (%s)"
                                                        % ",".join("'%s'" % t for t in MEDIA_TIERS)) if r[0]}
    rel0_by_tier, n_by_tier = Counter(), Counter()
    for r in rows:
        lab = json.loads(r["json"])
        meta = json.loads(r["input_meta"] or "{}")
        t = (r["tier"] or "?")[0]
        fmt[lab.get("fmt")] += 1
        com[lab.get("com")] += 1
        rel[lab.get("rel")] += 1
        n_by_tier[t] += 1
        if lab.get("rel") == 0:
            rel0_by_tier[t] += 1
        for k in ("houses", "designers", "seasons", "people", "products", "items", "credits", "stance"):
            if lab.get(k):
                has[k] += 1
        for d in meta.get("dropped", []):
            dropped[d.split(":")[0] + ":" + d.split(":", 1)[-1][:30]] += 1
        for h in lab.get("houses", []):
            if h.lower() in media_names:
                media_house[h] += 1
            if t in CREATOR_TIERS and h.lower() == (r["ch"] or "").lower():
                own_house[h] += 1
    n = len(rows)
    pct = lambda c: ", ".join(f"{k}:{100 * v / n:.1f}%" for k, v in c.most_common(12))
    print(f"\n== distributions (n={n:,})\nfmt  {pct(fmt)}\ncom  {pct(com)}\nrel  {pct(rel)}")
    print("has  " + ", ".join(f"{k}:{100 * v / n:.0f}%" for k, v in has.most_common()))
    print("\n== red flags")
    print(f"media outlet listed as house: {sum(media_house.values())} labels, top {media_house.most_common(8)}")
    print(f"creator's own name as house: {sum(own_house.values())} labels, top {own_house.most_common(5)}")
    print(f"dropped off-list values: {sum(dropped.values())}, top {dropped.most_common(10)}")
    print("non-fashion (rel=0) by tier: " + ", ".join(
        f"{t}:{100 * rel0_by_tier[t] / n_by_tier[t]:.0f}%" for t in sorted(n_by_tier) if rel0_by_tier[t]))

    if a.sample:
        print(f"\n== sample ({a.sample}, spread across tiers)")
        picked = con.execute(f"""SELECT * FROM (SELECT l.json, c.tier, c.name AS ch, v.title,
                 ROW_NUMBER() OVER (PARTITION BY substr(c.tier,1,1) ORDER BY random()) rn
                 FROM labels l JOIN videos v USING(video_id) JOIN channels c ON c.channel_id=v.channel_id
                 WHERE l.prompt_version=?) WHERE rn<=2 ORDER BY random() LIMIT ?""", (pv, a.sample)).fetchall()
        for r in picked:
            print(f"■ [{r['tier']}] {r['ch']} | {(r['title'] or '')[:90]}\n  {r['json'][:400]}")


if __name__ == "__main__":
    main()
