#!/usr/bin/env bash
# Fast tick (scripts/alpha.crontab: every 2 min, odd minutes 07:01–19:59 ET, Mon–Fri). Read-only: no orders, no journal
# edits except the append-only alerts.jsonl. Feeds the Telegram notifier (scripts/telegram-notifier.ts) with low latency.
# Usage: scripts/fast.sh
# Env:   ALPHA_DIR  runtime checkout that owns data/ (default: the repo this script lives in)
#        ALPHA_JOURNAL_DIR  journal dir (default data/journal), same as run.sh
# Does:  fast.lock → gate (same NYSE calendar as the `poll` job) → data/.run.lock → src/cli/fastPoll.ts --truth (due sources
#        only, src/ingest/fastPolicy.ts) → src/cli/alerts.ts --jsonl (new alerts appended to alerts.jsonl; NO --out:
#        $OUT/alerts-latest.md (default data/reports/, via outPath()) stays owned by run.sh) → log. Worst case 45+5 + 40+5 s + gate < 100 s.
# Log:   $ALPHA_DIR/data/logs/fast-YYYYMMDD.log (ET date). Exit 0 = ran or deliberately skipped; 1 = a step failed;
#        130/143 = interrupted by SIGINT/SIGTERM.
# Test-only hooks: ALPHA_GATE_NOW ISO timestamp passed to scripts/schedule-gate.ts as `--now`.
#        ALPHA_TEST=1  enables the two command overrides below; without it they are IGNORED (the normal node steps run)
#                      and the log gets "WARN ALPHA_FAST_POLL_CMD/ALPHA_FAST_ALERTS_CMD ignored (test-only; needs
#                      ALPHA_TEST=1)" right after fast.lock, before the gate (so even a SKIP tick shows it).
#        ALPHA_FAST_POLL_CMD / ALPHA_FAST_ALERTS_CMD  (only with ALPHA_TEST=1) run `bash -c "$CMD"` instead of the
#        fastPoll / alerts node step (same timeout, cwd and log handling; the alerts command gets the jsonl path as $1).
#        test/fastShE2e.test.ts.
#
# Locks (why run.sh is never skipped because of a fast tick):
#   data/run/fast.lock  (fd 6) held by fast.sh for its whole life. job.sh takes the same lock (waiting up to
#                       ALPHA_FAST_WAIT_S, default 120 s) before it starts run.sh, and run.sh inherits it.
#   data/.run.lock      (fd 9) run.sh's own lock; fast.sh takes it only INSIDE fast.lock, non-blocking.
#   So run.sh never finds .run.lock held by a fast tick (the tick is finished before job.sh gets fast.lock), and a fast
#   tick that collides with run.sh just skips. alerts.jsonl and the SQLite store are only ever written under .run.lock,
#   never by two writers at once.
set -uo pipefail
job=fast
here="$(cd "$(dirname "$0")/.." && pwd)"
ALPHA_DIR="${ALPHA_DIR:-$here}"
cd "$ALPHA_DIR" || { echo "fast.sh: ALPHA_DIR $ALPHA_DIR not found" >&2; exit 2; }
export TZ=America/New_York
# same Node-24 lookup order as job.sh / run.sh
node_ge24() { node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; }
if ! node_ge24; then
  for d in /usr/local/bin /home/box/.local/node24/bin /workspace/node-v24.22.0-linux-x64/bin; do
    [ -x "$d/node" ] && PATH="$d:$PATH" node_ge24 && { export PATH="$d:$PATH"; break; }
  done
fi
mkdir -p data/logs data/run
log="data/logs/fast-$(date +%Y%m%d).log"
say() { printf '%s [%s] %s\n' "$(date '+%F %T %Z')" "$job" "$*" >>"$log"; }
ms() { date +%s%3N; }
# temp files are removed on every exit path; a signal also stops the running command
tmp=""; cpid=""
cleanup() { rm -f -- ${tmp:+"$tmp"}; }
on_signal() { # $1 = signal name, $2 = exit code
  trap - INT TERM
  if [ -n "$cpid" ]; then kill -TERM "$cpid" 2>/dev/null; wait "$cpid" 2>/dev/null; fi # timeout forwards TERM, then KILLs after -k
  say "interrupted by SIG$1"; exit "$2"
}
trap cleanup EXIT
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM
t0=$(ms)

# (a) one fast tick at a time; also held by job.sh around run.sh
exec 6>data/run/fast.lock
flock -n 6 || { say "SKIP fast.lock held (previous fast tick or a run.sh job)"; exit 0; }

# test-only command overrides: honoured only with ALPHA_TEST=1 (a stray env var must never replace the real steps)
poll_cmd="" alerts_cmd=""
if [ -n "${ALPHA_FAST_POLL_CMD:-}${ALPHA_FAST_ALERTS_CMD:-}" ]; then
  if [ "${ALPHA_TEST:-}" = 1 ]; then poll_cmd="${ALPHA_FAST_POLL_CMD:-}"; alerts_cmd="${ALPHA_FAST_ALERTS_CMD:-}"
  else say "WARN ALPHA_FAST_POLL_CMD/ALPHA_FAST_ALERTS_CMD ignored (test-only; needs ALPHA_TEST=1)"; fi
fi

# (b) calendar gate: same rules as the `poll` job (NYSE trading day)
g=$(node "$here/scripts/schedule-gate.ts" poll ${ALPHA_GATE_NOW:+--now "$ALPHA_GATE_NOW"} 2>&1); grc=$?
if [ $grc -eq 3 ]; then say "SKIP gate: $g"; exit 0; fi
if [ $grc -ne 0 ]; then say "gate error rc=$grc: $g"; exit 1; fi

# (c) run.sh's lock: never poll / write alerts while run.sh does (should not happen, see above; belt and braces)
exec 9>data/.run.lock
flock -n 9 || { say "SKIP run.sh holds data/.run.lock"; exit 0; }

journal="${ALPHA_JOURNAL_DIR:-data/journal}"
mkdir -p "$journal"
tmp=$(mktemp "data/run/fast.out.XXXXXX")
failed=0

# (d) Truth + due sources (one summary line)
t1=$(ms)
if [ -n "$poll_cmd" ]; then timeout -k 5 45 bash -c "$poll_cmd" >"$tmp" 2>&1 &
else timeout -k 5 45 node "$here/src/cli/fastPoll.ts" --truth >"$tmp" 2>&1 & fi
cpid=$!; wait "$cpid"; rc=$?; cpid=""
cut -c1-300 "$tmp" | sed "s/^/    | /" >>"$log"
[ $rc -ne 0 ] && { say "fastPoll FAILED rc=$rc"; failed=1; }
t2=$(ms)

# (e) alerts → alerts.jsonl (stdout = markdown, discarded; stderr summary logged)
if [ -n "$alerts_cmd" ]; then timeout -k 5 40 bash -c "$alerts_cmd" fast-alerts "$journal/alerts.jsonl" >/dev/null 2>"$tmp" &
else timeout -k 5 40 node "$here/src/cli/alerts.ts" --jsonl "$journal/alerts.jsonl" >/dev/null 2>"$tmp" & fi
cpid=$!; wait "$cpid"; rc=$?; cpid=""
tail -n 3 "$tmp" | cut -c1-300 | sed "s/^/    | /" >>"$log"
[ $rc -ne 0 ] && { say "alerts FAILED rc=$rc"; failed=1; }
t3=$(ms)

# (f)
note=""; [ $failed -eq 1 ] && note=" (with failures)"
# a wall-clock step (NTP) between two readings could make a duration negative: clamp to 0
d() { [ "$1" -ge 0 ] && echo "$1" || echo 0; }
say "done fast=$(d $((t2 - t1))) alerts=$(d $((t3 - t2))) total=$(d $((t3 - t0)))$note"
exit $failed
