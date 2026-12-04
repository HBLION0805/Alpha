/**
 * Pure scheduling-loop logic for scripts/scheduler.ts (unit-tested in test/schedLoop.test.ts).
 * Minutes are minute epochs: Math.floor(ms / 60_000).
 */
import { matches, wallClock, type CronJob, type Crontab } from "./cron.ts";

/** catch-up grace in minutes for jobs that are still useful when late; everything else gets DEFAULT_GRACE_MIN.
 *  Time-sensitive jobs (premarket, intraday-*, flash-*, overnight) deliberately stay at the default so a late run is never mislabeled. */
export const DEFAULT_GRACE_MIN = 3;
export const GRACE_MIN: Readonly<Record<string, number>> = { "run-0730": 15, poll: 15, close: 15, bars: 15 };
export const graceFor = (jobName: string): number => GRACE_MIN[jobName] ?? DEFAULT_GRACE_MIN;

/** never scan further back than this, however old `last` is */
export const MAX_SCAN_MIN = 24 * 60;

export interface Slot { job: CronJob; minute: number; late: number }

/**
 * Jobs due for minutes in (last, cur]. A slot within the job's grace is a candidate; candidates are coalesced to ONE fire
 * per job (the most recent minute). Slots older than the grace are returned in `skipped`.
 */
export function due(ct: Crontab, last: number, cur: number, graceMin: (jobName: string) => number = graceFor): { fire: Slot[]; skipped: Slot[] } {
  const fire = new Map<CronJob, Slot>(); const skipped: Slot[] = [];
  for (let m = Math.max(last, cur - MAX_SCAN_MIN) + 1; m <= cur; m++) {
    const w = wallClock(new Date(m * 60_000), ct.tz);
    for (const job of ct.jobs) {
      if (!matches(job, w)) continue;
      const slot = { job, minute: m, late: cur - m };
      if (slot.late <= graceMin(job.name)) fire.set(job, slot); else skipped.push(slot); // ascending m → the last set wins
    }
  }
  return { fire: [...fire.values()].sort((a, b) => a.minute - b.minute || a.job.line - b.job.line), skipped };
}

/** backward clock step: when cur < last, restart from cur - 1 (so cur itself is processed) and report how far it went back */
export function nextLast(last: number, cur: number): { last: number; backBy: number } {
  return cur < last ? { last: cur - 1, backBy: last - cur } : { last, backBy: 0 };
}

/** startup value of `last` from the persisted data/run/scheduler.last content (a single integer); invalid or future → cur */
export function initLast(saved: string | undefined, cur: number): number {
  const t = saved?.trim() ?? "";
  if (!/^\d+$/.test(t)) return cur;
  const n = Number(t);
  return Number.isSafeInteger(n) && n <= cur ? n : cur;
}
