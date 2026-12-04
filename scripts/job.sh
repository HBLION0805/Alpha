#!/usr/bin/env bash
# One scheduled Alpha job, run by scripts/scheduler.ts (or any cron). Read-only: no orders, no Robinhood/Alpaca writes.
# Usage: scripts/job.sh <run-0730|poll|bars|premarket|flash-0830|flash-0900|intraday-1030|intraday-1530|close|overnight>
# Env:   ALPHA_DIR  runtime checkout that owns data/ (default: the repo this script lives in)
# Does:  gate (NYSE/release calendar) → per-job lock → timeout → one retry when the output reports missing quotes → log.
# Log:   $ALPHA_DIR/data/logs/job-YYYYMMDD.log (ET date). Exit 0 = ran or deliberately skipped; 1 = job failed.
set -uo pipefail
job="${1:-}"
here="$(cd "$(dirname "$0")/.." && pwd)"
ALPHA_DIR="${ALPHA_DIR:-$here}"
cd "$ALPHA_DIR" || { echo "job.sh: ALPHA_DIR $ALPHA_DIR not found" >&2; exit 2; }
export TZ=America/New_York
# same Node-24 lookup order as run.sh: the node already on PATH wins when it is >= 24 (the ~/.local/node24 npm is broken)
node_ge24() { node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; }
if ! node_ge24; then
  for d in /usr/local/bin /home/box/.local/node24/bin /workspace/node-v24.22.0-linux-x64/bin; do
    [ -x "$d/node" ] && PATH="$d:$PATH" node_ge24 && { export PATH="$d:$PATH"; break; }
  done
fi
mkdir -p data/logs data/run data/out
log="data/logs/job-$(date +%Y%m%d).log"
say() { printf '%s [%s] %s\n' "$(date '+%F %T %Z')" "$job" "$*" >>"$log"; }

case "$job" in run-0730|poll|close|bars|premarket|flash-0830|flash-0900|intraday-1030|intraday-1530|overnight) ;; *) say "unknown job"; echo "unknown job: $job" >&2; exit 2;; esac
exec 8>"data/run/$job.lock"
flock -n 8 || { say "SKIP previous $job still running"; exit 0; }

g=$(node "$here/scripts/schedule-gate.ts" "$job" 2>&1); grc=$?
if [ $grc -ne 0 ]; then say "$g"; [ $grc -eq 3 ] && exit 0; exit 1; fi
say "start · gate: $g · dir=$ALPHA_DIR · src=$here"

journal="${ALPHA_JOURNAL_DIR:-data/journal}"
# the close/poll window runs run.sh's paper mark/expire step: keep a restorable copy of the ledger first (only when it changed)
hm=$(date +%H%M)
if { [ "$job" = poll ] || [ "$job" = close ]; } && [ "$hm" -ge 1545 ] && [ "$hm" -lt 1700 ] && [ -s "$journal/paper.json" ]; then
  mkdir -p data/journal-backups
  last=$(ls -1t data/journal-backups/paper.json.sched-* 2>/dev/null | head -1)
  if [ -z "$last" ] || ! cmp -s "$journal/paper.json" "$last"; then
    cp -p "$journal/paper.json" "data/journal-backups/paper.json.sched-$(date +%Y%m%d-%H%M)" && say "paper.json backed up before mark/expire"
    ls -1t data/journal-backups/paper.json.sched-* | tail -n +21 | xargs -r rm -f
  fi
fi

case "$job" in
  run-0730|poll|close) cmd=(bash scripts/run.sh);;
  premarket)           cmd=(node src/cli/alpha.ts --mode premarket);;
  intraday-1030)       cmd=(node src/cli/alpha.ts --mode intraday --slot 1030);;
  intraday-1530)       cmd=(node src/cli/alpha.ts --mode intraday --slot 1530);;
  overnight)           cmd=(node src/cli/alpha.ts --mode overnight);;
  bars)                cmd=(node src/cli/bars.ts --rebuild);;
  flash-0830)          cmd=(node src/cli/flash.ts --slot 0830);;
  flash-0900)          cmd=(node src/cli/flash.ts --slot 0900);;
esac
# poll/run-0730/close share run.sh, which has its own lock (data/.run.lock); the wrapper timeout keeps a hung fetch from blocking the next slot
limit=600; [ "${cmd[0]}" = bash ] && limit=900
tmp=$(mktemp "data/run/$job.out.XXXXXX")
attempt=1
while :; do
  timeout -k 10 "$limit" "${cmd[@]}" >"$tmp" 2>&1; rc=$?
  tail -n 25 "$tmp" | cut -c1-300 | sed "s/^/    | /" >>"$log"
  # missing quotes are reported, never filled; one retry after 20 s (Yahoo 10 s timeouts are transient).
  # alpha.ts prints "N 数据缺失: SYM(...)" only when something is missing; flash.ts prints "<ok>/<all> quotes".
  miss=0
  case "$job" in
    premarket|intraday-*|overnight) grep -q '数据缺失: ' "$tmp" && miss=1;;
    bars) grep -Eq 'failed [1-9][0-9]* *$' "$tmp" && miss=1;;
    flash-*) q=$(grep -Eo '[0-9]+/[0-9]+ quotes' "$tmp" | tail -1); [ -n "$q" ] && [ "${q%%/*}" != "$(echo "$q" | sed -E 's|[0-9]+/([0-9]+) quotes|\1|')" ] && miss=1;;
  esac
  if [ $attempt -eq 1 ] && [ $miss -eq 1 ]; then
    say "attempt 1 reported missing data → retry once in 20 s"; sleep 20; attempt=2; continue
  fi
  break
done
rm -f "$tmp"
if [ $rc -eq 0 ]; then say "done rc=0 attempts=$attempt"; exit 0; fi
say "FAILED rc=$rc attempts=$attempt"; exit 1
