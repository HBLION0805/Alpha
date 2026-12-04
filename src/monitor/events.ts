/**
 * Event list for the monitoring briefs (overnight / premarket / intraday). Read-only, local files only:
 *  - calendar/releases-<year>.json (official release snapshot with source URLs; tier-2 kept but flagged minor)
 *  - knowledge/calendar/major-events-2026-2027.json (FOMC / CPI / NFP, or data/in/major-events.json via loadMajorEvents)
 *  - knowledge/mentor/checklist/大佬教学清单.md 「当周（M/D–M/D）日历要点」 bullets ("- 周二 12/01：…"), cited as the mentor note
 * No network, nothing invented: an event appears only if one of these files lists it.
 */
import { existsSync, readFileSync } from "node:fs";
import { loadMajorEvents } from "../options/majorEvents.ts";

export interface BriefEvent { date: string; timeEt: string; title: string; source: string; minor?: boolean }

const CHECKLIST = new URL("../../knowledge/mentor/checklist/大佬教学清单.md", import.meta.url);
const releasesFile = (year: number) => new URL(`../../calendar/releases-${year}.json`, import.meta.url);

/** Pure: "## 当周（11/30–12/04）日历要点" bullets → events. Year from `year`; a 12→1 wrap rolls the year. */
export function parseChecklistWeek(md: string, year: number): BriefEvent[] {
  const out: BriefEvent[] = [];
  const sec = md.split(/\n(?=## )/).find((s) => /^## 当周.*日历要点/.test(s.trim()));
  if (!sec) return out;
  const head = sec.match(/当周（(\d{1,2})\/\d{1,2}/);
  const startMonth = head ? Number(head[1]) : null;
  for (const line of sec.split("\n")) {
    const m = line.match(/^-\s*周[一二三四五六日]\s*(\d{1,2})\/(\d{1,2})[：:]\s*(.+)$/);
    if (!m) continue;
    const mo = Number(m[1]), d = Number(m[2]);
    const y = startMonth != null && startMonth === 12 && mo === 1 ? year + 1 : year;
    const t = m[3]!.match(/(\d{1,2}:\d{2})/);
    out.push({ date: `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`, timeEt: t ? t[1]!.padStart(5, "0") : "—", title: m[3]!.trim(), source: "大佬教学清单.md 当周日历要点" });
  }
  return out;
}

export function loadBriefEvents(from: string, to: string, opts: { checklist?: URL | string; releases?: (y: number) => URL | string; majorLocal?: string } = {}): BriefEvent[] {
  const ev: BriefEvent[] = [];
  const years = [...new Set([Number(from.slice(0, 4)), Number(to.slice(0, 4))])];
  for (const y of years) {
    const f = (opts.releases ?? releasesFile)(y);
    if (!existsSync(f)) continue;
    try {
      for (const e of (JSON.parse(readFileSync(f, "utf8")).events ?? []) as { date: string; timeEt: string; title: string; source: string; tier?: number; kind?: string }[])
        ev.push({ date: e.date, timeEt: e.timeEt, title: e.title, source: e.source, minor: e.tier === 2 });
    } catch { /* unreadable snapshot → skipped */ }
  }
  for (const e of loadMajorEvents(opts.majorLocal).events as unknown as { dateET?: string; timeET?: string; title?: string; source?: string }[])
    if (e.dateET && e.title) ev.push({ date: e.dateET, timeEt: e.timeET ?? "—", title: e.title, source: e.source ?? "major-events" });
  const ck = opts.checklist ?? CHECKLIST;
  if (existsSync(ck)) for (const y of years) ev.push(...parseChecklistWeek(readFileSync(ck, "utf8"), y));
  const seen = new Set<string>();
  return ev.filter((e) => e.date >= from && e.date <= to)
    .filter((e) => { const k = `${e.date}|${e.timeEt}|${e.title}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => (a.date + a.timeEt).localeCompare(b.date + b.timeEt));
}
