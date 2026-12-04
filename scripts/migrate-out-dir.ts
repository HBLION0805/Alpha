/**
 * One-time copy of the legacy data/out (wiped on every box reset) into the reset-safe data/reports, relative to the
 * current directory. No-op when ALPHA_OUT_DIR is set, data/out is missing or data/reports already exists.
 * Called by scripts/run.sh, scripts/job.sh and scripts/restore.sh before they create the out dir. See src/storage/paths.ts.
 */
import { migrateLegacyOutDir } from "../src/storage/paths.ts";

const r = migrateLegacyOutDir();
if (r.copied) console.log(`[out-dir] copied ${r.from} → ${r.to} (legacy data/out left in place)`);
