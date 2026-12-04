/**
 * Pure helpers for the intraday brief (10:30 / 15:30 ET): session bars, opening range, VWAP, gap fill, offense/defense tone,
 * card status, close quality, round-number levels. No fetch, no fs. Every number derives from a ChartResult passed in.
 */
import type { ChartBar, ChartResult } from "../adapters/yahooChart.ts";
import { chg } from "./fmt.ts";
import type { PremarketSummary } from "./types.ts";
import { outPath } from "../storage/paths.ts";

export const OFFENSE = ["SMH", "XLK", "XLY", "XLF", "XLI", "ITB"], DEFENSE = ["XLU", "XLV", "XLP"];
export interface CardStatusCard { symbol: string; direction: "多" | "空"; horizon: "交易" | "投资"; entry: [number, number]; stop: number | null; t1: number; t2: number }

const SESSION_OPEN = 9 * 60 + 30, SESSION_CLOSE = 16 * 60;
const ETF = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** ISO → ET date + minutes since midnight */
export function etParts(iso: string): { date: string; min: number } | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = Object.fromEntries(ETF.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}
const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

/** intraday bars whose ET date = date and ET time ∈ [09:30, 16:00) */
export function sessionBars(r: ChartResult | undefined, date: string): ChartBar[] {
  if (!r?.ok) return [];
  return r.intraday.filter((b) => { const e = etParts(b.t); return !!e && e.date === date && e.min >= SESSION_OPEN && e.min < SESSION_CLOSE; });
}

/** high/low of the first `minutes` of the session; null until the window has completed (a bar starting in its last 5 min exists) */
export function openingRange(bars: ChartBar[], minutes = 30): { high: number; low: number } | null {
  const end = SESSION_OPEN + minutes;
  const mins = bars.map((b) => etParts(b.t)?.min ?? -1);
  const win = bars.filter((_, k) => mins[k]! >= SESSION_OPEN && mins[k]! < end);
  if (!win.length || !mins.some((m) => m >= end - 5)) return null;
  return { high: Math.max(...win.map((b) => b.h)), low: Math.min(...win.map((b) => b.l)) };
}

/** Σ(typical×v)/Σv with typical = (h+l+c)/3; null when Σv = 0 (indices carry no volume) */
export function vwap(bars: ChartBar[]): number | null {
  let pv = 0, v = 0;
  for (const b of bars) if (fin(b.v) && b.v > 0) { pv += ((b.h + b.l + b.c) / 3) * b.v; v += b.v; }
  return v > 0 ? pv / v : null;
}

export interface Gap { open: number; prevClose: number; gapPct: number; dir: "上" | "下" | "平"; filled: boolean }
/** open = first session bar open; filled = gap up & session low ≤ prevClose, or gap down & session high ≥ prevClose */
export function gapFill(r: ChartResult | undefined, bars: ChartBar[]): Gap | null {
  const first = bars[0];
  if (!r?.ok || !first || r.prevClose == null || r.prevClose === 0) return null;
  const pc = r.prevClose, open = first.o, gapPct = ((open - pc) / pc) * 100;
  const hi = Math.max(...bars.map((b) => b.h)), lo = Math.min(...bars.map((b) => b.l));
  const dir = open > pc ? "上" : open < pc ? "下" : "平";
  return { open, prevClose: pc, gapPct, dir, filled: dir === "上" ? lo <= pc : dir === "下" ? hi >= pc : true };
}

export type ToneLabel = "偏进攻" | "偏防守" | "混乱并列";
/** avg % OFFENSE − avg % DEFENSE (present symbols only, ≥ 2 each); > +0.3 偏进攻, < −0.3 偏防守, else 混乱并列 */
export function tone(q: Record<string, ChartResult>): { offense: number; defense: number; diff: number; label: ToneLabel } | null {
  const pcts = (xs: string[]) => xs.map((s) => chg(q[s])?.pct).filter(fin);
  const o = pcts(OFFENSE), d = pcts(DEFENSE);
  if (o.length < 2 || d.length < 2) return null;
  const offense = mean(o), defense = mean(d), diff = offense - defense;
  return { offense, defense, diff, label: diff > 0.3 ? "偏进攻" : diff < -0.3 ? "偏防守" : "混乱并列" };
}

export type CardState = "已失效" | "已触发" | "等待中" | "数据缺失";
/** 已失效 if stop touched; 已触发 if session range overlapped the entry zone; else 等待中. t1Hit = t1 touched at/after the trigger bar. */
export function cardStatus(card: CardStatusCard, bars: ChartBar[], price: number | null): { state: CardState; t1Hit: boolean } {
  const pts: { h: number; l: number }[] = bars.map((b) => ({ h: b.h, l: b.l }));
  if (fin(price)) pts.push({ h: price, l: price });
  if (!pts.length) return { state: "数据缺失", t1Hit: false };
  const long = card.direction === "多", [a, b] = card.entry;
  const lo = Math.min(...pts.map((p) => p.l)), hi = Math.max(...pts.map((p) => p.h));
  const trig = pts.findIndex((p) => p.l <= b && p.h >= a);
  const t1Hit = trig >= 0 && pts.slice(trig).some((p) => (long ? p.h >= card.t1 : p.l <= card.t1));
  if (card.stop != null && (long ? lo <= card.stop : hi >= card.stop)) return { state: "已失效", t1Hit };
  return { state: trig >= 0 ? "已触发" : "等待中", t1Hit };
}

export type Dominance = "多头主导" | "空头主导" | "拉锯";
export interface CloseQuality { rangePos: number | null; dominance: Dominance | null; volToday: number; avgVol20: number | null; volRatio: number | null; high: number; low: number }
/** rangePos = (price − low)/(high − low); volume so far vs avg of last 20 completed daily bars (today excluded) */
export function closeQuality(r: ChartResult | undefined, bars: ChartBar[], daily: ChartBar[]): CloseQuality | null {
  if (!r?.ok || !bars.length) return null;
  const high = Math.max(r.price, ...bars.map((b) => b.h)), low = Math.min(r.price, ...bars.map((b) => b.l));
  const rangePos = high > low ? (r.price - low) / (high - low) : null;
  const dominance: Dominance | null = rangePos == null ? null : rangePos >= 0.7 ? "多头主导" : rangePos <= 0.3 ? "空头主导" : "拉锯";
  const today = etParts(r.at)?.date;
  const done = daily.filter((b) => b.t !== today && fin(b.v) && b.v > 0).slice(-20);
  // 5m bars under-count the consolidated tape; Yahoo's own daily bar for today (when present) is the better running total
  const sum5m = bars.reduce((s, b) => s + (fin(b.v) ? b.v : 0), 0), dToday = daily.find((b) => b.t === today);
  const volToday = Math.max(sum5m, dToday && fin(dToday.v) ? dToday.v : 0);
  const avgVol20 = done.length === 20 ? mean(done.map((b) => b.v)) : null;
  const volRatio = avgVol20 && volToday > 0 ? volToday / avgVol20 : null;
  return { rangePos, dominance, volToday, avgVol20, volRatio, high, low };
}

/** two nearest multiples of `step` below (≤ price, nearest first) and above (> price, nearest first) */
export function roundLevels(price: number, step: number): { below: [number, number]; above: [number, number] } {
  const f = Math.floor(price / step) * step;
  return { below: [f, f - step], above: [f + step, f + 2 * step] };
}

/** premarket pack cards, or the Chinese reason there are none */
export function cardsOf(pm: PremarketSummary | null): CardStatusCard[] | string {
  if (!pm) return `今天没有盘前 summary（${outPath("<date>", "premarket.json")}），无卡片可对照`;
  return pm.pack.kind === "NO_TRADE" ? "盘前为 NO_TRADE，无卡片" : pm.pack.cards;
}

/** number formatting shared by the intraday sections */
export const n = (x: number, d = 2) => x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
export const sp = (x: number, d = 2) => { const r = Number(x.toFixed(d)) || 0; return (r >= 0 ? "+" : "") + n(r, d); };
