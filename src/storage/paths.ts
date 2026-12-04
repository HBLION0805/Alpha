/**
 * Persistent vs regenerable storage. Artifacts that cannot be regenerated — plan cards, the daily trade plan, alerts
 * history (append-only), flash snapshots, the paper journal — live under journalDir() (env ALPHA_JOURNAL_DIR, default
 * data/journal). Regenerable output (+ "latest" copies, the brief archive briefs/) lives under outDir() (env ALPHA_OUT_DIR).
 * The old default data/out was wiped on every box reset ("out" is a reserved directory name: 2026-10-30 and ongoing),
 * so the default is now data/reports, which survives a reset. migrateLegacyOutDir() copies a leftover data/out once into
 * data/reports (only when ALPHA_OUT_DIR is unset and data/reports does not exist yet). scripts/run.sh, job.sh and
 * restore.sh call it via scripts/migrate-out-dir.ts; writeAtomic / ensureOutMigrated() also call it once per process so a
 * CLI that writes before the shell migrator cannot create an empty data/reports and skip the copy. Readers of persistent
 * artifacts use readPath(): journal first, then the out-dir copy. One-time journal copy: npm run migrate:journal.
 */
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

export const journalDir = () => process.env.ALPHA_JOURNAL_DIR || "data/journal";
export const DEFAULT_OUT_DIR = "data/reports";
export const LEGACY_OUT_DIR = "data/out";
/** pure path getter (no side effects): ALPHA_OUT_DIR, default data/reports */
export const outDir = () => process.env.ALPHA_OUT_DIR || DEFAULT_OUT_DIR;
export const journalPath = (...p: string[]) => join(journalDir(), ...p);
export const outPath = (...p: string[]) => join(outDir(), ...p);
/** journal copy if present, else the out-dir copy if present, else the journal path (for "missing" messages) */
export function readPath(journalRel: string, outRel = journalRel): string {
  const j = journalPath(journalRel), o = outPath(outRel);
  return existsSync(j) || !existsSync(o) ? j : o;
}
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
/**
 * Parse the pid encoded in a sibling temp name "<destBase>.migrating-<pid>".
 * Returns null if the suffix is not a positive integer pid (so we never guess).
 */
export function migratingTempPid(name: string, destBase: string): number | null {
  const prefix = `${destBase}.migrating-`;
  if (!name.startsWith(prefix)) return null;
  const suffix = name.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return null;
  const pid = Number(suffix);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}
/** true if pid is this process, is alive, or kill(pid,0) is EPERM (exists, not ours). false only on ESRCH. */
export function isPidLiveOrProtected(pid: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ESRCH") return false;
    return true; // keep on EPERM and any other error
  }
}
/** Remove leftover <dest>.migrating-<pid> siblings whose pid is dead (ESRCH). Never deletes a live process's temp, an EPERM pid, or this process's own temp. */
export function sweepMigratingTemps(to: string): void {
  const dir = dirname(to), base = basename(to);
  try {
    for (const name of readdirSync(dir)) {
      const pid = migratingTempPid(name, base);
      if (pid == null || isPidLiveOrProtected(pid)) continue;
      rmSync(join(dir, name), { recursive: true, force: true });
    }
  } catch { /* dest parent missing */ }
}
/**
 * One-time copy (never a move) of the legacy data/out into data/reports, relative to `root`. Copies only when
 * ALPHA_OUT_DIR is unset/empty (an override never reaches into data/out), <root>/data/out is a directory and
 * <root>/data/reports does not exist (an existing dest, even empty, is never touched). Recursive, keeps timestamps;
 * data/out is left in place. Copies into a temp sibling and renames it into place, so a concurrent run or a crash never
 * leaves a half-copied dest. Orphan <dest>.migrating-<pid> temps whose pid is dead (ESRCH) are swept at the start; a live or EPERM pid, and this process's own temp, are left alone. Idempotent: once dest exists,
 * later calls return { copied: false }.
 */
export function migrateLegacyOutDir(root = process.cwd()): { copied: boolean; from?: string; to?: string } {
  if (process.env.ALPHA_OUT_DIR) return { copied: false };
  const from = resolve(root, LEGACY_OUT_DIR), to = resolve(root, DEFAULT_OUT_DIR);
  sweepMigratingTemps(to);
  if (existsSync(to) || !isDir(from)) return { copied: false };
  const tmp = `${to}.migrating-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  try {
    cpSync(from, tmp, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    if (existsSync(to)) return { copied: false }; // someone created dest meanwhile: never overwrite it
    renameSync(tmp, to);
  } catch (e) {
    if (existsSync(to)) return { copied: false };
    throw e;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  return { copied: true, from, to };
}
/** Once per process: run migrateLegacyOutDir() so a writer cannot mkdir an empty default dest and skip the copy. */
let outMigrate: { ok: true; result: ReturnType<typeof migrateLegacyOutDir> } | { ok: false; error: unknown } | undefined;
export function resetOutMigrationForTests(): void { outMigrate = undefined; }
export function ensureOutMigrated(root = process.cwd()): ReturnType<typeof migrateLegacyOutDir> {
  if (outMigrate) { if (!outMigrate.ok) throw outMigrate.error; return outMigrate.result; }
  try {
    const result = migrateLegacyOutDir(root);
    outMigrate = { ok: true, result };
    return result;
  } catch (error) {
    outMigrate = { ok: false, error };
    throw error;
  }
}
/**
 * Resolve a regenerable out path for reading: migrate once (errors leave dest uncreated), then the out-dir path, else
 * a leftover file still in data/out (first-run state such as oil-front.json). An ALPHA_OUT_DIR override never falls back.
 */
export function readOutPath(...p: string[]): string {
  try { ensureOutMigrated(); } catch { /* dest must stay absent so a later retry can still copy */ }
  const o = outPath(...p);
  if (existsSync(o) || process.env.ALPHA_OUT_DIR) return o;
  const legacy = join(LEGACY_OUT_DIR, ...p);
  return existsSync(legacy) ? legacy : o;
}
export const ALERTS_JSONL = "alerts.jsonl";
export const cardRel = (id: string, ext: "md" | "json") => join("cards", `${id}.${ext}`);
export const planRel = (dateEt: string) => join("plans", `${dateEt}.json`);
export const flashRel = (name: string) => join("flash", name);

/** true when `p` is under the default out dir (data/reports) and ALPHA_OUT_DIR is unset. */
export function isDefaultOutTarget(p: string, root = process.cwd()): boolean {
  if (process.env.ALPHA_OUT_DIR) return false;
  const dest = resolve(root, DEFAULT_OUT_DIR), abs = resolve(root, p);
  return abs === dest || abs.startsWith(dest + sep);
}
/** atomic replace (tmp + rename). Migrates a leftover data/out once, but only when the target is under the default out dir — journal writes are never blocked by a migrate failure. */
export function writeAtomic(p: string, body: string): void {
  if (isDefaultOutTarget(p)) ensureOutMigrated();
  mkdirSync(dirname(p), { recursive: true }); writeFileSync(p + ".tmp", body); renameSync(p + ".tmp", p);
}
/** append-only history: never opens the file for truncation */
export function appendJsonl(p: string, rows: unknown[]): void {
  if (!rows.length) return;
  mkdirSync(dirname(p), { recursive: true }); appendFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { flag: "a" });
}
