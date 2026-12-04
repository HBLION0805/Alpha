/**
 * Should a scheduled job run now? (docs/RUNTIME.md). Cron fires on the wall clock only; the NYSE calendar and the
 * release calendar decide whether the slot is meaningful. Skips are logged by job.sh, never silent.
 */
import { existsSync, readFileSync } from "node:fs";
import { eciEvents, type CalendarEvent } from "../../src/ingest/officialCalendar.ts";
import { NYSE_EARLY_CLOSE, NYSE_HOLIDAYS, addDays, covered, dow, etDate, isTradingDay } from "../../src/macro/nyse.ts";

export interface Gate { run: boolean; reason: string }
export type JobName = "run-0730" | "poll" | "bars" | "premarket" | "flash-0830" | "flash-0900" | "intraday-1030" | "intraday-1530" | "close" | "overnight";
export const JOBS: readonly JobName[] = ["run-0730", "poll", "bars", "premarket", "flash-0830", "flash-0900", "intraday-1030", "intraday-1530", "close", "overnight"];

/** 08:30 ET releases on `date` from calendar/releases-<year>.json + the BLS ECI list (same sources as src/cli/flash.ts); null = calendar unreadable */
export function releases0830(date: string, root = "."): CalendarEvent[] | null {
  const year = Number(date.slice(0, 4)), f = `${root}/calendar/releases-${year}.json`;
  if (!existsSync(f)) return null;
  let evs: CalendarEvent[];
  try { evs = (JSON.parse(readFileSync(f, "utf8")) as { events: CalendarEvent[] }).events; } catch { return null; }
  return [...evs, ...eciEvents(year)].filter((e) => e.date === date && e.timeEt === "08:30");
}

export function gate(job: string, now: Date, root = "."): Gate {
  const date = etDate(now);
  if (!(JOBS as readonly string[]).includes(job)) return { run: false, reason: `unknown job "${job}"` };
  const cal = covered(date) ? "" : "（NYSE 日历未覆盖该年，按工作日处理）";
  if (job === "overnight") {
    const tomorrow = addDays(date, 1);
    if (dow(date) === 5 || dow(date) === 6) return { run: false, reason: `overnight is Sun–Thu (ET date ${date}, dow ${dow(date)})` };
    if (!isTradingDay(tomorrow)) return { run: false, reason: `next day ${tomorrow} is not a trading day (${NYSE_HOLIDAYS[tomorrow] ?? "weekend"})` };
    return { run: true, reason: `next day ${tomorrow} trades${cal}` };
  }
  if (!isTradingDay(date)) return { run: false, reason: `${date} is not an NYSE trading day (${NYSE_HOLIDAYS[date] ?? "weekend"})` };
  if (job === "intraday-1530" && NYSE_EARLY_CLOSE[date]) return { run: false, reason: `${date} early close (${NYSE_EARLY_CLOSE[date]}); 15:30 is after the close` };
  if (job === "flash-0830" || job === "flash-0900") {
    const r = releases0830(date, root);
    if (r === null) return { run: true, reason: `release calendar for ${date.slice(0, 4)} unreadable → run (never skip on doubt)` };
    return r.length ? { run: true, reason: `08:30 release: ${r.map((e) => e.kind).join(",")}` } : { run: false, reason: `no 08:30 ET release on ${date} (QA C2 = N/A)` };
  }
  return { run: true, reason: `trading day ${date}${cal}` };
}
