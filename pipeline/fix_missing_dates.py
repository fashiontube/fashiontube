#!/usr/bin/env python3
"""Refetch channels whose last_upload_days is None (older parser missed the date), update
the group's cache + jsonl in place, recompute score/band. Run after every group has been verified.
Usage: python3 -I pipeline/fix_missing_dates.py [group ...]   (default: all channels-v3-*.jsonl)
"""
import json, pathlib, sys, importlib
ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "pipeline"))
groups = sys.argv[1:] or [p.stem.replace("channels-v3-", "") for p in (ROOT / "channels").glob("channels-v3-*.jsonl") if p.stem != "channels-v3"]
for g in groups:
    sys.argv = ["verify_channels.py", "--cache", f"data/verify_cache_{g}.json"]
    import verify_channels as V
    importlib.reload(V)
    path = ROOT / "channels" / f"channels-v3-{g}.jsonl"
    rows = [json.loads(l) for l in path.read_text().splitlines() if l.strip()]
    fixed = 0
    for r in rows:
        if not r.get("verified") or r.get("last_upload_days") is not None or not r.get("handle", "").startswith("@"):
            continue
        key = "h:" + r["handle"][1:].lower()
        V.cache.pop(key, None)
        res = V.channel_page(r["handle"][1:])
        if res and res.get("channel_id") == r["channel_id"]:
            r["videos"] = res.get("videos", r.get("videos"))
            r["last_upload_days"] = res.get("last_upload_days")
            r["score"], r["band"], r["gates"] = V.score(r)
            fixed += r["last_upload_days"] is not None
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))
    print(g, "fixed", fixed)
