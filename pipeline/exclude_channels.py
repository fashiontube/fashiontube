#!/usr/bin/env python3
"""Exclude channels from FashionTube for good (the exclusion survives re-seeding and re-merging).

For each target (an @handle or a UC… channel id) and a reason:
  1. DB  channels.excluded=1, excluded_reason=<reason>, pull_status='skipped'. pull_videos.py only picks
     pending/listing channels (plus done in --since-days mode), so the puller leaves skipped ones alone.
     The two columns are added by migrate() below (idempotent ALTER TABLE; to be merged into db.SCHEMA).
     db.seed_channels() never touches these columns, so a re-seed keeps the exclusion.
  2. Source of truth: in every channels/seed-v3-<group>.txt whose channels-v3-<group>.jsonl holds the
     channel, the seed line becomes a deletion comment (SEED_DELETED); the row is dropped from that group's
     .jsonl and its table row from the group's .md (so a later verify --offline or merge cannot bring it back).
  3. Re-runs pipeline/merge_channels.py (local files only, no network) → channels/channels-v3.{jsonl,md,html}.
Every change is appended to data/exclusions.jsonl (original seed line + removed rows) so it can be undone by hand.
A running puller that is mid-way through listing a target may set it back to listed/done when that channel
finishes; every run of this script re-asserts pull_status='skipped' for all excluded rows, and consumers
should filter on excluded=1, not on pull_status.

Usage:
  python3 pipeline/exclude_channels.py --reason "G2 …" @Replay UCKoS1r1M9eJBIPWXRat8uEA
  python3 pipeline/exclude_channels.py --file exclusions.tsv     # one per line: <@handle|UC id><TAB><reason>
  python3 pipeline/exclude_channels.py --dry-run --reason "…" @x # show what would change, write nothing
  python3 pipeline/exclude_channels.py --list                    # excluded channels in the DB
  options: --db-only (skip seed/jsonl/md + merge) · --no-merge (edit files but do not regenerate channels-v3.*)
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db  # noqa: E402

CH = db.ROOT / "channels"
LOG = db.DATA / "exclusions.jsonl"
MERGE = db.ROOT / "pipeline" / "merge_channels.py"
REMAP = {"I": "H", "Y": "X"}      # same re-lettering merge_channels.py applies to pre-11-02 groups
# The maintainers' seed files and group tables are written in Chinese; these strings are part of their format.
SEED_DELETED = "# 删（{reason}）：{info}"   # a seed line this script removed: the reason, then the seed name
UNVERIFIED = " ⚠️未核实"                   # verify_channels.py's mark after the name of a row it could not verify


def migrate(con) -> None:
    """Add channels.excluded / excluded_reason if missing (safe to call any number of times)."""
    have = {r[1] for r in con.execute("PRAGMA table_info(channels)")}
    for name, typ in (("excluded", "INTEGER NOT NULL DEFAULT 0"), ("excluded_reason", "TEXT")):
        if name not in have:
            con.execute(f"ALTER TABLE channels ADD COLUMN {name} {typ}")
    con.commit()


def hnorm(h: str | None) -> str:
    return urllib.parse.unquote(h or "").strip().lstrip("!@").casefold()


def groups() -> list[str]:
    return sorted(p.name[len("channels-v3-"):-len(".jsonl")] for p in CH.glob("channels-v3-*.jsonl"))


def jsonl_rows(group: str) -> list[tuple[str, dict | None]]:
    out = []
    for line in (CH / f"channels-v3-{group}.jsonl").read_text(encoding="utf-8").splitlines():
        out.append((line, json.loads(line) if line.strip() else None))
    return out


def seed_entries(lines: list[str]) -> list[dict]:
    out = []
    for i, line in enumerate(lines):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        parts = [p.strip() for p in line.split("|")]
        if len(parts) < 10:
            continue
        out.append({"i": i, "tier": parts[0].lstrip("?"), "name": parts[1], "handles": parts[2].split()})
    return out


def md_labels(group: str, handle: str) -> list[str]:
    """Seed names for a handle, read from the group .md tables (verify_channels writes `| seed name | @handle |`)."""
    p = CH / f"channels-v3-{group}.md"
    if not p.exists() or not handle:
        return []
    out = []
    for line in p.read_text(encoding="utf-8").splitlines():
        c = [x.strip() for x in line.strip().strip("|").split("|")] if line.startswith("|") else []
        if len(c) >= 2 and hnorm(c[1]) == hnorm(handle):
            out.append(c[0].replace(UNVERIFIED, ""))
    return out


def find_seed_line(lines: list[str], row: dict, group: str) -> tuple[int | None, str]:
    """Index of the seed line that produced `row` in this group, or (None, why-not)."""
    ents = seed_entries(lines)
    h = hnorm(row.get("handle"))
    labels = md_labels(group, row.get("handle"))
    cands = [e for e in ents if h and h in {hnorm(x) for x in e["handles"]}]
    if not cands and labels:
        cands = [e for e in ents if e["name"] in labels]
    if len(cands) > 1 and labels:
        cands = [e for e in cands if e["name"] in labels] or cands
    if len(cands) > 1:
        tier = row.get("tier")
        cands = [e for e in cands if e["tier"] == tier or REMAP.get(e["tier"]) == tier] or cands
    if len(cands) == 1:
        return cands[0]["i"], cands[0]["name"]
    return None, ("no seed line matches" if not cands else f"{len(cands)} seed lines match: "
                  + ", ".join(lines[e["i"]][:60] for e in cands))


def resolve(con, target: str) -> tuple[str | None, dict | None]:
    """→ (channel_id, a jsonl/db row for display). Looks in the DB first, then the group jsonl files."""
    t = target.strip()
    is_id = bool(re.fullmatch(r"UC[0-9A-Za-z_-]{22}", t))
    for r in con.execute("SELECT channel_id, handle, name, tier, band FROM channels"):
        if (is_id and r["channel_id"] == t) or (not is_id and hnorm(r["handle"]) == hnorm(t)):
            return r["channel_id"], dict(r)
    for g in groups():
        for _, r in jsonl_rows(g):
            if r and ((is_id and r.get("channel_id") == t) or (not is_id and hnorm(r.get("handle")) == hnorm(t))):
                if r.get("channel_id"):
                    return r["channel_id"], r
    return None, None


def edit_sources(cid: str, reason: str, dry_run: bool) -> list[dict]:
    """Comment out the seed line(s) and drop the jsonl/md rows for this channel in every group holding it."""
    changes = []
    for g in groups():
        rows = jsonl_rows(g)
        hits = [r for _, r in rows if r and r.get("channel_id") == cid]
        if not hits:
            continue
        row = hits[0]
        seed_p = CH / f"seed-v3-{g}.txt"
        ch = {"group": g, "removed_rows": hits, "seed_file": seed_p.name, "seed_line": None, "seed_note": None}
        if seed_p.exists():
            lines = seed_p.read_text(encoding="utf-8").splitlines()
            idx, info = find_seed_line(lines, row, g)
            if idx is None:
                ch["seed_note"] = info
            else:
                ch["seed_line"] = lines[idx]
                lines[idx] = SEED_DELETED.format(reason=reason, info=info)
                ch["new_line"] = lines[idx]
                if not dry_run:
                    seed_p.write_text("\n".join(lines) + "\n", encoding="utf-8")
        else:
            ch["seed_note"] = "seed file missing"
        md_p = CH / f"channels-v3-{g}.md"
        labels = md_labels(g, row.get("handle"))
        if not dry_run:
            (CH / f"channels-v3-{g}.jsonl").write_text(
                "".join(line + "\n" for line, r in rows if not (r and r.get("channel_id") == cid)), encoding="utf-8")
            if md_p.exists() and labels:
                pat = re.compile(r"^\| (?:%s)(?:%s)? \| %s \|" % ("|".join(map(re.escape, labels)), re.escape(UNVERIFIED),
                                                                re.escape(row.get("handle") or "")))
                md = md_p.read_text(encoding="utf-8").splitlines()
                keep = [ln for ln in md if not pat.match(ln)]
                ch["md_rows_removed"] = len(md) - len(keep)
                md_p.write_text("\n".join(keep) + "\n", encoding="utf-8")
        changes.append(ch)
    return changes


def reassert(con) -> int:
    n = con.execute("UPDATE channels SET pull_status='skipped' WHERE excluded=1 AND pull_status<>'skipped'").rowcount
    con.commit()
    return n


def run_merge() -> str:
    p = subprocess.run([sys.executable, "-I", str(MERGE)], cwd=db.ROOT, capture_output=True, text=True)
    if p.returncode:
        raise SystemExit(f"merge_channels.py failed:\n{p.stderr}")
    return p.stdout.strip()


def exclude(items: list[tuple[str, str]], dry_run: bool = False, db_only: bool = False,
            merge: bool = True, source: str = "manual") -> list[dict]:
    """items = [(handle or channel id, reason)]. Returns one result dict per item."""
    con = db.connect()
    if not dry_run:
        migrate(con)
    results = []
    for target, reason in items:
        reason = " ".join(reason.split())
        cid, row = resolve(con, target)
        res = {"target": target, "channel_id": cid, "reason": reason, "source": source,
               "handle": (row or {}).get("handle"), "name": (row or {}).get("name"),
               "tier": (row or {}).get("tier"), "band": (row or {}).get("band")}
        if not cid:
            res["error"] = "not found in DB or group jsonl"
            results.append(res)
            print(f"!! {target}: not found")
            continue
        cur = con.execute("SELECT pull_status FROM channels WHERE channel_id=?", (cid,)).fetchone()
        res["pull_status_before"] = cur["pull_status"] if cur else None
        if not dry_run and cur:
            con.execute("UPDATE channels SET excluded=1, excluded_reason=?, pull_status='skipped' WHERE channel_id=?",
                        (reason, cid))
            con.commit()                   # one short transaction per channel
        res["sources"] = [] if db_only else edit_sources(cid, reason, dry_run)
        results.append(res)
        tag = "DRY " if dry_run else ""
        print(f"{tag}excluded {res['handle']} | {res['name']} | {res['tier']}/{res['band']} | {cid} | {reason}"
              + ("" if cur else "  (not in DB: files only)")
              + ("  [was listing: a running puller may flip it back; re-run this script after it moves on]"
                 if res["pull_status_before"] == "listing" else ""))
        for s in res["sources"]:
            print(f"   {s['group']}: jsonl -{len(s['removed_rows'])}"
                  + (f", seed: {s['new_line']}" if s.get("new_line") else f", seed NOT edited ({s['seed_note']})")
                  + (f", md -{s['md_rows_removed']}" if s.get("md_rows_removed") else ""))
        if not res["sources"] and not db_only:
            print("   (no group jsonl holds it; nothing to edit in channels/)")
        if not dry_run:
            with LOG.open("a", encoding="utf-8") as f:
                f.write(json.dumps(dict(res, at=db.now_iso()), ensure_ascii=False) + "\n")
    if not dry_run:
        n = reassert(con)
        if n:
            print(f"re-asserted pull_status='skipped' on {n} excluded channel(s)")
    con.close()
    if merge and not dry_run and not db_only and any(r.get("sources") for r in results):
        print("merge:", run_merge().replace("\n", "\n       "))
    return results


def list_excluded() -> None:
    con = db.connect()
    migrate(con)
    for r in con.execute("""SELECT c.handle, c.name, c.tier, c.band, c.pull_status, c.excluded_reason,
                              (SELECT COUNT(*) FROM videos v WHERE v.channel_id=c.channel_id) n
                            FROM channels c WHERE c.excluded=1 ORDER BY c.tier, c.name"""):
        print(f"{r['handle']} | {r['name']} | {r['tier']}/{r['band']} | {r['pull_status']} | {r['n']} videos | {r['excluded_reason']}")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("targets", nargs="*", help="@handle or UC… channel id")
    ap.add_argument("--reason", help="why (goes into the DB and into the seed file's deletion comment)")
    ap.add_argument("--file", help="TSV: <@handle|UC id><TAB><reason> per line (# comments ok)")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--db-only", action="store_true")
    ap.add_argument("--no-merge", action="store_true")
    ap.add_argument("--list", action="store_true")
    a = ap.parse_args(argv)
    if a.list:
        list_excluded()
        return 0
    items = []
    if a.targets:
        if not a.reason:
            ap.error("--reason is required with targets")
        items += [(t, a.reason) for t in a.targets]
    if a.file:
        for line in Path(a.file).read_text(encoding="utf-8").splitlines():
            if line.strip() and not line.startswith("#"):
                t, _, why = line.partition("\t")
                if not why.strip():
                    ap.error(f"no reason for {t!r} in {a.file}")
                items.append((t.strip(), why.strip()))
    if not items:
        ap.error("nothing to exclude (give targets + --reason, --file, or --list)")
    res = exclude(items, dry_run=a.dry_run, db_only=a.db_only, merge=not a.no_merge)
    return 1 if any(r.get("error") for r in res) else 0


if __name__ == "__main__":
    sys.exit(main())
