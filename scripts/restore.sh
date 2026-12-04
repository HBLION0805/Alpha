#!/usr/bin/env bash
# Bring the Alpha runtime back after a box reset (idempotent; safe to run any time, also as a watchdog).
#   scripts/restore.sh             full: node_modules (npm ci when missing/changed) → data dirs → bars rebuild → scheduler up
#   scripts/restore.sh --ensure    cheap watchdog: scheduler up? (starts it if not; does a full restore only if node_modules is gone)
#   scripts/restore.sh --restart   stop the scheduler (by pid) and start it again (use after moving scripts/ to another checkout)
#   scripts/restore.sh --stop      stop the scheduler (by pid)
# Env: ALPHA_DIR runtime checkout that owns data/ and runs the jobs (default: the repo this script lives in).
# Never touches data/journal/paper.json or any other journal file. Never uses pkill; the scheduler is stopped by pid only.
set -uo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
ALPHA_DIR="${ALPHA_DIR:-$here}"
cd "$ALPHA_DIR" || { echo "restore: ALPHA_DIR $ALPHA_DIR not found" >&2; exit 2; }
mode="${1:-full}"
# same Node-24 lookup order as run.sh: the node already on PATH wins when it is >= 24 (the ~/.local/node24 npm is broken)
node_ge24() { node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; }
if ! node_ge24; then
  for d in /usr/local/bin /home/box/.local/node24/bin /workspace/node-v24.22.0-linux-x64/bin; do
    [ -x "$d/node" ] && PATH="$d:$PATH" node_ge24 && { export PATH="$d:$PATH"; break; }
  done
fi
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { echo "restore: Node 24+ required" >&2; exit 2; }
export TZ=America/New_York
say() { echo "[restore $(date '+%F %T %Z')] $*"; }
state=data/run/scheduler.json

sched_pid() { # prints the pid if a scheduler with a fresh heartbeat (<30 s) is alive, else nothing
  [ -s "$state" ] || return 1
  node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    let ok = false; try { process.kill(s.pid, 0); ok = Date.now() - Date.parse(s.beat) < 30000; } catch {}
    if (ok) console.log(s.pid); process.exit(ok ? 0 : 1);' "$state" 2>/dev/null
}
stop_sched() {
  local pid; pid=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).pid)}catch{}' "$state" 2>/dev/null)
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && { kill "$pid"; for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done; say "scheduler pid $pid stopped"; }
  return 0
}
start_sched() {
  mkdir -p data/run data/logs
  setsid nohup node "$here/scripts/scheduler.ts" --crontab "$here/scripts/alpha.crontab" --dir "$ALPHA_DIR" >>data/logs/scheduler-daemon.out 2>&1 </dev/null &
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do sleep 0.5; p=$(sched_pid) && { say "scheduler up (pid $p, crontab $here/scripts/alpha.crontab, dir $ALPHA_DIR)"; return 0; }; done
  say "scheduler FAILED to start (see data/logs/scheduler-daemon.out)"; return 1
}

case "$mode" in
  --stop) stop_sched; exit 0;;
  --restart) stop_sched;;
esac

full=1; [ "$mode" = --ensure ] && [ -d node_modules ] && full=0
if [ $full -eq 1 ]; then
  want=$(sha1sum package-lock.json | cut -d' ' -f1)
  if [ ! -d node_modules ] || [ "$(cat node_modules/.restore-lock-sha 2>/dev/null)" != "$want" ]; then
    say "npm ci"; npm ci --no-audit --no-fund >/dev/null 2>&1 || { say "npm ci FAILED"; exit 1; }
    echo "$want" >node_modules/.restore-lock-sha
  else say "node_modules ok"; fi
  mkdir -p data/out data/logs data/run data/journal data/journal-backups
  say "bars rebuild (skips fresh files; reports symbols that fail)"
  for t in 1 2; do npm run -s bars -- --rebuild 2>&1 | grep -E '^\[bars\]' ; done
fi
if p=$(sched_pid); then say "scheduler already running (pid $p)"; else start_sched || exit 1; fi
node "$here/scripts/scheduler.ts" --next 1 --crontab "$here/scripts/alpha.crontab"
