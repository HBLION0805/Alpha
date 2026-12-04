/**
 * Recommendation pack (推荐包规则 §3/§8/§9/§11). Cards are PLANS only — nothing here opens a position; paper
 * entries still need the user's 「好」. Per-trade 0.5–2% (confidence.ts TIERS), daily new-risk cap from riskCap.ts.
 */
import { TIERS, TIER_ZH, type Tier } from "../options/confidence.ts";
import { dailyRiskCapUsd, dailyRiskCapPct } from "../options/riskCap.ts";
import { dow } from "../macro/nyse.ts";

export type Direction = "多" | "空";
export type Horizon = "交易" | "投资";
export type Structure = "股票+止损" | "借记价差" | "蝶式";
export type Bucket = "宏观ETF" | "战术个股";
export interface Card { symbol: string; bucket: Bucket; direction: Direction; horizon: Horizon; exit: string /* 交易: 硬止损…; 投资: 逻辑失效…+持有周期 */;
  structure: Structure; entry: [number, number]; stop: number | null; t1: number; t2: number; timeToTarget: string; tier: Tier;
  riskUsd?: number /* filled by buildPack */; isHedge?: boolean; why: string; trapLong: string; trapShort: string; quoteSource: string }

export const PER_TRADE_MIN_PCT = 0.5, PER_TRADE_MAX_PCT = 2;
export const STRUCTURES: readonly Structure[] = ["股票+止损", "借记价差", "蝶式"];
export const LARGE_LONG_BOOK_PCT = 50; // hedges allowed only when long book ≥ 50% of equity
export const MONDAY_MAX_CARDS = 2;
export const MONDAY_NOTE = "周一以看盘为主，不新开隔夜或事件对冲；有机会也留到收盘前最后一小时、小仓位，不新开隔夜";
const STRIKE_RE = /行权价|strike|\d+\s*[CP]\b/i;
const r2 = (x: number) => Math.round(x * 100) / 100;
const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const money = (x: number) => `$${r2(x).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** per-trade risk in $ (cents): $5k → low 25 / medium 50 / high 75 / highest 100 */
export const perTradeRiskUsd = (equity: number, tier: Tier) => r2(equity * TIERS[tier] / 100);
/** daily new-risk cap — single source is riskCap.ts */
export const dailyNewRiskCap = (date: string, equity: number) => ({ pct: dailyRiskCapPct(date, equity), usd: dailyRiskCapUsd(date, equity) });
export const isMonday = (date: string) => dow(date) === 1;

/** [] when the card is complete and consistent; otherwise Chinese error tags */
export function validateCard(c: Card, equity?: number): string[] {
  const errs: string[] = [], long = c.direction === "多";
  const [a, b] = c.entry ?? [NaN, NaN];
  const entryOk = fin(a) && fin(b) && a > 0 && a <= b;
  if (!entryOk) errs.push("入场区间无效");
  if (!fin(c.stop)) errs.push("缺硬止损");
  else if (entryOk && (long ? !(c.stop < a) : !(c.stop > b))) errs.push("止损在错误一侧");
  if (!fin(c.t1) || !fin(c.t2) || (entryOk && (long ? !(b < c.t1 && c.t1 <= c.t2) : !(a > c.t1 && c.t1 >= c.t2)))) errs.push("目标在错误一侧");
  const exit = c.exit ?? "";
  // 交易 = hard stop, never "turn it into an investment"; 投资 = thesis invalidation + holding period
  const exitOk = c.horizon === "交易" ? exit.includes("硬止损") && !/当投资|逻辑失效/.test(exit)
    : c.horizon === "投资" ? exit.includes("逻辑失效") && exit.includes("持有") : false;
  if (!exitOk) errs.push("交易/投资与出场不匹配");
  const texts = [c.structure, exit, c.why, c.trapLong, c.trapShort, c.timeToTarget].map((s) => s ?? "");
  if (texts.some((s) => STRIKE_RE.test(s))) errs.push("结构里写了行权价");
  else if (!STRUCTURES.includes(c.structure)) errs.push("结构类型无效");
  if (c.riskUsd != null) {
    const ok = fin(c.riskUsd) && c.riskUsd > 0 && (equity == null || (c.riskUsd >= equity * PER_TRADE_MIN_PCT / 100 - 0.005 && c.riskUsd <= equity * PER_TRADE_MAX_PCT / 100 + 0.005));
    if (!ok) errs.push("riskUsd 超出 0.5–2%");
  }
  for (const [k, v] of [["理由", c.why], ["做多陷阱", c.trapLong], ["做空陷阱", c.trapShort], ["报价来源", c.quoteSource], ["到达时间", c.timeToTarget]] as const)
    if (!v || !v.trim()) errs.push(`缺${k}`);
  return errs;
}

export interface PackInput { date: string /* ET YYYY-MM-DD */; equity: number; candidates: Card[]; longBookUsd?: number; openedTodayUsd?: number }
type Dropped = { symbol: string; why: string };
type Cap = { pct: number; usd: number };
export type Pack = { kind: "NO_TRADE"; reasons: string[]; cap: Cap; dropped: Dropped[]; monday: boolean; openedUsd?: number }
  | { kind: "PACK"; cards: Card[]; totalRiskUsd: number; cap: Cap; dropped: Dropped[]; monday: boolean; notes: string[]; openedUsd?: number };

const BUCKET_ORDER: Record<Bucket, number> = { 宏观ETF: 0, 战术个股: 1 };

export function buildPack(i: PackInput): Pack {
  const cap = dailyNewRiskCap(i.date, i.equity), monday = isMonday(i.date), opened = r2(Math.max(0, i.openedTodayUsd ?? 0));
  const dropped: Dropped[] = [], notes: string[] = [], reasons: string[] = [];
  const bigBook = (i.longBookUsd ?? 0) >= i.equity * LARGE_LONG_BOOK_PCT / 100;
  if (monday) notes.push(MONDAY_NOTE);
  const pool: Card[] = [];
  for (const c0 of i.candidates) {
    const c: Card = { ...c0, entry: [...c0.entry] as [number, number], tier: monday ? "low" : c0.tier };
    if (c.isHedge && monday) { dropped.push({ symbol: c.symbol, why: "周一不新开对冲" }); continue; }
    if (c.isHedge && !bigBook) { dropped.push({ symbol: c.symbol, why: `多头仓位不足本金 ${LARGE_LONG_BOOK_PCT}%，不为对冲开空` }); continue; }
    c.riskUsd = perTradeRiskUsd(i.equity, c.tier);
    const errs = validateCard(c, i.equity);
    if (errs.length) { dropped.push({ symbol: c.symbol, why: errs.join("、") }); continue; }
    pool.push(c);
  }
  // 宏观ETF first, then 战术个股; within a bucket higher tier first (stable sort keeps input order otherwise)
  pool.sort((x, y) => BUCKET_ORDER[x.bucket] - BUCKET_ORDER[y.bucket] || TIERS[y.tier] - TIERS[x.tier]);
  const cards: Card[] = [];
  let total = 0;
  for (const c of pool) {
    if (monday && cards.length >= MONDAY_MAX_CARDS) { dropped.push({ symbol: c.symbol, why: `周一最多 ${MONDAY_MAX_CARDS} 张` }); continue; }
    const risk = c.riskUsd ?? 0;
    if (opened + total + risk > cap.usd + 0.005) { dropped.push({ symbol: c.symbol, why: `超出当日新增风险上限 ${money(cap.usd)}（已用 ${money(opened)} + 本包 ${money(total)} + 本卡 ${money(risk)}）` }); continue; }
    cards.push(c); total = r2(total + risk);
  }
  if (!cards.length) {
    reasons.push(!i.candidates.length ? "没有合格候选" : pool.length ? "当日新增风险额度已用完" : "所有候选都未通过卡片校验或被规则剔除");
    return { kind: "NO_TRADE", reasons, cap, dropped, monday, openedUsd: opened };
  }
  return { kind: "PACK", cards, totalRiskUsd: total, cap, dropped, monday, notes, openedUsd: opened };
}

const DIR_ZH: Record<Direction, string> = { 多: "做多", 空: "做空" };
function renderCard(c: Card, n: number, equity: number): string[] {
  const risk = c.riskUsd ?? perTradeRiskUsd(equity, c.tier), pct = equity > 0 ? r2(risk / equity * 100) : NaN;
  return [
    `### ${n}. ${c.symbol}（${c.bucket}${c.isHedge ? " · 对冲" : ""}）`,
    `- 方向：${DIR_ZH[c.direction]}（推断）`,
    `- 交易或投资：${c.horizon} · 出场：${c.exit}`,
    `- 结构类型：${c.structure}（只写结构，不写行权价）`,
    `- 入场区间：${c.entry[0]} – ${c.entry[1]}`,
    `- 止损（硬止损）：${c.stop ?? "数据缺失"}`,
    `- 目标1：${c.t1}`,
    `- 目标2：${c.t2}`,
    `- 到达时间：${c.timeToTarget}`,
    `- 信心档位：${TIER_ZH[c.tier]}（${TIERS[c.tier]}%）`,
    `- 单笔风险：${money(risk)}（${pct}%）`,
    `- 理由（推断）：${c.why}`,
    `- 做多陷阱：${c.trapLong}`,
    `- 做空陷阱：${c.trapShort}`,
    `- 报价来源：${c.quoteSource}`,
  ];
}

/** Chinese markdown section; every card shows all §9 fields (structure type only, never strikes) */
export function renderPack(p: Pack, equity: number): string {
  const total = p.kind === "PACK" ? p.totalRiskUsd : 0;
  const L: string[] = ["## 推荐包（推荐只出计划，不自动开仓；模拟盘开仓仍要用户说「好」）", ""];
  L.push(`当日新增风险上限：${money(p.cap.usd)}（${p.cap.pct}% × 本金 ${money(equity)}）· 已用 ${money(p.openedUsd ?? 0)} · 本包合计 ${money(total)}`);
  if (p.monday) L.push(`- 周一轻仓：${MONDAY_NOTE}（信心档位一律降为「低」，最多 ${MONDAY_MAX_CARDS} 张，不开对冲）`);
  L.push("");
  if (p.kind === "NO_TRADE") L.push("**NO_TRADE**（这是有效输出）", ...p.reasons.map((r) => `- ${r}`));
  else {
    for (const n of p.notes) if (n !== MONDAY_NOTE) L.push(`- ${n}`);
    p.cards.forEach((c, k) => L.push(...renderCard(c, k + 1, equity), ""));
  }
  if (p.dropped.length) L.push("", "未入选：", ...p.dropped.map((d) => `- ${d.symbol}：${d.why}`));
  return L.join("\n").trimEnd() + "\n";
}
