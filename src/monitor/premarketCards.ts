/**
 * Premarket candidate cards (推荐包规则 §8/§9/§11): 宏观ETF from the chain first, 战术个股 second.
 * Levels from each symbol's own daily ATR(14); nothing invented — a missing quote/ATR skips the symbol.
 */
import type { Card, Direction, Structure } from "./cards.ts";
import { isMonday } from "./cards.ts";
import type { Tier } from "../options/confidence.ts";
import { atr, src } from "./fmt.ts";
import type { Breadth } from "./types.ts";
import { chainKey, koreaBtc, tltMagnet, vixState, type ChainKey, type PremarketInput, type Quadrant } from "./premarketLogic.ts";

const r2 = (x: number) => Math.round(x * 100) / 100;
export const INDEX_ETFS = ["SPY", "QQQ", "IWM", "DIA", "RSP"];
export const TRADE_EXIT = "硬止损：收盘/盘中触及止损即离场，不改成投资（清单 #15）；到目标1先兑现一部分（清单 #10）";

/** macro ETF directions per chain (推荐包规则 §8.1) */
export const CHAIN_ETFS: Record<ChainKey, { long: string[]; short: string[] }> = {
  "1": { long: ["USO", "UCO", "UUP"], short: ["SPY", "QQQ", "IWM", "TLT"] },
  "2": { long: ["UUP"], short: ["IWM", "HYG", "SPY"] },
  "3": { long: ["QQQ", "SPY", "GLD", "SMH", "IWM"], short: ["UUP"] },
  sov: { long: ["GLD", "GLDM"], short: ["TLT"] },
};

/** ATR levels: 多 entry [p−0.25a, p], stop entry_lo − a, t1 p+1.5a, t2 p+3a; 空 mirrored. 2 decimals. */
export function atrLevels(p: number, a: number, dir: Direction): Pick<Card, "entry" | "stop" | "t1" | "t2"> {
  if (dir === "多") return { entry: [r2(p - 0.25 * a), r2(p)], stop: r2(p - 0.25 * a - a), t1: r2(p + 1.5 * a), t2: r2(p + 3 * a) };
  return { entry: [r2(p), r2(p + 0.25 * a)], stop: r2(p + 0.25 * a + a), t1: r2(p - 1.5 * a), t2: r2(p - 3 * a) };
}

const T = {
  thin: "买盘偏薄、可能只有散户在追，大资金还没进场（清单 #49）",
  tech: "只有科技在动却当成全面反弹（清单 #52）",
  vix: "VIX 与指数背离：期货涨而 VIX 也走高，避险情绪在加重（清单 #48）",
  krbtc: "韩国或 BTC 与美股背离，对反弹减分（清单 #6/#38）",
  bearLong: "熊市反弹又猛又长，追多容易买在反弹尾声（清单 #46）",
  bearShort: "熊市反弹可以涨到让人以为趋势反转，空单容易被挤（清单 #46）",
  monday: "周一早盘方向被周末消息和期权换仓放大（清单 #10/#39）",
};

/** pick the relevant fixed traps (推荐包规则 §11) from today's signals */
export function traps(i: PremarketInput, br: Breadth | null): { trapLong: string; trapShort: string } {
  const kb = koreaBtc(i.q), long: string[] = [], short: string[] = [];
  if (tltMagnet(i.q)) long.push(T.thin);
  if (br === "只有科技") long.push(T.tech);
  if (vixState(i.q).div) long.push(T.vix);
  if (kb.agree === false || kb.btcLag) long.push(T.krbtc);
  if (long.length < 2) long.push(T.bearLong);
  if (isMonday(i.date)) short.push(T.monday);
  short.push(T.bearShort);
  return { trapLong: long.slice(0, 2).join("；"), trapShort: short.join("；") };
}

/** medium only if chain known AND VIX < 20 AND breadth 全市场, else low */
export function cardTier(quad: Quadrant, br: Breadth | null, i: PremarketInput): Tier {
  const v = vixState(i.q).level;
  return chainKey(quad.chain) && v != null && v < 20 && br === "全市场" ? "medium" : "low";
}

function makeCard(i: PremarketInput, sym: string, dir: Direction, bucket: Card["bucket"], structure: Structure, tier: Tier, why: string, tr: { trapLong: string; trapShort: string }): Card | null {
  const r = i.q[sym];
  if (!r?.ok) return null;
  const a = atr(r.daily, 14);
  if (a == null || !(a > 0)) return null;
  const c: Card = { symbol: sym, bucket, direction: dir, horizon: "交易", exit: TRADE_EXIT, structure, ...atrLevels(r.price, a, dir),
    timeToTarget: "1–3 个交易日", tier, why, ...tr, quoteSource: src(r, i.now) };
  if (dir === "空" && INDEX_ETFS.includes(sym) && i.longBookUsd > 0) c.isHedge = true;
  return c;
}

/** 5-session % return of `sym` minus QQQ's, from the fetched daily closes; null when either series is short/missing */
export function rs5dVsQqq(i: Pick<PremarketInput, "q">, sym: string): number | null {
  const ret = (s: string) => { const r = i.q[s]; const d = r?.ok ? r.daily : []; const a = d.at(-6)?.c, b = d.at(-1)?.c; return a && b ? (b / a - 1) * 100 : null; };
  const x = ret(sym), y = ret("QQQ");
  return x == null || y == null ? null : x - y;
}

export function premarketCandidates(i: PremarketInput, quad: Quadrant, br: Breadth | null): Card[] {
  const out: Card[] = [], key = chainKey(quad.chain), tier = cardTier(quad, br, i), tr = traps(i, br);
  if (key) {
    const m = CHAIN_ETFS[key];
    const legs: [string, Direction][] = [...m.long.map((s) => [s, "多"] as [string, Direction]), ...m.short.map((s) => [s, "空"] as [string, Direction])];
    for (const [sym, dir] of legs) {
      if (!i.watchlist.includes(sym)) continue;
      const c = makeCard(i, sym, dir, "宏观ETF", "股票+止损", tier, `链条 ${quad.chain}（${quad.label}）→ ${dir === "多" ? "做多" : "做空"} ${sym}（推荐包规则 §1，清单 #31）`, tr);
      if (c) out.push(c);
    }
  }
  let n = 0;
  for (const t of i.tactical) {
    if (n >= 3) break;
    const rs = t.rs5d ?? rs5dVsQqq(i, t.symbol); // named tickers (data/in/tactical.json) carry no screener RS → from fetched daily bars
    const dir: Direction | null = rs == null ? null : rs > 0 && key !== "1" ? "多" : rs < 0 && key !== "3" ? "空" : null;
    if (!dir) continue;
    const structure: Structure = t.atrPct != null && t.atrPct > 5 ? "借记价差" : "股票+止损";
    const c = makeCard(i, t.symbol, dir, "战术个股", structure, tier, `${t.why}（来源：${t.source}）；5 日相对强弱 ${rs! > 0 ? "为正" : "为负"}，链条 ${quad.chain ?? "数据缺失"}`, tr);
    if (c) { out.push(c); n++; }
  }
  return out;
}
