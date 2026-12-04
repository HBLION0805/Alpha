/**
 * Premarket (08:25 ET) pure logic: quadrant + transmission chain (推荐包规则 §1, 清单 #29–#34), breadth (§2, 清单 #52),
 * Korea/BTC overnight check (§6, 清单 #6/#8/#38), TLT magnet (§5, 清单 #49/#50), VIX vs 20 (§4, 清单 #48).
 * Every number comes from the ChartResult map; a missing input yields null (rendered as 数据缺失).
 */
import type { ChartResult } from "../adapters/yahooChart.ts";
import { chg } from "./fmt.ts";
import type { Breadth, BriefBase } from "./types.ts";

export interface Tactical { symbol: string; why: string; source: string; rs5d?: number | null; atrPct?: number | null }
export interface PremarketInput extends BriefBase { date: string; equity: number; openedTodayUsd: number; longBookUsd: number; watchlist: string[]; tactical: Tactical[] }
export type Arrow = "↑" | "↓" | "平";
export interface Quadrant { yields: Arrow | null; dollar: Arrow | null; label: string | null; chain: string | null }
type Q = Record<string, ChartResult>;

export const CHAIN_INFLATION = "① 通胀冲击", CHAIN_RECESSION = "② 衰退上半场", CHAIN_PARTY = "③ 狂欢窗口", CHAIN_SOVEREIGN = "主权信用危机信号";
export type ChainKey = "1" | "2" | "3" | "sov";
export function chainKey(chain: string | null): ChainKey | null {
  if (!chain) return null;
  if (chain.startsWith(CHAIN_INFLATION)) return "1";
  if (chain.startsWith(CHAIN_RECESSION)) return "2";
  if (chain.startsWith(CHAIN_PARTY)) return "3";
  if (chain.startsWith(CHAIN_SOVEREIGN)) return "sov";
  return null;
}

/** % change vs prevClose, null when missing */
export const pct = (r: ChartResult | undefined): number | null => chg(r)?.pct ?? null;
/** absolute change vs prevClose, null when missing */
export const abs = (r: ChartResult | undefined): number | null => chg(r)?.abs ?? null;
const arrow = (x: number | null, up: number): Arrow | null => (x == null ? null : x >= up ? "↑" : x <= -up ? "↓" : "平");

/** yields = ^TNX abs change (±0.02); dollar = DXY % (±0.10%). Chains exactly per 推荐包规则 §1. */
export function quadrant(q: Q): Quadrant {
  const yields = arrow(abs(q["^TNX"]), 0.02), dollar = arrow(pct(q["DX-Y.NYB"]), 0.1);
  if (!yields || !dollar) return { yields, dollar, label: null, chain: null };
  const label = `收益率${yields} 美元${dollar}`;
  let chain: string | null = null;
  if (yields === "↑" && dollar === "↑") {
    const oil = pct(q["CL=F"]);
    if (oil != null && oil >= 0.5) chain = `${CHAIN_INFLATION}（油也涨，股、币承压，空头优先）`;
    else if (oil != null) {
      const d2 = abs(q["2YY=F"]), d10 = abs(q["^TNX"]);
      if (d2 != null && d10 != null)
        chain = d2 > d10 ? "油不涨，先分清增长还是期限溢价：2Y 涨幅大于 10Y，偏增长/政策预期推动"
          : "油不涨，先分清增长还是期限溢价：10Y 涨幅不小于 2Y，偏期限溢价推动，估值承压";
    }
  } else if (yields === "↓" && dollar === "↑") chain = `${CHAIN_RECESSION}（现金为王，金也可能被抛）`;
  else if (yields === "↓" && dollar === "↓") {
    const hyg = pct(q["HYG"]);
    if (hyg != null) chain = hyg >= 0 ? `${CHAIN_PARTY}（HYG 稳住，金、股、币可做多）` : "HYG 走弱：可能衰退上半场，先防守";
  } else if (yields === "↑" && dollar === "↓") {
    const gold = pct(q["GC=F"]);
    if (gold != null) chain = gold >= 1.5 ? `${CHAIN_SOVEREIGN}（债跌+美元跌+金暴涨，系统性风险）` : "金未暴涨：先观察，可能只是期限溢价";
  } else chain = "收益率或美元走平：不落入明确象限，先观察";
  return { yields, dollar, label, chain };
}

/** 只有科技 / 全市场 / 混合; null when the futures needed are missing and the tech rule cannot fire */
export function breadth(q: Q): Breadth | null {
  const es = pct(q["ES=F"]), nq = pct(q["NQ=F"]), ym = pct(q["YM=F"]), rty = pct(q["RTY=F"]);
  if (nq != null && rty != null && nq - rty > 0.5 && rty <= 0) return "只有科技";
  const tech = [pct(q["SMH"]), pct(q["XLK"])].filter((x): x is number => x != null);
  const broad = [pct(q["RSP"]), pct(q["IWM"]), pct(q["DIA"])];
  if (tech.some((x) => x > 0) && broad.every((x) => x != null && x < 0)) return "只有科技";
  if (es == null || nq == null || ym == null || rty == null) return null;
  const xs = [es, nq, ym, rty];
  if ((xs.every((x) => x > 0) || xs.every((x) => x < 0)) && Math.abs(nq - rty) <= 0.5) return "全市场";
  return "混合";
}

const sign = (xs: (number | null)[]): number | null => {
  const v = xs.filter((x): x is number => x != null);
  return v.length ? Math.sign(v.reduce((s, x) => s + x, 0) / v.length) : null;
};

/** Korea chips vs NQ/SMH direction; BTC vs ES. null fields = 数据缺失 */
export function koreaBtc(q: Q): { kr: number | null; us: number | null; agree: boolean | null; btcLag: boolean | null } {
  const kr = sign([pct(q["^KS11"]), pct(q["005930.KS"]), pct(q["000660.KS"])]), us = sign([pct(q["NQ=F"]), pct(q["SMH"])]);
  const es = pct(q["ES=F"]), btc = pct(q["BTC-USD"]);
  return { kr, us, agree: kr == null || us == null ? null : kr === us, btcLag: es == null || btc == null ? null : es > 0 && btc <= 0 };
}

/** 期货涨而 TLT 横着/上涨、BTC 不跟 → 买盘偏薄 (清单 #49/#50). null when an input is missing. */
export function tltMagnet(q: Q): boolean | null {
  const es = pct(q["ES=F"]), tlt = pct(q["TLT"]), btc = pct(q["BTC-USD"]);
  if (es == null || tlt == null || btc == null) return null;
  return es > 0 && tlt >= -0.2 && btc <= 0;
}

/** VIX level vs 20 and direction; div = ES up while VIX also up (清单 #48) */
export function vixState(q: Q): { level: number | null; above20: boolean | null; dir: Arrow | null; div: boolean | null } {
  const v = q["^VIX"], level = v?.ok ? v.price : null, d = pct(v), es = pct(q["ES=F"]);
  return { level, above20: level == null ? null : level >= 20, dir: arrow(d, 0.0001), div: d == null || es == null ? null : es > 0 && d > 0 };
}
