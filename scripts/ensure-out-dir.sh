# Sourced by run.sh, job.sh and restore.sh (cwd = the runtime checkout that owns data/).
# Run the one-time data/out → data/reports copy, then mkdir the out dir only when that is safe:
#   - the migrator exited 0, or
#   - the dest already exists, or
#   - ALPHA_OUT_DIR is set (override; the migrator is a no-op and never touches data/out).
# Never mkdir the default dest after a failed migrate — an empty data/reports would make every later
# migrate a no-op, and the leftover archive in data/out would be lost on the next box reset.
# Usage: ensure_out_dir <repo-with-scripts/migrate-out-dir.ts>
ensure_out_dir() {
  local repo="${1:-.}" dest="${ALPHA_OUT_DIR:-data/reports}"
  if node "$repo/scripts/migrate-out-dir.ts"; then
    mkdir -p "$dest"
    return 0
  fi
  if [ -n "${ALPHA_OUT_DIR:-}" ] || [ -e "$dest" ]; then
    mkdir -p "$dest"
    return 0
  fi
  echo "ensure-out-dir: legacy out-dir copy failed; not creating $dest" >&2
  return 1
}
