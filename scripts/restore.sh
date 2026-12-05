#!/usr/bin/env bash
# Bring the Alpha runtime back after a box reset (idempotent; safe to run any time, also as a watchdog).
#   scripts/restore.sh             full: node_modules (npm ci when missing/changed) → data dirs → bars rebuild → scheduler up
#   scripts/restore.sh --ensure    cheap watchdog: scheduler up? (starts it if not; does a full restore only if node_modules is gone)
#   scripts/restore.sh --restart   stop the scheduler (verified pid) and start it again; no npm ci / bars rebuild
#   scripts/restore.sh --stop      stop the scheduler (verified pid)
#   scripts/restore.sh --telegram-test   send one Telegram test message (scripts/notifier.sh --test); exit code passed through
# Telegram notifier: full/--ensure also run `scripts/notifier.sh --ensure` (always, even if the scheduler step failed; exit 1
#   if either failed); --stop/--restart also stop/restart it. ALPHA_NOTIFIER=0 skips the notifier entirely (box without
#   a Telegram env file; ALPHA_TELEGRAM_ENV, default /workspace/alpha-secrets/telegram.env, contents never printed).
# Env: ALPHA_DIR runtime checkout that owns data/ and runs the jobs (default: the repo this script lives in).
#      ALPHA_CRONTAB crontab to run (default: scripts/alpha.crontab next to this script).
# "Is a scheduler running?" = is data/run/scheduler.lock held (the daemon holds it for its whole life). The heartbeat in
# data/run/scheduler.json only serves to spot a FROZEN daemon. A pid is only ever killed after /proc/<pid>/cmdline shows
# it is scheduler.ts and --dir is this ALPHA_DIR (so a recycled pid or another checkout's daemon is never killed). Never touches data/journal/paper.json or any other journal file. Never uses pkill.
set -uo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
ALPHA_DIR="${ALPHA_DIR:-$here}"
crontab="${ALPHA_CRONTAB:-$here/scripts/alpha.crontab}"
cd "$ALPHA_DIR" || { echo "restore: ALPHA_DIR $ALPHA_DIR not found" >&2; exit 2; }
ALPHA_DIR="$(pwd)"
mode="${1:-full}"
say() { echo "[restore $(date '+%F %T %Z')] $*"; }
mkdir -p data/run data/logs
# one restore at a time (fd 7 is closed for the scheduler so the daemon never holds this lock)
exec 7>data/run/restore.lock
flock -w 120 7 || { say "another restore is running"; exit 1; }
# same Node-24 lookup order as run.sh: the node already on PATH wins when it is >= 24 (the ~/.local/node24 npm is broken)
node_ge24() { node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; }
if ! node_ge24; then
  for d in /usr/local/bin /home/box/.local/node24/bin /workspace/node-v24.22.0-linux-x64/bin; do
    [ -x "$d/node" ] && PATH="$d:$PATH" node_ge24 && { export PATH="$d:$PATH"; break; }
  done
fi
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { echo "restore: Node 24+ required" >&2; exit 2; }
export TZ=America/New_York
state=data/run/scheduler.json
lockf=data/run/scheduler.lock

lock_held() { ! flock -n "$lockf" true 2>/dev/null; }
state_info() { # prints "<pid> <heartbeat age in s>" from the state file, or nothing
  [ -s "$state" ] || return 1
  node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    if (!Number.isInteger(s.pid)) process.exit(1);
    const age = Math.round((Date.now() - Date.parse(s.beat)) / 1000);
    console.log(s.pid, Number.isFinite(age) ? Math.max(0, age) : 0);' "$state" 2>/dev/null
}
is_sched() { # this checkout's scheduler only: cmdline has scheduler.ts and --dir $ALPHA_DIR (resolved above)
  local cmd; [ -r "/proc/$1/cmdline" ] || return 1
  cmd=$(tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null)
  printf '%s' "$cmd" | grep -q 'scheduler\.ts' || return 1
  printf '%s\n' "$cmd" | grep -Eq -- "--dir(=| )$(printf '%s' "$ALPHA_DIR" | sed 's/[][().^$*+?{|\\]/\\&/g')( |$)"
}
gone() { ! kill -0 "$1" 2>/dev/null || ! is_sched "$1"; }
wait_gone() { local i; for ((i = 0; i < $2 * 2; i++)); do gone "$1" && return 0; sleep 0.5; done; gone "$1"; }
kill_verified() { # SIGTERM, then SIGKILL, a pid only after checking it is a scheduler; 0 = gone, 1 = still alive, 2 = not a scheduler
  local pid=$1
  is_sched "$pid" || { say "pid $pid is not a scheduler (recycled?) - not killed"; return 2; }
  kill -TERM "$pid" 2>/dev/null
  if ! wait_gone "$pid" 10; then
    is_sched "$pid" && kill -KILL "$pid" 2>/dev/null
    wait_gone "$pid" 5
  fi
  if gone "$pid"; then say "scheduler pid $pid stopped"; return 0; fi
  say "scheduler pid $pid NOT stopped"; return 1
}
wait_unlocked() { local i; for ((i = 0; i < $1 * 2; i++)); do lock_held || return 0; sleep 0.5; done; ! lock_held; }
stop_sched() {
  local pid age
  read -r pid age < <(state_info) || true
  if [ -z "${pid:-}" ] || ! kill -0 "$pid" 2>/dev/null; then
    lock_held && { say "scheduler lock held but no live pid in $state - not killed"; return 1; }
    say "no scheduler running"; return 0
  fi
  kill_verified "$pid"; local rc=$?
  [ $rc -eq 1 ] && return 1
  [ $rc -eq 0 ] && { wait_unlocked 5 || { say "scheduler lock still held after stop"; return 1; }; }
  return 0
}
start_sched() {
  lock_held && { say "scheduler lock held - not starting another"; return 1; }
  setsid nohup node "$here/scripts/scheduler.ts" --crontab "$crontab" --dir "$ALPHA_DIR" >>data/logs/scheduler-daemon.out 2>&1 </dev/null 7>&- &
  local pid age
  for _ in $(seq 20); do
    sleep 0.5
    if lock_held && read -r pid age < <(state_info) && is_sched "$pid"; then say "scheduler up (pid $pid, crontab $crontab, dir $ALPHA_DIR)"; return 0; fi
  done
  say "scheduler FAILED to start (see data/logs/scheduler-daemon.out)"; return 1
}
ensure_sched() { # never starts a second daemon while the lock is held
  lock_held || { start_sched; return; }
  local pid age
  if ! read -r pid age < <(state_info); then say "scheduler lock held, no state yet: waiting"; return 0; fi
  kill -0 "$pid" 2>/dev/null || { say "scheduler lock held, state pid $pid gone: waiting"; return 0; }
  if [ "$age" -gt 300 ]; then
    say "scheduler pid $pid frozen (heartbeat ${age}s old): stopping it"
    kill_verified "$pid" || return 1
    wait_unlocked 5 || { say "scheduler lock still held after stopping pid $pid"; return 1; }
    start_sched; return
  fi
  if [ "$age" -ge 90 ]; then say "scheduler lock held, heartbeat stale ${age}s: waiting"; return 0; fi
  say "scheduler already running (pid $pid)"
}
next_fires() { node "$here/scripts/scheduler.ts" --next 1 --crontab "$crontab"; }
# Telegram notifier daemon (scripts/notifier.sh, verified pids only); ALPHA_NOTIFIER=0 → skipped
notifier() {
  [ "${ALPHA_NOTIFIER:-1}" = 0 ] && { say "notifier skipped (ALPHA_NOTIFIER=0)"; return 0; }
  ALPHA_DIR="$ALPHA_DIR" bash "$here/scripts/notifier.sh" "$@"
}

case "$mode" in
  --stop) stop_sched; rc=$?; notifier --stop || rc=1; exit $rc;;
  --restart) stop_sched || exit 1; start_sched || exit 1; nrc=0; notifier --restart || nrc=1; next_fires; exit $nrc;;
  --telegram-test) ALPHA_DIR="$ALPHA_DIR" bash "$here/scripts/notifier.sh" --test; exit;;
esac

full=1; [ "$mode" = --ensure ] && [ -d node_modules ] && full=0
if [ $full -eq 1 ]; then
  want=$(sha1sum package-lock.json | cut -d' ' -f1)
  if [ ! -d node_modules ] || [ "$(cat node_modules/.restore-lock-sha 2>/dev/null)" != "$want" ]; then
    say "npm ci"; npm ci --no-audit --no-fund >/dev/null 2>&1 || { say "npm ci FAILED"; exit 1; }
    echo "$want" >node_modules/.restore-lock-sha
  else say "node_modules ok"; fi
  . "$here/scripts/ensure-out-dir.sh"
  ensure_out_dir "$here" || say "legacy out-dir copy FAILED" # mkdir dest only after success / dest exists / ALPHA_OUT_DIR is set
  mkdir -p data/logs data/run data/journal data/journal-backups
  say "bars rebuild (skips fresh files; reports symbols that fail)"
  for t in 1 2; do npm run -s bars -- --rebuild 2>&1 | grep -E '^\[bars\]' ; done
fi
src=0; ensure_sched || src=1
nrc=0; notifier --ensure || nrc=1 # always, even when the scheduler step failed
next_fires
[ $src -eq 0 ] && [ $nrc -eq 0 ]
