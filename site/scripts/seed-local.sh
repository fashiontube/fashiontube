#!/usr/bin/env bash
# Apply migrations + seed/*.sql to the LOCAL D1 and upload seed/r2_manifest.txt to the LOCAL R2.
# Never touches Cloudflare: every wrangler call is --local (state lives in site/.wrangler/state).
#   bash scripts/seed-local.sh            # reset local tables, then load everything
#   bash scripts/seed-local.sh --no-reset # keep existing rows (INSERT OR REPLACE)
#   bash scripts/seed-local.sh --no-r2    # skip the R2 upload
#   bash scripts/seed-local.sh --no-reset --dir seed-shorts   # add the Shorts (export_d1.py --shorts-only) on top
#   bash scripts/seed-local.sh --no-reset --dir seed-dev      # dev-only unlabeled Shorts (--dev-unlabeled-shorts)
set -euo pipefail
SITE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$SITE"
export CI=1 # no interactive prompts

RESET=1
R2=1
DIR=seed
while [ $# -gt 0 ]; do
  case "$1" in
    --no-reset) RESET=0 ;;
    --no-r2) R2=0 ;;
    --dir) DIR="$2"; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
# another dir (seed-shorts, seed-dev) is always added on top: never wipe the long videos for it
if [ "$DIR" != seed ]; then RESET=0; fi

shopt -s nullglob
files=("$DIR"/*.sql)
if [ ${#files[@]} -eq 0 ]; then
  echo "no seed files; run: python3 pipeline/export_d1.py --fixture" >&2
  exit 1
fi

echo "== migrations (local)"
npx wrangler d1 migrations apply DB --local 2>&1 | grep -Ev '^\s*$' | tail -n 3
# the accounts database too: the AI routes count their limits there (without it /api/agent answers "internal")
npx wrangler d1 migrations apply USERS --local 2>&1 | grep -Ev '^\s*$' | tail -n 3

if [ "$RESET" = 1 ]; then
  echo "== reset local tables"
  npx wrangler d1 execute DB --local --file scripts/reset-local.sql >/dev/null
fi

echo "== seed ${#files[@]} files"
for f in "${files[@]}"; do
  case "$(basename "$f")" in 0000_reset.sql) continue ;; esac
  printf '  %s … ' "$(basename "$f")"
  npx wrangler d1 execute DB --local --file "$f" >/dev/null
  echo ok
done

npx wrangler d1 execute DB --local --command \
  "SELECT (SELECT COUNT(*) FROM channels) AS channels, (SELECT COUNT(*) FROM videos) AS videos, (SELECT COUNT(*) FROM entities) AS entities" \
  2>/dev/null | grep -E '"(channels|videos|entities)"' | tr -d ' ,' | paste -sd ' ' -

if [ "$R2" = 1 ] && [ -f "$DIR/r2_manifest.txt" ]; then
  echo "== R2 (local) from $DIR/r2_manifest.txt"
  node scripts/r2-put-local.mjs "$DIR/r2_manifest.txt"
fi
echo "done. run: npm run dev"
