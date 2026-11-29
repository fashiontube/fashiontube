#!/bin/bash
# Apply every seed file to the remote D1 in order (skips 0000_reset.sql unless RESET=1). Resumable: keeps a done-list.
#   SEED_DIR=seed-shorts bash scripts/seed-remote.sh   # the incremental Shorts import (export_d1.py --shorts-only)
cd "$(dirname "$0")/.." || exit 1
DIR="${SEED_DIR:-seed}"
if head -c 200 "$DIR"/0001_*.sql 2>/dev/null | grep -q "DEV ONLY"; then echo "refusing: $DIR was exported with --dev-unlabeled-shorts (local only)"; exit 2; fi
DONE="$DIR/.remote-done"; touch "$DONE"
for f in "$DIR"/*.sql; do
  b=$(basename "$f")
  [[ "$b" == 0000_reset.sql && "${RESET:-0}" != 1 ]] && continue
  grep -qx "$b" "$DONE" && continue
  echo "$(date '+%H:%M:%S') $b"
  if npx wrangler d1 execute DB --remote --file "$f" --yes >/dev/null 2>"$DIR/.remote-err"; then echo "$b" >> "$DONE"; else echo "FAILED $b"; tail -3 "$DIR/.remote-err"; exit 1; fi
done
echo "$(date '+%H:%M:%S') seed complete"
