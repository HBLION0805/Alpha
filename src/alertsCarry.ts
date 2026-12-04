/**
 * alerts-latest.md carry-over. The fast tick (scripts/fast.sh) appends alerts to the journal's alerts.jsonl and records
 * them in SQLite, so the 30-min run.sh `alerts.ts --out` finds 0 new and alerts-latest.md / run.sh stdout would never
 * show them. A marker cursor <dirname(jsonl)>/alerts-latest-cursor.json (same format and code as the Telegram
 * notifier's cursor, src/notify/cursor.ts; a different file) remembers how far alerts-latest.md has shown the jsonl:
 *   before append: verify marker → read complete rows after it ("carried": appended by fast ticks since the last --out run)
 *   after append + --out write: advance marker to the new EOF, save atomically.
 * No marker (first run) or a corrupt one → start at EOF as of before this run's append (nothing carried). A rewritten /
 * shrunk file resyncs after the remembered line, or resets to EOF (nothing carried, never the whole history). A crash
 * before the save re-shows the same rows next run (at-least-once). Rows older than the alert window are not carried.
 */
import { dirname, join } from "node:path";
import { advance, initAtEof, loadCursor, readNew, saveCursor, verify, type Cursor } from "./notify/cursor.ts";
import type { Alert } from "./alerts.ts";

export const MARKER_FILE = "alerts-latest-cursor.json";
export const markerPath = (jsonl: string) => join(dirname(jsonl), MARKER_FILE);

const isStrArr = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
/** enough shape for renderAlertsMarkdown / JSON consumers; anything else is skipped as malformed */
export function asAlertRow(v: unknown): (Alert & { at?: string }) | null {
  const r = v as Record<string, unknown>;
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  if (typeof r.score !== "number" || !Number.isFinite(r.score) || typeof r.headline !== "string") return null;
  if (!isStrArr(r.topics) || !isStrArr(r.watch) || !isStrArr(r.sources) || !Array.isArray(r.links)) return null;
  if (!r.links.every((l) => l && typeof l === "object" && typeof (l as Record<string, unknown>).url === "string")) return null;
  return r as unknown as Alert & { at?: string };
}

export interface CarryStart { cursor: Cursor; carried: Array<Alert & { at?: string }>; malformed: number; note?: string }

/** Called BEFORE this run appends. `sinceMs`: rows whose `at` is older are not carried (unparseable `at` is carried). */
export function readCarried(jsonl: string, marker: string, sinceMs: number, now: Date = new Date()): CarryStart {
  const loaded = loadCursor(marker);
  if (!loaded.cursor) return { cursor: initAtEof(jsonl, now), carried: [], malformed: 0, note: loaded.error ? `${loaded.error}; starting at EOF` : "no marker yet; starting at EOF" };
  const v = verify(jsonl, loaded.cursor, now);
  const note = v.status === "ok" ? undefined : `marker ${v.status}: ${v.reason}`;
  if (v.status === "reset") return { cursor: v.cursor, carried: [], malformed: 0, note };
  let cursor = v.cursor, malformed = 0;
  const carried: CarryStart["carried"] = [], seen = new Set<string>();
  for (const e of readNew(jsonl, cursor, Number.MAX_SAFE_INTEGER)) {
    cursor = advance(cursor, e, now);
    if (seen.has(e.line)) continue;
    seen.add(e.line);
    let row: ReturnType<typeof asAlertRow> = null;
    try { row = asAlertRow(JSON.parse(e.line)); } catch { /* malformed */ }
    if (!row) { malformed++; continue; }
    const at = typeof row.at === "string" ? Date.parse(row.at) : NaN;
    if (Number.isFinite(at) && at < sinceMs) continue;
    carried.push(row);
  }
  return { cursor, carried, malformed, note };
}

/** Called AFTER this run's append and --out write: move past everything now in the file (this run's own rows). */
export function saveMarkerAtEof(jsonl: string, marker: string, from: Cursor, now: Date = new Date()): Cursor {
  let c = from;
  for (const e of readNew(jsonl, from, Number.MAX_SAFE_INTEGER)) c = advance(c, e, now);
  saveCursor(marker, c);
  return c;
}
