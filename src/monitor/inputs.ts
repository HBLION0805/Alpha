/**
 * Local inputs for the monitoring CLI (read-only): paper journal (open positions, equity, today's opened risk),
 * tactical candidates (high-beta screener JSON + optional data/in/tactical.json). No network, no broker calls.
 */
import { existsSync, readFileSync } from "node:fs";
import { equityAtStartOf, newRiskOpened } from "../options/riskCap.ts";
import type { PaperPosition } from "./types.ts";
import type { Tactical } from "./premarket.ts";

type Entry = { id?: string; symbol?: string; openedAt?: string | null; closedAt?: string | null; status?: string; pnl?: number | null; maxLoss?: number | null; stop?: string | null;
  invalidation?: string | null; underlyingAtEntry?: number | null; strategy?: string; source?: string; mode?: string; kind?: string; view?: { direction?: string }; legs?: { underlying?: string }[] };
export interface Journal { capital: number; entries: Entry[]; from: string }

export function readJournal(dir: string, fallbackCapital: number): Journal {
  const f = `${dir}/paper.json`;
  if (!existsSync(f)) return { capital: fallbackCapital, entries: [], from: `${f}（不存在）` };
  try { const j = JSON.parse(readFileSync(f, "utf8")); return { capital: Number(j.capital) > 0 ? Number(j.capital) : fallbackCapital, entries: Array.isArray(j.entries) ? j.entries : [], from: f }; }
  catch { return { capital: fallbackCapital, entries: [], from: `${f}（无法解析）` }; }
}
/** filled and not closed (openedAt-null entries are unfilled / resting orders, PR #36) */
export const openEntries = (j: Journal) => j.entries.filter((e) => e.openedAt && !e.closedAt && !/cancel|expired|rejected/i.test(e.status ?? ""));
const dirOf = (e: Entry): "多" | "空" => (/bear|short|空/i.test(`${e.view?.direction ?? ""} ${e.strategy ?? ""}`) ? "空" : "多");

export function openPositions(j: Journal): PaperPosition[] {
  return openEntries(j).map((e) => ({ id: e.id ?? "?", symbol: (e.symbol ?? e.legs?.[0]?.underlying ?? "?").toUpperCase(), direction: dirOf(e), strategy: e.strategy, stop: e.stop ?? null,
    invalidation: e.invalidation ?? null, underlyingAtEntry: e.underlyingAtEntry ?? null, maxLoss: e.maxLoss ?? null, openedAt: e.openedAt ?? undefined }));
}
/** equity at start of `day`, risk already opened that day, and the long book (Σ max loss of open long positions — a defined-risk proxy) */
export function riskState(j: Journal, day: string) {
  const entries = j.entries.filter((e): e is Entry & { openedAt: string } => !!e.openedAt).map((e) => ({ ...e, closedAt: e.closedAt ?? undefined }));
  const equity = equityAtStartOf(entries, j.capital, day);
  const opened = newRiskOpened(entries, day).usd;
  const longBookUsd = Math.round(openEntries(j).filter((e) => dirOf(e) === "多").reduce((s, e) => s + (Number(e.maxLoss) > 0 ? Number(e.maxLoss) : 0), 0) * 100) / 100;
  return { equity, opened, longBookUsd };
}

export const DEFAULT_SCREENER = "/workspace/mentor/high-beta-screener/high_beta_screener.json";
type ScreenRow = { symbol?: string; is_benchmark?: boolean; is_levered?: boolean; liquidity_caution?: boolean; cannot_size?: boolean; rs_5d_vs_qqq?: number | null; atr14_pct?: number | null; group?: string };
/** top `n` screener names by |5-day RS vs QQQ| (no benchmarks / levered / illiquid), plus data/in/tactical.json [{symbol, why}] named by the mentor or this week's events */
export function loadTactical(inDir: string, screener = process.env.ALPHA_SCREENER || DEFAULT_SCREENER, n = 3): { list: Tactical[]; notes: string[] } {
  const list: Tactical[] = [], notes: string[] = [];
  const named = `${inDir}/tactical.json`;
  if (existsSync(named)) {
    try { for (const t of JSON.parse(readFileSync(named, "utf8")) as { symbol: string; why?: string }[]) if (t?.symbol) list.push({ symbol: t.symbol.toUpperCase(), why: t.why ?? "大佬/当周事件点名", source: named }); }
    catch { notes.push(`${named} 无法解析，已跳过`); }
  }
  if (existsSync(screener)) {
    try {
      const j = JSON.parse(readFileSync(screener, "utf8")) as { as_of_et?: string; rows?: ScreenRow[] };
      const rows = (j.rows ?? []).filter((r) => r.symbol && !r.is_benchmark && !r.is_levered && !r.liquidity_caution && !r.cannot_size && typeof r.rs_5d_vs_qqq === "number");
      rows.sort((a, b) => Math.abs(b.rs_5d_vs_qqq!) - Math.abs(a.rs_5d_vs_qqq!));
      for (const r of rows.slice(0, n)) if (!list.some((t) => t.symbol === r.symbol)) list.push({ symbol: r.symbol!.toUpperCase(), why: `高 beta 筛选（${r.group ?? ""}，5 日相对 QQQ ${r.rs_5d_vs_qqq! > 0 ? "+" : ""}${r.rs_5d_vs_qqq!.toFixed(1)}%）`, source: `high_beta_screener.json（${j.as_of_et ?? "时间未知"}）`, rs5d: r.rs_5d_vs_qqq, atrPct: r.atr14_pct ?? null });
    } catch { notes.push(`${screener} 无法解析，已跳过`); }
  } else notes.push(`高 beta 筛选文件不存在（${screener}），战术个股只用 data/in/tactical.json`);
  return { list, notes };
}
