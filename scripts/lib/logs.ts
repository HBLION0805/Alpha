/**
 * Log housekeeping for the scheduler: drop dated scheduler/job logs older than keepDays (date taken from the file NAME,
 * which is an America/New_York calendar date — not UTC, and not mtime), and rotate the two append-only .out files when
 * they grow past ROTATE_BYTES.
 */
import { copyFileSync, readdirSync, rmSync, statSync, truncateSync } from "node:fs";
import { wallClock } from "./cron.ts";

export const ROTATE_BYTES = 5 * 1024 * 1024;
const ROTATED = ["scheduler-daemon.out", "scheduler-jobs.out"];
const DATED = /^(?:scheduler|job)-(\d{4})(\d{2})(\d{2})\.log$/;
const ET = "America/New_York";

/** UTC day number of the ET calendar date of `nowMs` (so 22:00 ET on Dec 4 is still Dec 4, even though that is Dec 5 UTC) */
export const etDayNumber = (nowMs: number): number => {
  const w = wallClock(new Date(nowMs), ET);
  return Date.UTC(w.y, w.mo - 1, w.d) / 86_400_000;
};

/** returns a human-readable list of what it did (for the scheduler log) */
export function pruneLogs(logDir: string, nowMs: number, keepDays = 30): string[] {
  const done: string[] = [];
  const today = etDayNumber(nowMs);
  for (const name of readdirSync(logDir)) {
    const m = DATED.exec(name);
    if (m) {
      const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
      if (Number.isFinite(day) && today - day > keepDays) { rmSync(`${logDir}/${name}`, { force: true }); done.push(`deleted ${name}`); }
    } else if (ROTATED.includes(name)) {
      const p = `${logDir}/${name}`;
      if (statSync(p).size > ROTATE_BYTES) {
        // copy + truncate (not rename): the daemon's stdout and running jobs keep appending to the same open file,
        // so a rename would leave them writing into <name>.1 forever. Copying replaces an old .1.
        copyFileSync(p, `${p}.1`); truncateSync(p, 0); done.push(`rotated ${name} → ${name}.1`);
      }
    }
  }
  return done;
}
