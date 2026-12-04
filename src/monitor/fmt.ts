/**
 * Shared formatting for monitor briefs. Every number comes from a ChartResult; a miss renders 数据缺失 + source + error.
 * Inferences are tagged （推断）. Timestamps are shown in ET.
 */
import type { ChartBar, ChartResult } from "../adapters/yahooChart.ts";

export const MISSING = "数据缺失";
export const INF = "（推断）";
const STALE_HOURS = 36;

const fix = (x: number, d: number) => x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const signed = (x: number, d: number) => (x >= 0 ? "+" : "") + fix(x, d);

/** ISO → "2026-11-30 16:00 ET" */
export function etStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ET`;
}

export function px(r: ChartResult | undefined, digits = 2): string {
  return r?.ok ? fix(r.price, digits) : MISSING;
}

/** change vs prevClose; null when missing */
export function chg(r: ChartResult | undefined): { abs: number; pct: number } | null {
  if (!r?.ok || r.prevClose == null || r.prevClose === 0) return null;
  const abs = r.price - r.prevClose;
  return { abs, pct: (abs / r.prevClose) * 100 };
}

/** "来源 Yahoo chart ^TNX · 2026-11-30 16:00 ET[ ⚠️ 已滞后 Nh]" or "来源 … · 拉取失败：<error>" */
export function src(r: ChartResult | undefined, now: Date = new Date(), staleHours = STALE_HOURS): string {
  if (!r) return `来源 未拉取 · 拉取失败：无数据`;
  if (!r.ok) return `来源 ${r.source} · 拉取失败：${r.error}`;
  const ageH = (now.getTime() - new Date(r.at).getTime()) / 3_600_000;
  return `来源 ${r.source} · ${etStamp(r.at)}` + (ageH > staleHours ? ` ⚠️ 已滞后 ${Math.floor(ageH)}h` : "");
}

/** "- 10Y 美债收益率：4.923%（较前收 +0.005 / +0.10%）· 来源 Yahoo chart ^TNX · 2026-11-30 16:00 ET" */
export function qline(label: string, r: ChartResult | undefined, o: { digits?: number; unit?: string; now?: Date } = {}): string {
  const d = o.digits ?? 2;
  if (!r?.ok) return `- ${label}：${MISSING} · ${src(r, o.now)}`;
  const c = chg(r);
  const delta = c ? `（较前收 ${signed(c.abs, d)} / ${signed(c.pct, 2)}%）` : `（前收${MISSING}）`;
  return `- ${label}：${fix(r.price, d)}${o.unit ?? ""}${delta}· ${src(r, o.now)}${rollWarn(r)}`;
}

export const ROLL_WARN_PCT = 5;
/** continuous futures (=F) jump at a contract roll (BZ=F 2026-11-30: Jan settled 95.66 → Feb 88.50): a > 5% "change" is flagged, not interpreted */
export function rollWarn(r: ChartResult | undefined): string {
  const c = r?.ok && r.symbol.endsWith("=F") ? chg(r) : null;
  return c && Math.abs(c.pct) > ROLL_WARN_PCT ? ` ⚠️ 较前收变动超过 ${ROLL_WARN_PCT}%，连续合约可能刚换月，涨跌幅不可靠${INF}` : "";
}

export function inf(text: string): string {
  return text + INF;
}

/** simple moving average of the last n values */
export function sma(xs: number[], n: number): number | null {
  if (n <= 0 || xs.length < n) return null;
  let s = 0;
  for (const x of xs.slice(-n)) s += x;
  return s / n;
}

/** Wilder ATR(n): seed = mean of first n TRs, then (prev*(n-1)+tr)/n. Needs n+1 bars. */
export function atr(daily: ChartBar[], n = 14): number | null {
  if (n <= 0 || daily.length < n + 1) return null;
  const tr: number[] = [];
  for (let i = 1; i < daily.length; i++) {
    const b = daily[i]!, pc = daily[i - 1]!.c;
    tr.push(Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc)));
  }
  let a = tr.slice(0, n).reduce((s, x) => s + x, 0) / n;
  for (const x of tr.slice(n)) a = (a * (n - 1) + x) / n;
  return a;
}

const completed = (daily: ChartBar[], n: number, excludeDate?: string) =>
  (excludeDate ? daily.filter((b) => b.t !== excludeDate) : daily).slice(-n);

/** highest high over the last n completed bars (bar dated `excludeDate`, e.g. today, is dropped) */
export function hi(daily: ChartBar[], n: number, excludeDate?: string): number | null {
  const xs = completed(daily, n, excludeDate);
  return n > 0 && xs.length ? Math.max(...xs.map((b) => b.h)) : null;
}

/** lowest low over the last n completed bars (bar dated `excludeDate`, e.g. today, is dropped) */
export function lo(daily: ChartBar[], n: number, excludeDate?: string): number | null {
  const xs = completed(daily, n, excludeDate);
  return n > 0 && xs.length ? Math.min(...xs.map((b) => b.l)) : null;
}
