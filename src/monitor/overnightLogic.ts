/**
 * Pure helpers for the overnight brief (src/monitor/overnight.ts): futures at the US cash close, Korea chip read,
 * BTC four states, and the 次日倾向 driver scoring. No network, no fs.
 */
import type { ChartBar, ChartResult, ChartSeries } from "../adapters/yahooChart.ts";
import { chg, etStamp } from "./fmt.ts";
import { etDate, isTradingDay, prevTradingDay, NYSE_EARLY_CLOSE } from "../macro/nyse.ts";
import type { Lean } from "./types.ts";

const etDay = (iso: string) => etStamp(iso).slice(0, 10);
const etHm = (iso: string) => etStamp(iso).slice(11, 16);
/** "HH:MM" of the cash close on an ET date (13:00 on NYSE early-close days) */
export const cashCloseTime = (d: string) => (NYSE_EARLY_CLOSE[d] ? "13:00" : "16:00");

/** last trading day whose cash close (ET) is at or before `now` */
export function lastCashCloseDate(now: Date): string {
  const today = etDate(now);
  return isTradingDay(today) && etHm(now.toISOString()) >= cashCloseTime(today) ? today : prevTradingDay(today);
}

/**
 * Futures price at the cash close of `cashDate`: close of the last intraday bar on that ET date whose start is before
 * the close time (a 15:45 15m bar closes at 16:00; a bar starting at 16:00 is already after-hours). null when no such bar.
 */
export function futAtCashClose(r: ChartResult | undefined, cashDate: string): { price: number; at: string } | null {
  if (!r?.ok) return null;
  const cut = cashCloseTime(cashDate);
  let best: ChartBar | null = null;
  for (const b of r.intraday) if (etDay(b.t) === cashDate && etHm(b.t) < cut && Number.isFinite(b.c)) best = b;
  return best ? { price: best.c, at: best.t } : null;
}

/** today's daily bar in the exchange tz (date of `at`), or null */
function todayBar(r: ChartSeries): ChartBar | null {
  const d = new Date(r.at).toLocaleDateString("en-CA", { timeZone: r.tz || "UTC" });
  const last = r.daily.at(-1);
  return last && last.t === d ? last : null;
}

export type KoreaVerdict = "资金在追" | "一起走弱" | "冲高回落" | "分化/平淡";
export interface KoreaRead { leader: "三星" | "SK 海力士"; samPct: number; hynPct: number; verdict: KoreaVerdict; why: string }

const rangePos = (r: ChartSeries, b: ChartBar | null) => (b && b.h > b.l ? (r.price - b.l) / (b.h - b.l) : null);
const fadedFromHigh = (r: ChartSeries, b: ChartBar | null) =>
  !!b && r.prevClose != null && b.h >= r.prevClose * 1.02 && b.h - r.price >= 0.5 * (b.h - r.prevClose);

/** Samsung (005930.KS) vs SK Hynix (000660.KS) by % vs prevClose; null when either is missing */
export function koreaRead(sam: ChartResult | undefined, hyn: ChartResult | undefined): KoreaRead | null {
  const cs = chg(sam), ch = chg(hyn);
  if (!sam?.ok || !hyn?.ok || !cs || !ch) return null;
  const bs = todayBar(sam), bh = todayBar(hyn);
  const leader = cs.pct >= ch.pct ? "三星" : "SK 海力士";
  const ps = rangePos(sam, bs), ph = rangePos(hyn, bh);
  if (cs.pct >= 1 && ch.pct >= 1 && ps != null && ph != null && ps >= 0.7 && ph >= 0.7)
    return { leader, samPct: cs.pct, hynPct: ch.pct, verdict: "资金在追", why: "两只都涨 ≥1% 且价格在今日区间上 30%" };
  if (cs.pct < 0 && ch.pct < 0) return { leader, samPct: cs.pct, hynPct: ch.pct, verdict: "一起走弱", why: "两只都低于前收" };
  const faded = [fadedFromHigh(sam, bs) ? "三星" : "", fadedFromHigh(hyn, bh) ? "SK 海力士" : ""].filter(Boolean);
  if (faded.length) return { leader, samPct: cs.pct, hynPct: ch.pct, verdict: "冲高回落", why: `${faded.join("、")}日内高点曾 ≥ 前收 +2%，已回吐 ≥ 一半涨幅` };
  return { leader, samPct: cs.pct, hynPct: ch.pct, verdict: "分化/平淡", why: "未满足追买 / 一起走弱 / 冲高回落条件" };
}

export type BtcState = "主动突破" | "回踩有人接" | "到阻力上不去" | "到支撑没人买" | "区间中部";

/** R/S over the 20 completed daily bars before today (last bar = today, UTC dates); null when < 21 bars */
export function btcState(r: ChartResult | undefined): { state: BtcState; support: number; resistance: number } | null {
  if (!r?.ok || r.daily.length < 21) return null;
  const today = r.daily.at(-1)!, prior = r.daily.slice(-21, -1);
  const R = Math.max(...prior.map((b) => b.h)), S = Math.min(...prior.map((b) => b.l)), p = r.price;
  const state: BtcState = p > R ? "主动突破"
    : today.l <= S * 1.01 && p >= today.l * 1.015 ? "回踩有人接"
    : today.h >= R * 0.99 && p <= today.h * 0.985 ? "到阻力上不去"
    : p <= S * 1.01 ? "到支撑没人买" : "区间中部";
  return { state, support: S, resistance: R };
}

/** one 次日倾向 driver: +1 bullish, −1 bearish, 0 neutral, null = 数据缺失 */
export interface Driver { name: string; score: 1 | 0 | -1 | null; note: string }
export interface DriverInput { futPcts: number[]; korea: KoreaRead | null; btc: BtcState | null; usdjpy: ChartResult | undefined; tnx: ChartResult | undefined }

export function overnightDrivers(i: DriverInput): Driver[] {
  const out: Driver[] = [];
  if (i.futPcts.length) {
    const avg = i.futPcts.reduce((s, x) => s + x, 0) / i.futPcts.length;
    out.push({ name: "美股期货 vs 现货收盘", score: avg >= 0.3 ? 1 : avg <= -0.3 ? -1 : 0, note: `平均 ${avg >= 0 ? "+" : ""}${avg.toFixed(2)}%（±0.3% 阈值，${i.futPcts.length} 个合约）` });
  } else out.push({ name: "美股期货 vs 现货收盘", score: null, note: "数据缺失" });
  if (i.korea) out.push({ name: "韩国芯片", score: i.korea.verdict === "资金在追" ? 1 : i.korea.verdict === "分化/平淡" ? 0 : -1, note: i.korea.verdict });
  else out.push({ name: "韩国芯片", score: null, note: "数据缺失" });
  if (i.btc) out.push({ name: "BTC 四态", score: i.btc === "主动突破" || i.btc === "回踩有人接" ? 1 : i.btc === "区间中部" ? 0 : -1, note: i.btc });
  else out.push({ name: "BTC 四态", score: null, note: "数据缺失" });
  const j = chg(i.usdjpy);
  if (i.usdjpy?.ok && j) {
    const p = i.usdjpy.price;
    const s = j.pct <= -1 ? -1 : p >= 160 ? -1 : 0;
    out.push({ name: "USDJPY", score: s, note: j.pct <= -1 ? "日元急升，套息平仓风险（清单 #19）" : p >= 160 ? "≥160 干预风险" : "无急变" });
  } else out.push({ name: "USDJPY", score: null, note: "数据缺失" });
  const t = chg(i.tnx);
  if (t) out.push({ name: "10Y 方向", score: t.abs >= 0.03 ? -1 : t.abs <= -0.03 ? 1 : 0, note: `${t.abs >= 0 ? "+" : ""}${(t.abs * 100).toFixed(1)}bp（±3bp 阈值）` });
  else out.push({ name: "10Y 方向", score: null, note: "数据缺失" });
  return out;
}

/** sum ≥ 2 → 偏多, ≤ −2 → 偏空, else 中性; split = ≥2 bullish and ≥2 bearish (清单 #22) */
export function leanOf(ds: Driver[]): { lean: Lean; bull: number; bear: number; split: boolean; known: number } {
  const known = ds.filter((d) => d.score != null);
  const bull = known.filter((d) => d.score === 1).length, bear = known.filter((d) => d.score === -1).length;
  const sum = bull - bear;
  return { lean: sum >= 2 ? "偏多" : sum <= -2 ? "偏空" : "中性", bull, bear, split: bull >= 2 && bear >= 2, known: known.length };
}
