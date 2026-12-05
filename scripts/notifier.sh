#!/usr/bin/env bash
# Manage the Telegram notifier daemon (scripts/telegram-notifier.ts: data/journal/alerts.jsonl → Telegram). Idempotent.
#   scripts/notifier.sh --ensure    running and fresh? else start it (frozen > 300 s → stop verified pid, start again);
#                                   then report a failing push (data/run/telegram-status.json ok:false) → exit 1
#   scripts/notifier.sh --stop      stop it (verified pid only); "stopped" only once the pid is gone and the lock is free
#   scripts/notifier.sh --restart   --stop, then --ensure
#   scripts/notifier.sh --test      send ONE labeled test message now (no daemon, cursor untouched); exit code passed through
#   scripts/notifier.sh --status    one line: running?, pid, heartbeat age, cursor line, push status, EOF start (if known)
# Env: ALPHA_DIR runtime checkout that owns data/ (default: the repo this script lives in)
#      ALPHA_TELEGRAM_ENV env file with TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID (default /workspace/alpha-secrets/telegram.env;
#      outside the repo; its contents are never printed). ALPHA_NOTIFIER=0 → --ensure does nothing (box without Telegram).
#      ALPHA_TELEGRAM_API_BASE (tests only) is passed through to the daemon.
# "Is it running?" = is data/run/telegram-notifier.lock held (the daemon holds it for its whole life). The heartbeat in
# data/run/telegram-notifier.json {pid, beat} only serves to spot a FROZEN daemon. A pid is only ever signalled after
# /proc/<pid>/cmdline shows it is telegram-notifier.ts. Never uses pkill. Same pattern as scripts/restore.sh (copied, not sourced).
set -uo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
ALPHA_DIR="${ALPHA_DIR:-$here}"
cd "$ALPHA_DIR" || { echo "notifier: ALPHA_DIR $ALPHA_DIR not found" >&2; exit 2; }
ALPHA_DIR="$(pwd)"
mode="${1:---status}"
say() { echo "$*"; }
mkdir -p data/run data/logs
# same Node-24 lookup order as run.sh / restore.sh
node_ge24() { node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; }
if ! node_ge24; then
  for d in /usr/local/bin /home/box/.local/node24/bin /workspace/node-v24.22.0-linux-x64/bin; do
    [ -x "$d/node" ] && PATH="$d:$PATH" node_ge24 && { export PATH="$d:$PATH"; break; }
  done
fi
node_ge24 || { echo "notifier: Node 24+ required" >&2; exit 2; }
export TZ=America/New_York
export ALPHA_TELEGRAM_ENV="${ALPHA_TELEGRAM_ENV:-/workspace/alpha-secrets/telegram.env}"
envf="$ALPHA_TELEGRAM_ENV"
state=data/run/telegram-notifier.json
lockf=data/run/telegram-notifier.lock
statusf=data/run/telegram-status.json
cursorf="${ALPHA_JOURNAL_DIR:-data/journal}/telegram-push-cursor.json"

lock_held() { ! flock -n "$lockf" true 2>/dev/null; }
state_info() { # prints "<pid> <heartbeat age in s>" from the state file, or nothing
  [ -s "$state" ] || return 1
  node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    if (!Number.isInteger(s.pid)) process.exit(1);
    const age = Math.round((Date.now() - Date.parse(s.beat)) / 1000);
    console.log(s.pid, Number.isFinite(age) ? Math.max(0, age) : 0);' "$state" 2>/dev/null
}
is_notifier() { [ -r "/proc/$1/cmdline" ] && tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null | grep -q 'telegram-notifier\.ts'; }
gone() { ! kill -0 "$1" 2>/dev/null || ! is_notifier "$1"; }
wait_gone() { local i; for ((i = 0; i < $2 * 2; i++)); do gone "$1" && return 0; sleep 0.5; done; gone "$1"; }
kill_verified() { # SIGTERM, then SIGKILL, a pid only after checking it is the notifier; 0 = gone, 1 = still alive, 2 = not a notifier
  local pid=$1
  is_notifier "$pid" || { say "pid $pid is not a telegram notifier (recycled?) - not killed"; return 2; }
  kill -TERM "$pid" 2>/dev/null
  if ! wait_gone "$pid" 10; then
    is_notifier "$pid" && kill -KILL "$pid" 2>/dev/null
    wait_gone "$pid" 5
  fi
  if gone "$pid"; then say "notifier pid $pid stopped"; return 0; fi
  say "notifier pid $pid NOT stopped"; return 1
}
wait_unlocked() { local i; for ((i = 0; i < $1 * 2; i++)); do lock_held || return 0; sleep 0.5; done; ! lock_held; }
stop_notifier() {
  local pid age
  read -r pid age < <(state_info) || true
  if [ -z "${pid:-}" ] || ! kill -0 "$pid" 2>/dev/null; then
    lock_held && { say "notifier lock held but no live pid in $state - not killed"; return 1; }
    say "no notifier running"; return 0
  fi
  kill_verified "$pid"; local rc=$?
  [ $rc -eq 1 ] && return 1
  [ $rc -eq 0 ] && { wait_unlocked 5 || { say "notifier lock still held after stop"; return 1; }; }
  [ $rc -eq 2 ] && lock_held && return 1
  return 0
}
start_notifier() {
  lock_held && { say "notifier lock held - not starting another"; return 1; }
  # close inherited lock fds (5 ctl, 6 fast, 7 restore, 9 run) so the daemon never holds another script's lock
  setsid nohup node "$here/scripts/telegram-notifier.ts" --dir "$ALPHA_DIR" >>data/logs/telegram-daemon.out 2>&1 </dev/null 5>&- 6>&- 7>&- 9>&- &
  local pid age
  for _ in $(seq 20); do
    sleep 0.5
    if lock_held && read -r pid age < <(state_info) && is_notifier "$pid"; then say "notifier up (pid $pid, dir $ALPHA_DIR)"; return 0; fi
  done
  say "notifier FAILED to start (see data/logs/telegram-daemon.out)"; return 1
}
push_status() { # prints the failure line and returns 1 when telegram-status.json says ok:false (already redacted by the daemon)
  [ -s "$statusf" ] || return 0
  local line
  line=$(node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    if (s.ok !== false) process.exit(0);
    const d = new Date(s.since), since = Number.isFinite(d.getTime()) ? d.toLocaleString("sv-SE", { timeZone: "America/New_York" }) : "?";
    const n = Number(s.failures) || 0;
    console.log(`telegram push FAILED: ${n ? `${n} consecutive failures` : "not sending"} since ${since} ET: ${String(s.lastError ?? "?").slice(0, 300)}`);' "$statusf" 2>/dev/null)
  [ -n "$line" ] && { say "$line"; return 1; }
  return 0
}
env_mode_warn() { # group/other bits on the env file → one warning line (never refuses, never prints contents)
  local m; m=$(stat -c %a "$envf" 2>/dev/null) || return 0
  (( 8#$m & 8#077 )) && say "warning: telegram env $envf has mode $m (group/other access); chmod 600 recommended"
  return 0
}
ensure_notifier() { # never starts a second daemon while the lock is held
  [ -f "$envf" ] || { say "notifier FAILED: telegram env file missing ($envf)"; return 1; }
  env_mode_warn
  if ! lock_held; then start_notifier || return 1
  else
    local pid age
    if ! read -r pid age < <(state_info); then say "notifier lock held, no state yet: waiting"
    elif ! kill -0 "$pid" 2>/dev/null; then say "notifier lock held, state pid $pid gone: waiting"
    elif [ "$age" -gt 300 ]; then
      say "notifier pid $pid frozen (heartbeat ${age}s old): restarting"
      kill_verified "$pid" || return 1
      wait_unlocked 5 || { say "notifier lock still held after stopping pid $pid"; return 1; }
      start_notifier || return 1
    else say "notifier already running (pid $pid)"; fi
  fi
  push_status
}
status_line() {
  local pid age run="not running" cur rc=1
  if lock_held; then
    run="running"; rc=0
    if read -r pid age < <(state_info); then run="running (pid $pid, heartbeat ${age}s ago)"; fi
  fi
  cur=$(node -e 'try { console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).lineCount ?? "?"); } catch { console.log("none"); }' "$cursorf" 2>/dev/null)
  local push; push=$(push_status) || rc=1
  local eof; eof=$(node -e '
    const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")), d = new Date(c.eofStartAt);
    if (Number.isFinite(d.getTime()) && Number.isInteger(c.eofStartLine)) console.log(` · started at EOF ${d.toLocaleString("sv-SE", { timeZone: "America/New_York" })} ET (line ${c.eofStartLine})`);' "$cursorf" 2>/dev/null)
  say "notifier $run · cursor line ${cur:-none} · ${push:-push ok}${eof}"
  return $rc
}

case "$mode" in
  --test) node "$here/scripts/telegram-notifier.ts" --test --dir "$ALPHA_DIR" 5>&- 6>&- 7>&- 9>&-; exit;;
  --status) status_line; exit;;
  --ensure|--stop|--restart) ;;
  *) echo "usage: scripts/notifier.sh --ensure|--stop|--restart|--test|--status" >&2; exit 2;;
esac
# one control command at a time (fd 5 is closed for the daemon)
exec 5>data/run/notifier-ctl.lock
flock -w 60 5 || { say "notifier: another notifier.sh is running"; exit 1; }
case "$mode" in
  --stop) stop_notifier; exit;;
  --restart) stop_notifier || exit 1; ensure_notifier; exit;;
  --ensure)
    if [ "${ALPHA_NOTIFIER:-1}" = 0 ]; then say "notifier disabled (ALPHA_NOTIFIER=0)"; exit 0; fi
    ensure_notifier; exit;;
esac
