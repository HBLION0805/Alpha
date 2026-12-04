#!/usr/bin/env bash
# Scheduled entry point: poll feeds → emit new alerts → refresh digest.
# Usage: scripts/run.sh [--digest-only|--no-digest]
# Out dir: $OUT = ${ALPHA_OUT_DIR:-data/reports} (regenerable; reset-safe — the old data/out was wiped on every box reset)
# Brief: every run → $OUT/brief-latest.md (+ macro-latest.json for the digest, scenarios-latest.json for leader state)
# Chains: data/in/rh-chain/*.json → data/in/<sym>-chain.json (src/cli/chains.ts); options dashboards for each → $OUT/options-*-latest.md
# Volume: 7:00–9:29 (prior session, feeds premarket) and 16:15–16:59 ET → $OUT/volume-latest.md (src/cli/volume.ts)
# Env: ALPHA_VOLUME=1 forces volume; ALPHA_NODE_BIN (dir with node 24), ALPHA_DB, ALPHA_ALERT_THRESHOLD, ALPACA_KEY/ALPACA_SECRET (optional)
set -uo pipefail
cd "$(dirname "$0")/.."
[ -n "${ALPHA_NODE_BIN:-}" ] && export PATH="$ALPHA_NODE_BIN:$PATH"
for d in /home/box/.local/node24/bin /workspace/node-v24.22.0-linux-x64/bin; do
  node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null && break
  [ -x "$d/node" ] && export PATH="$d:$PATH"
done
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || { echo "Node 24+ required (set ALPHA_NODE_BIN)" >&2; exit 2; }
# $OUT = regenerable output only; plan cards, trade plans, alerts history (append-only), flash snapshots and the
# paper ledger live in the persistent journal (src/storage/paths.ts; ALPHA_JOURNAL_DIR, default data/journal)
journal="${ALPHA_JOURNAL_DIR:-data/journal}"
OUT="${ALPHA_OUT_DIR:-data/reports}"
# one-time copy of a leftover data/out → data/reports (no-op once data/reports exists or ALPHA_OUT_DIR is set)
node scripts/migrate-out-dir.ts || echo "[run] data/out → data/reports copy failed" >&2
mkdir -p "$OUT" data/logs "$journal"
exec 9>data/.run.lock
flock -n 9 || { echo "[run] previous run still active; skipping" >&2; exit 0; }
log="data/logs/run-$(date +%Y%m%d).log"
{
  echo "=== $(date '+%F %T %Z') ==="
  if [ "${1:-}" != "--digest-only" ]; then
    # Trump on BOTH platforms: Truth Social (official API → mirror) → data/in/truth-trump.json + merged data/in/trump-posts.json
    # (X comes from the routine's data/in/x-trump.json). A Truth failure is one warning line; the run continues with X only.
    node src/cli/trump.ts 2>&1 | tail -2 || echo "[run] trump fetch failed → X only"
    node src/cli/poll.ts | tail -1
    # option chains: raw Robinhood pages the routine saved (data/in/rh-chain/<SYM>.json, docs/ROUTINE_CHAINS.md) → data/in/<sym>-chain.json
    # for SPY/QQQ/IWM + every optionable watchlist symbol; one symbol failing skips only that symbol
    [ -d data/in/rh-chain ] && { node src/cli/chains.ts --build || echo "[run] chains build failed"; }
    hm=$(TZ=America/New_York date +%H%M)
    # volume anomalies: prior session before the open, today's after 16:15 ET (or ALPHA_VOLUME=1)
    if [ "${ALPHA_VOLUME:-}" = "1" ] || { [ "$hm" -ge 0700 ] && [ "$hm" -lt 0930 ]; } || { [ "$hm" -ge 1615 ] && [ "$hm" -lt 1700 ]; }; then
      node src/cli/volume.ts --out "$OUT/volume-latest.md" >/dev/null || echo "[run] volume failed"
    fi
    # ONE daily brief every run (macro + premarket + scenarios + levels; each series fetched once). Its alarms and
    # leading-scenario changes go into the store, so the alert step below picks them up.
    node src/cli/brief.ts --out "$OUT/brief-latest.md" >/dev/null || echo "[run] brief failed"
    node src/cli/alerts.ts --out "$OUT/alerts-latest.md" --jsonl "$journal/alerts.jsonl"
    # shadow tracks A/B (docs/SHADOW_TRACKS.md): after the post-close brief, weekdays 16:30-18:59 ET; idempotent (later runs are no-ops)
    dow0=$(TZ=America/New_York date +%u)
    if [ "$dow0" -le 5 ] && [ "$hm" -ge 1630 ] && [ "$hm" -lt 1900 ]; then
      node src/cli/shadow.ts || echo "[run] shadow failed"
    fi
    # paper ledger close step (Mon–Fri 15:45–16:59 ET): mark with the routine's fresh Robinhood quotes
    # (data/in/rh-option-quotes.json, see docs/ROUTINE_PAPER.md), then expire (settles after 16:00; VIX needs
    # data/in/settle.json, else stays pending) and the Friday 15:45 mentor weekend rule; then the review report.
    dow=$(TZ=America/New_York date +%u)
    if [ "$dow" -le 5 ] && [ "$hm" -ge 1545 ] && [ "$hm" -lt 1700 ] && [ -s "$journal/paper.json" ]; then
      node src/cli/paper.ts mark || echo "[run] paper mark failed"
      node src/cli/paper.ts expire || echo "[run] paper expire failed"
      node src/cli/review.ts >/dev/null || echo "[run] review failed"
    fi
  fi
  if [ "${1:-}" != "--no-digest" ]; then
    [ "${1:-}" = "--digest-only" ] && { node src/cli/brief.ts --no-alarms --out "$OUT/brief-latest.md" >/dev/null || echo "[run] brief failed"; }
    # options dashboard per saved chain (refresh list from `chains --need`; SPY also → options-latest.md as before).
    # Expired contracts are dropped and stale chains labelled 过时 by options.ts; a failing symbol does not stop the others.
    syms=$(node src/cli/chains.ts --need) || syms=SPY
    for s in ${syms//,/ }; do
      f="data/in/$(echo "$s" | tr 'A-Z' 'a-z')-chain.json"; [ -s "$f" ] || continue
      out="$OUT/options-$(echo "$s" | tr 'A-Z' 'a-z')-latest.md"; [ "$s" = "SPY" ] && out="$OUT/options-latest.md"
      node src/cli/options.ts "$f" --out "$out" >/dev/null || echo "[run] options $s failed"
    done
    node src/cli/digest.ts --hours 24 --out "$OUT/digest-latest.md"
  fi
} >>"$log" 2>&1
status=$?
# surface new alerts on stdout for whatever invoked us (cron mail, agent, notifier)
[ "${1:-}" != "--digest-only" ] && [ -s "$OUT/alerts-latest.md" ] && find "$OUT/alerts-latest.md" -newer data/.run.lock -print -quit >/dev/null && cat "$OUT/alerts-latest.md"
exit $status
