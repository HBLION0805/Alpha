/**
 * Persistent vs regenerable storage. Artifacts that cannot be regenerated — plan cards, the daily trade plan, alerts
 * history (append-only), flash snapshots, the paper journal — live under journalDir() (env ALPHA_JOURNAL_DIR, default
 * data/journal). Regenerable output (+ "latest" copies, the brief archive briefs/) lives under outDir() (env ALPHA_OUT_DIR).
 * The old default data/out was wiped on every box reset ("out" is a reserved directory name: 2026-10-30 and ongoing),
 * so the default is now data/reports, which survives a reset. migrateLegacyOutDir() copies a leftover data/out once into
 * data/reports (only when ALPHA_OUT_DIR is unset and data/reports does not exist yet); scripts/run.sh, job.sh and
 * restore.sh call it via scripts/migrate-out-dir.ts. Readers of persistent artifacts use readPath(): journal first, then
 * the out-dir copy. One-time journal copy: npm run migrate:journal.
 */
import { appendFileSync, cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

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
 * One-time copy (never a move) of the legacy data/out into data/reports, relative to `root`. Copies only when
 * ALPHA_OUT_DIR is unset/empty (an override never reaches into data/out), <root>/data/out is a directory and
 * <root>/data/reports does not exist (an existing dest, even empty, is never touched). Recursive, keeps timestamps;
 * data/out is left in place. Copies into a temp sibling and renames it into place, so a concurrent run or a crash never
 * leaves a half-copied dest. Idempotent: once dest exists, later calls return { copied: false }.
 */
export function migrateLegacyOutDir(root = process.cwd()): { copied: boolean; from?: string; to?: string } {
  if (process.env.ALPHA_OUT_DIR) return { copied: false };
  const from = resolve(root, LEGACY_OUT_DIR), to = resolve(root, DEFAULT_OUT_DIR);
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
export const ALERTS_JSONL = "alerts.jsonl";
export const cardRel = (id: string, ext: "md" | "json") => join("cards", `${id}.${ext}`);
export const planRel = (dateEt: string) => join("plans", `${dateEt}.json`);
export const flashRel = (name: string) => join("flash", name);

/** atomic replace (tmp + rename) */
export function writeAtomic(p: string, body: string): void { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p + ".tmp", body); renameSync(p + ".tmp", p); }
/** append-only history: never opens the file for truncation */
export function appendJsonl(p: string, rows: unknown[]): void {
  if (!rows.length) return;
  mkdirSync(dirname(p), { recursive: true }); appendFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { flag: "a" });
}
