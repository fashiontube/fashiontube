#!/usr/bin/env bash
# Reset videos.embedded_at to NULL for every listed long video that has a vector, in bounded rowid ranges, so the
# embedding job re-embeds them with the write profile (AI_EMBED_WRITE, src/ai/embed-model.ts) into that profile's
# index. Run once per embedding-model switch, AFTER the deploy that set AI_EMBED_WRITE to the new profile (README,
# AI > Switching the embedding model). Reads never look at embedded_at (only the embedding job does), so the old index
# keeps serving complete results while this runs and while the job refills the new one.
#
# Why batches: D1 runs one query at a time; one UPDATE over the whole table (~1.3M rows) would hold the database for
# many seconds and every page that is not edge-cached would fail meanwhile. Each batch is ONE statement over a range
# of BATCH rowids ("SEARCH videos USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)": it reads at most BATCH rows; local
# copy: 10-20 ms for 5,000 rowids, ~4,300 rows changed), then a pause.
#
# Rows touched: is_short = 0, channel_only = 0 and embedded_at stamped before the cutoff (or set aside as failed:…).
# Rows stamped after the cutoff (the new profile's own work: uploads that arrived since the run started) are left alone.
# The cutoff is the time of the first run (kept in the progress file), so start only once the AI_EMBED_WRITE deploy is
# live, and at least 5 minutes after it (a cron run of the old version still in flight could stamp a row after the
# cutoff): a row the OLD profile stamps after the cutoff would never be reset. The script checks the deploy first (below).
# Cost: each reset row = 2 D1 rows written (the row and its new entry in the partial index idx_videos_embed_todo); the
# job's stamp later is 2 more.
#
# Usage (from site/):
#   bash scripts/embed-reset.sh --dry-run                count what each batch would reset (read-only; no progress file)
#   bash scripts/embed-reset.sh --max-batches 3          a trial: 3 batches, then stop (run again to go on)
#   bash scripts/embed-reset.sh                          the whole walk (resumable: run again after Ctrl-C or an error)
# Options
#   --batch N          rowids per batch (default 5000; at most 20000)
#   --pause S          seconds between batches (default 2)
#   --progress FILE    default .wrangler/embed-reset.progress (key=value lines: cutoff, next, end, batches, reset);
#                      delete it to start over
#   --cutoff ISO       reset only rows stamped before this (default: now, on the first run; then the progress file's)
#   --max-batches N    stop after N batches this run
#   --expect PROFILE   the write profile production must report before a real run (default g256): POST
#                      /admin/embed?n=0 with $FASHIONTUBE_ADMIN_TOKEN on $SITE_URL (the deployed site; no default)
#   --no-check         skip that check (only when you know AI_EMBED_WRITE is deployed)
#   --local DIR        a local D1 copy instead of production (wrangler --local --persist-to DIR; no check)
#   --config FILE      wrangler config (default wrangler.jsonc)
# Ctrl-C is safe: a batch is one statement (done or not), and `next` moves only after a batch succeeded.
set -euo pipefail
cd "$(dirname "$0")/.."

BATCH=5000
PAUSE=2
PROGRESS=.wrangler/embed-reset.progress
CUTOFF=""
MAX_BATCHES=0
DRY=0
EXPECT=g256
CHECK=1
LOCAL_DIR=""
CONFIG=wrangler.jsonc
SITE_URL="${SITE_URL:-}"

die() { echo "embed-reset: $*" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --batch) BATCH="${2:?}"; shift ;;
    --pause) PAUSE="${2:?}"; shift ;;
    --progress) PROGRESS="${2:?}"; shift ;;
    --cutoff) CUTOFF="${2:?}"; shift ;;
    --max-batches) MAX_BATCHES="${2:?}"; shift ;;
    --expect) EXPECT="${2:?}"; shift ;;
    --no-check) CHECK=0 ;;
    --local) LOCAL_DIR="${2:?}"; shift ;;
    --config) CONFIG="${2:?}"; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) die "unknown option $1 (--help)" ;;
  esac
  shift
done
[[ "$BATCH" =~ ^[0-9]+$ ]] && [ "$BATCH" -ge 100 ] && [ "$BATCH" -le 20000 ] || die "--batch must be 100..20000"
[[ "$MAX_BATCHES" =~ ^[0-9]+$ ]] || die "--max-batches must be a number"
[[ "$PAUSE" =~ ^[0-9]+([.][0-9]+)?$ ]] || die "--pause must be seconds"

if [ -n "$LOCAL_DIR" ]; then TARGET=(--local --persist-to "$LOCAL_DIR"); WHERE="local copy $LOCAL_DIR"
else TARGET=(--remote); WHERE="PRODUCTION D1"; fi

# One statement through wrangler; prints the JSON result (stdout only). Retries twice on a failed call.
sql() {
  local out err rc try
  err=$(mktemp)
  for try in 1 2 3; do
    rc=0
    out=$(npx wrangler d1 execute DB "${TARGET[@]}" --config "$CONFIG" --json --command "$1" 2>"$err") || rc=$?
    if [ $rc -eq 0 ] && [ -n "$out" ]; then rm -f "$err"; printf '%s' "$out"; return 0; fi
    echo "  wrangler failed (try $try): $(tail -c 400 "$err" | tr '\n' ' ')" >&2
    [ $try -lt 3 ] && sleep $((try * 15))
  done
  rm -f "$err"
  return 1
}
# A value from wrangler's JSON: `field <col>` = results[0][col] of the first statement; `field changes` = rows the first
# statement changed (meta.changes from D1; a local copy reports no meta.changes, so each UPDATE is followed by
# "SELECT changes() AS n" in the same command and that is read instead).
field() { node -e '
  const j = JSON.parse(require("fs").readFileSync(0, "utf8"))
  const rs = Array.isArray(j) ? j : [j]
  const k = process.argv[1]
  const v = k === "changes" ? (rs[0]?.meta?.changes ?? rs[rs.length - 1]?.results?.[0]?.n) : rs[0]?.results?.[0]?.[k]
  if (v === undefined || v === null) { console.error("no " + k + " in " + JSON.stringify(j).slice(0, 300)); process.exit(1) }
  console.log(v)' "$1"; }

# Progress (key=value lines)
get() { [ -f "$PROGRESS" ] && sed -n "s/^$1=//p" "$PROGRESS" | tail -1 || true; }
save() { mkdir -p "$(dirname "$PROGRESS")"; printf 'cutoff=%s\nnext=%s\nend=%s\nbatches=%s\nreset=%s\nbatch=%s\nupdated=%s\n' \
  "$CUTOFF" "$NEXT" "$END" "$BATCHES" "$RESET" "$BATCH" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$PROGRESS.tmp" && mv "$PROGRESS.tmp" "$PROGRESS"; }

if [ $DRY -eq 0 ] && [ -f "$PROGRESS" ]; then
  [ -z "$CUTOFF" ] && CUTOFF=$(get cutoff)
  NEXT=$(get next); END=$(get end); BATCHES=$(get batches); RESET=$(get reset)
  echo "resuming from $PROGRESS: next rowid $NEXT of $END, $BATCHES batches done, $RESET rows reset, cutoff $CUTOFF"
else
  [ -z "$CUTOFF" ] && CUTOFF=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
  NEXT=0; END=""; BATCHES=0; RESET=0
fi
[[ "$CUTOFF" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$ ]] || die "bad cutoff '$CUTOFF' (ISO UTC, e.g. 2026-11-16T15:00:00.000Z)"

# Production must already write with the new profile, or rows the old one re-stamps after the cutoff are never reset.
if [ $DRY -eq 0 ] && [ -z "$LOCAL_DIR" ] && [ $CHECK -eq 1 ]; then
  [ -n "$SITE_URL" ] || die "usage: SITE_URL=https://<your site> bash scripts/embed-reset.sh [options] (the site to check AI_EMBED_WRITE on; no default), or pass --no-check"
  [ -n "${FASHIONTUBE_ADMIN_TOKEN:-}" ] || die "set FASHIONTUBE_ADMIN_TOKEN (to check AI_EMBED_WRITE on $SITE_URL) or pass --no-check"
  status=$(curl -sS -m 30 -X POST -H "Authorization: Bearer $FASHIONTUBE_ADMIN_TOKEN" "$SITE_URL/admin/embed?n=0") || die "status request failed"
  got=$(printf '%s' "$status" | node -e 'const j = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(`${j.write?.profile ?? "?"} ${j.write?.bound ?? "?"}`)') \
    || die "unexpected status reply: $(printf '%s' "$status" | head -c 200)"
  [ "$got" = "$EXPECT true" ] || die "production writes '$got' (profile, index bound); expected '$EXPECT true'. Deploy AI_EMBED_WRITE=$EXPECT with its index first."
  echo "check: production writes with $EXPECT into a bound index"
fi

if [ -z "$END" ]; then
  END=$(sql "SELECT max(rowid) AS m FROM videos" | field m) || die "could not read max(rowid)"
fi
TOTAL=$(( (END + BATCH) / BATCH ))
echo "$WHERE · rowids up to $END · $TOTAL batches of $BATCH · cutoff $CUTOFF · pause ${PAUSE}s$([ $DRY -eq 1 ] && echo ' · DRY RUN (counts only)')"

COND="embedded_at IS NOT NULL AND (embedded_at < '$CUTOFF' OR embedded_at LIKE 'failed:%') AND is_short = 0 AND channel_only = 0"
RUN=0
WOULD=0
while :; do
  if [ "$NEXT" -gt "$END" ]; then
    # rows written while the walk ran get new rowids at the end: extend once more to the current end
    NEW_END=$(sql "SELECT max(rowid) AS m FROM videos" | field m) || die "could not read max(rowid)"
    if [ "$NEW_END" -le "$END" ]; then break; fi
    echo "table grew: rowids now up to $NEW_END"
    END=$NEW_END
    TOTAL=$(( (END + BATCH) / BATCH ))
  fi
  if [ "$MAX_BATCHES" -gt 0 ] && [ "$RUN" -ge "$MAX_BATCHES" ]; then echo "stopped after $RUN batches (--max-batches)"; break; fi
  HI=$((NEXT + BATCH))
  t0=$(date +%s)
  if [ $DRY -eq 1 ]; then
    n=$(sql "SELECT COUNT(*) AS n FROM videos WHERE rowid >= $NEXT AND rowid < $HI AND $COND" | field n) || die "batch at rowid $NEXT failed"
    WOULD=$((WOULD + n))
    echo "batch $((NEXT / BATCH + 1))/$TOTAL rowid $NEXT-$((HI - 1)): would reset $n (so far $WOULD)"
  else
    n=$(sql "UPDATE videos SET embedded_at = NULL WHERE rowid >= $NEXT AND rowid < $HI AND $COND; SELECT changes() AS n" | field changes) \
      || die "batch at rowid $NEXT failed; nothing moved, run again to retry"
    BATCHES=$((BATCHES + 1)); RESET=$((RESET + n))
    NEXT=$HI
    save
    echo "batch $((NEXT / BATCH))/$TOTAL rowid $((NEXT - BATCH))-$((NEXT - 1)): reset $n (total $RESET) $(( $(date +%s) - t0 ))s"
  fi
  [ $DRY -eq 1 ] && NEXT=$HI
  RUN=$((RUN + 1))
  sleep "$PAUSE"
done

if [ $DRY -eq 1 ]; then
  echo "dry run: $WOULD rows would be reset ($((WOULD * 2)) D1 rows written: row + partial-index entry)"
elif [ "$NEXT" -gt "$END" ]; then
  echo "done: $RESET rows reset in $BATCHES batches. Pending now counts them: POST /admin/embed?n=0 (videos.pending)."
  echo "Progress kept in $PROGRESS (delete it before a future switch)."
fi
