/**
 * Bars cache rebuild from the Yahoo v8 chart API (read-only). The routine normally writes data/in/<SYM>-bars.json from
 * Robinhood get_equity_historicals; after a box reset (bars stale since 2026-11-20) this refills them without Robinhood.
 * Output keeps the Robinhood row shape (begins_at / *_price / volume) so parseBars, barsNeedRefresh and every reader work
 * unchanged, plus `source` so a reader can tell where the file came from. Only completed sessions ≤ `through` are written.
 */
import { readdirSync, existsSync } from "node:fs";
import { fetchChart, type ChartResult } from "./yahooChart.ts";
import { writeBarsFile, barsNeedRefresh } from "./bars.ts";

export interface RebuildRow { begins_at: string; open_price: string; high_price: string; low_price: string; close_price: string; volume: number; session: "reg" }
export interface RebuildDoc { symbol: string; interval: "day"; bounds: "regular"; source: string; rebuiltAt: string; bars: RebuildRow[] }

/** Pure: Yahoo daily series → Robinhood-shaped document with bars dated ≤ through and real volume (indices excepted). */
export function toBarsDoc(sym: string, r: ChartResult, through: string, now: Date): RebuildDoc | null {
  if (!r.ok) return null;
  const isIndex = sym.startsWith("^");
  const bars = r.daily.filter((b) => b.t <= through && (isIndex || b.v > 0) && !(b.o === b.h && b.h === b.l && b.l === b.c && b.v === 0))
    .map((b) => ({ begins_at: `${b.t}T00:00:00Z`, open_price: b.o.toFixed(6), high_price: b.h.toFixed(6), low_price: b.l.toFixed(6), close_price: b.c.toFixed(6), volume: Math.round(b.v), session: "reg" as const }));
  if (!bars.length) return null;
  return { symbol: sym, interval: "day", bounds: "regular", source: `${r.source} (v8, UA header) via npm run bars -- --rebuild`, rebuiltAt: now.toISOString(), bars };
}

/** symbols that already have a bars file in `dir` (SYM-bars.json), upper-cased */
export function existingBarSymbols(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((f) => f.match(/^(.+)-bars\.json$/)?.[1]).filter((s): s is string => !!s && /^[A-Za-z0-9.^=-]{1,12}$/.test(s) && s.toUpperCase() !== "SYM").map((s) => s.toUpperCase());
}

export interface RebuildResult { written: string[]; skipped: string[]; failed: Record<string, string>; /** written, but Yahoo had no bar for `through` yet */ behind: Record<string, string> }
export async function rebuildBars(o: { symbols: string[]; through: string; dir: string; force?: boolean; range?: string; now?: Date; fetch?: typeof fetchChart; concurrency?: number }): Promise<RebuildResult> {
  const res: RebuildResult = { written: [], skipped: [], failed: {}, behind: {} };
  const now = o.now ?? new Date(), get = o.fetch ?? fetchChart;
  const todo = [...new Set(o.symbols.map((s) => s.toUpperCase()))].filter((s) => o.force || barsNeedRefresh(s, o.through, o.dir) || (res.skipped.push(s), false));
  let k = 0;
  const worker = async () => {
    while (k < todo.length) {
      const s = todo[k++]!;
      const r = await get(s.replace(/^([A-Z]{1,5})\.([A-Z])$/, "$1-$2"), { range: o.range ?? "1y" });
      const doc = toBarsDoc(s, r, o.through, now);
      if (!doc) { res.failed[s] = r.ok ? "no completed bars" : r.error; continue; }
      if (doc.bars.at(-1)!.begins_at.slice(0, 10) < o.through) { res.behind[s] = `Yahoo last completed bar ${doc.bars.at(-1)!.begins_at.slice(0, 10)} < ${o.through}`; }
      writeBarsFile(s, doc, o.dir); res.written.push(s);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency ?? 4, todo.length)) }, worker));
  res.written.sort();
  return res;
}
