#!/usr/bin/env bash
# One scheduled Alpha job, run by scripts/scheduler.ts (or any cron). Read-only: no orders, no Robinhood/Alpaca writes.
# Usage: scripts/job.sh <run-0730|poll|bars|premarket|flash-0830|flash-0900|intraday-1030|intraday-1530|close|overnight>
# Env:   ALPHA_DIR  runtime checkout that owns data/ (default: the repo this script lives in)
# Does:  gate (NYSE/release calendar) → per-job lock → timeout → one retry when the output reports missing quotes → log.
# Log:   $ALPHA_DIR/data/logs/job-YYYYMMDD.log (ET date). Exit 0 = ran or deliberately skipped; 1 = job failed;
#        2 = bad usage / unknown job; 130/143 = interrupted by SIGINT/SIGTERM.
# Test-only hooks (never set them in scripts/alpha.crontab):
#   ALPHA_GATE_NOW  ISO timestamp passed to scripts/schedule-gate.ts as `--now` (gate decides as if it were that moment)
#   ALPHA_TEST_HM   HHMM string that replaces `date +%H%M` for the 15:45–17:00 paper.json backup window check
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
mkdir -p data/logs data/run
# regenerable output dir: migrate leftover data/out, mkdir dest only after success / dest exists / ALPHA_OUT_DIR is set
. "$here/scripts/ensure-out-dir.sh"
ensure_out_dir "$here" || true
log="data/logs/job-$(date +%Y%m%d).log"
say() { printf '%s [%s] %s\n' "$(date '+%F %T %Z')" "$job" "$*" >>"$log"; }
# temp files (command output, backup copy) are removed on every exit path; a signal also stops the running command
tmp=""; btmp=""; cpid=""
cleanup() { rm -f -- ${tmp:+"$tmp"} ${btmp:+"$btmp"}; }
on_signal() { # $1 = signal name, $2 = exit code
  trap - INT TERM
  if [ -n "$cpid" ]; then kill -TERM "$cpid" 2>/dev/null; wait "$cpid" 2>/dev/null; fi # timeout forwards TERM, then KILLs after -k
  say "interrupted by SIG$1"; exit "$2"
}
trap cleanup EXIT
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM

case "$job" in run-0730|poll|close|bars|premarket|flash-0830|flash-0900|intraday-1030|intraday-1530|overnight) ;; *) say "unknown job"; echo "unknown job: $job" >&2; exit 2;; esac
exec 8>"data/run/$job.lock"
flock -n 8 || { say "SKIP previous $job still running"; exit 0; }

g=$(node "$here/scripts/schedule-gate.ts" "$job" ${ALPHA_GATE_NOW:+--now "$ALPHA_GATE_NOW"} 2>&1); grc=$?
if [ $grc -ne 0 ]; then say "$g"; [ $grc -eq 3 ] && exit 0; exit 1; fi
say "start · gate: $g · dir=$ALPHA_DIR · src=$here"

journal="${ALPHA_JOURNAL_DIR:-data/journal}"
# the close/poll window runs run.sh's paper mark/expire step: keep a restorable copy of the ledger first (only when it changed).
# paper.json is only read here. Backups are named paper.json.sched-YYYYMMDD-HHMMSS[-N]; "newest" and the prune both go by
# the sorted NAME (never mtime), keeping the newest 20.
hm="${ALPHA_TEST_HM:-$(date +%H%M)}"
if { [ "$job" = poll ] || [ "$job" = close ]; } && [ "$hm" -ge 1545 ] && [ "$hm" -lt 1700 ] && [ -s "$journal/paper.json" ]; then
  bdir=data/journal-backups
  mkdir -p "$bdir"
  backups() { ls -1 "$bdir" 2>/dev/null | grep '^paper\.json\.sched-' | LC_ALL=C sort; }
  last=$(backups | tail -n 1)
  if [ -z "$last" ] || ! cmp -s "$journal/paper.json" "$bdir/$last"; then
    btmp="$bdir/.paper.json.sched-tmp.$$"
    if cp "$journal/paper.json" "$btmp"; then
      base="$bdir/paper.json.sched-$(date +%Y%m%d-%H%M%S)"; dest="$base"; n=0
      # ln never overwrites an existing name (atomic), so a rerun in the same second gets a -N suffix instead
      until ln "$btmp" "$dest" 2>/dev/null; do
        n=$((n + 1)); dest="$base-$n"
        [ $n -gt 50 ] && { dest=""; break; }
      done
      rm -f -- "$btmp"; btmp=""
      if [ -n "$dest" ]; then
        say "paper.json backed up before mark/expire → $dest"
        backups | head -n -20 | sed "s|^|$bdir/|" | xargs -r -d '\n' rm -f --
      else say "paper.json backup FAILED (no free name for $base)"; fi
    else say "paper.json backup FAILED (cp)"; fi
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
# fast tick (scripts/fast.sh) interplay: wait for data/run/fast.lock before run.sh, so run.sh never finds data/.run.lock
# held by a fast tick (fast.sh takes .run.lock only inside fast.lock) and is never skipped because of it. run.sh inherits
# fd 6, so fast ticks skip while it runs. A fast tick lasts < 100 s; after ALPHA_FAST_WAIT_S (default 120) run anyway.
if [ "${cmd[0]}" = bash ]; then
  exec 6>data/run/fast.lock
  fw0=$(date +%s%3N)
  flock -w "${ALPHA_FAST_WAIT_S:-120}" 6 & cpid=$!; wait "$cpid"; frc=$?; cpid="" # background: SIGTERM stays prompt
  if [ $frc -eq 0 ]; then
    fw=$(( $(date +%s%3N) - fw0 )); [ $fw -gt 1000 ] && say "waited ${fw} ms for fast.lock (fast tick running)"
  else say "fast.lock still held after ${ALPHA_FAST_WAIT_S:-120}s; running run.sh anyway"; fi
fi
tmp=$(mktemp "data/run/$job.out.XXXXXX")
attempt=1
while :; do
  # background + wait so a SIGTERM/SIGINT to this script is handled at once (on_signal stops the command)
  timeout -k 10 "$limit" "${cmd[@]}" >"$tmp" 2>&1 &
  cpid=$!; wait "$cpid"; rc=$?; cpid=""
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
    say "attempt 1 reported missing data → retry once in 20 s"; sleep 20 & cpid=$!; wait "$cpid"; cpid=""; attempt=2; continue
  fi
  break
done
# run.sh exits 0 without doing anything when its own lock (data/.run.lock) is held by an earlier run
skipped=0; [ $rc -eq 0 ] && [ "${cmd[0]}" = bash ] && grep -q 'previous run still active' "$tmp" && skipped=1
rm -f -- "$tmp"; tmp=""
if [ $skipped -eq 1 ]; then say "SKIP run.sh: previous run still active"; exit 0; fi
if [ $rc -eq 0 ]; then say "done rc=0 attempts=$attempt"; exit 0; fi
say "FAILED rc=$rc attempts=$attempt"; exit 1
