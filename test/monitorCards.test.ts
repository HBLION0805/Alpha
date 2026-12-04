/** Recommendation pack cards (src/monitor/cards.ts): per-trade 0.5–2%, hard stop, daily cap, Monday light, hedges, NO_TRADE. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { perTradeRiskUsd, dailyNewRiskCap, validateCard, buildPack, renderPack, type Card } from "../src/monitor/cards.ts";
import type { Tier } from "../src/options/confidence.ts";

const TUE = "2026-12-01", MON = "2026-11-30";
const card = (o: Partial<Card> = {}): Card => ({
  symbol: "SPY", bucket: "宏观ETF", direction: "多", horizon: "交易", exit: "硬止损：跌破止损位认错离场",
  structure: "股票+止损", entry: [100, 101], stop: 98, t1: 104, t2: 107, timeToTarget: "3–5 个交易日", tier: "medium",
  why: "收益率回落、VIX 走低", trapLong: "熊市反弹又猛又长", trapShort: "空头回补挤压", quoteSource: "Yahoo chart SPY · 2026-11-30 16:00 ET", ...o });
const short = (o: Partial<Card> = {}) => card({ direction: "空", entry: [100, 101], stop: 103, t1: 97, t2: 94, ...o });

test("perTradeRiskUsd: $5k → 25/50/75/100; $20k scales", () => {
  const tiers: Tier[] = ["low", "medium", "high", "highest"];
  assert.deepEqual(tiers.map((t) => perTradeRiskUsd(5000, t)), [25, 50, 75, 100]);
  assert.deepEqual(tiers.map((t) => perTradeRiskUsd(20_000, t)), [100, 200, 300, 400]);
});

test("daily cap: $5k → $500 (10%), $10k → $1000, $10,001 → 2% $200.02", () => {
  assert.deepEqual(dailyNewRiskCap(TUE, 5000), { pct: 10, usd: 500 });
  assert.deepEqual(dailyNewRiskCap(TUE, 10_000), { pct: 10, usd: 1000 });
  assert.deepEqual(dailyNewRiskCap(TUE, 10_001), { pct: 2, usd: 200.02 });
});

test("hard stop required and on the correct side", () => {
  assert.deepEqual(validateCard(card()), []);
  assert.deepEqual(validateCard(short()), []);
  assert.ok(validateCard(card({ stop: null })).includes("缺硬止损"));
  assert.ok(validateCard(card({ stop: NaN })).includes("缺硬止损"));
  assert.ok(validateCard(card({ stop: 100.5 })).includes("止损在错误一侧"));
  assert.ok(validateCard(short({ stop: 100.5 })).includes("止损在错误一侧"));
  assert.ok(validateCard(card({ t1: 100.5 })).includes("目标在错误一侧"));
  assert.ok(validateCard(short({ t1: 102 })).includes("目标在错误一侧"));
  assert.ok(validateCard(card({ entry: [102, 101] })).includes("入场区间无效"));
});

test("交易/投资 must match exit; strikes rejected; riskUsd within 0.5–2%", () => {
  assert.ok(validateCard(card({ exit: "逻辑失效再走，持有 3 个月" })).includes("交易/投资与出场不匹配"));
  assert.ok(validateCard(card({ horizon: "投资", exit: "硬止损 98" })).includes("交易/投资与出场不匹配"));
  assert.deepEqual(validateCard(card({ horizon: "投资", exit: "逻辑失效：10Y 重回 4.8% 以上；持有 2–3 个月" })), []);
  assert.ok(validateCard(card({ structure: "借记价差", why: "买 100/105C" })).includes("结构里写了行权价"));
  assert.ok(validateCard(card({ exit: "硬止损，行权价 100" })).includes("结构里写了行权价"));
  assert.ok(validateCard(card({ why: "buy the 450 strike" })).includes("结构里写了行权价"));
  assert.ok(validateCard(card({ structure: "裸空" as Card["structure"] })).length > 0);
  assert.deepEqual(validateCard(card({ riskUsd: 50 }), 5000), []);
  assert.ok(validateCard(card({ riskUsd: 101 }), 5000).includes("riskUsd 超出 0.5–2%"));
  assert.ok(validateCard(card({ riskUsd: 20 }), 5000).includes("riskUsd 超出 0.5–2%"));
});

test("pack never exceeds the daily cap", () => {
  const eight = Array.from({ length: 8 }, (_, k) => card({ symbol: `E${k}`, tier: "highest" }));
  const p = buildPack({ date: TUE, equity: 5000, candidates: eight });
  assert.equal(p.kind, "PACK");
  if (p.kind !== "PACK") return;
  assert.equal(p.cards.length, 5); assert.equal(p.totalRiskUsd, 500);
  assert.ok(p.cards.every((c) => c.riskUsd === 100 && validateCard(c, 5000).length === 0));
  assert.equal(p.dropped.length, 3);
  // 450 already opened: $100 cards don't fit, a $25 low card does
  const q = buildPack({ date: TUE, equity: 5000, openedTodayUsd: 450, candidates: [...eight, card({ symbol: "LOW", tier: "low" })] });
  assert.equal(q.kind, "PACK");
  if (q.kind === "PACK") { assert.deepEqual(q.cards.map((c) => c.symbol), ["LOW"]); assert.ok(450 + q.totalRiskUsd <= 500); }
  const full = buildPack({ date: TUE, equity: 5000, openedTodayUsd: 500, candidates: eight });
  assert.equal(full.kind, "NO_TRADE");
});

test("NO_TRADE when no candidates or all invalid", () => {
  const a = buildPack({ date: TUE, equity: 5000, candidates: [] });
  assert.equal(a.kind, "NO_TRADE");
  const b = buildPack({ date: TUE, equity: 5000, candidates: [card({ stop: null }), short({ stop: 99 })] });
  assert.equal(b.kind, "NO_TRADE"); assert.equal(b.dropped.length, 2);
  assert.match(b.dropped[0]!.why, /缺硬止损/);
});

test("Monday light: tier forced low, ≤2 cards, hedges dropped", () => {
  const cs = [card({ symbol: "A", tier: "highest" }), card({ symbol: "B", tier: "high" }), card({ symbol: "C" }),
    short({ symbol: "SQQQ_H", isHedge: true, structure: "借记价差" })];
  const p = buildPack({ date: MON, equity: 5000, candidates: cs, longBookUsd: 4000 });
  assert.equal(p.kind, "PACK"); assert.equal(p.monday, true);
  if (p.kind !== "PACK") return;
  assert.equal(p.cards.length, 2);
  assert.ok(p.cards.every((c) => c.tier === "low" && c.riskUsd === 25 && !c.isHedge));
  assert.ok(p.dropped.some((d) => d.symbol === "SQQQ_H"));
  assert.ok(p.notes.some((n) => n.includes("周一")));
});

test("hedges: dropped without a large long book, kept when long book ≥ 50% equity (non-Monday)", () => {
  const h = short({ symbol: "QQQ_H", isHedge: true, structure: "借记价差" });
  const a = buildPack({ date: TUE, equity: 5000, candidates: [h], longBookUsd: 1000 });
  assert.equal(a.kind, "NO_TRADE"); assert.equal(a.dropped[0]!.symbol, "QQQ_H");
  const b = buildPack({ date: TUE, equity: 5000, candidates: [h], longBookUsd: 2500 });
  assert.equal(b.kind, "PACK");
  if (b.kind === "PACK") assert.equal(b.cards[0]!.symbol, "QQQ_H");
});

test("ordering: 宏观ETF before 战术个股, then tier desc", () => {
  const p = buildPack({ date: TUE, equity: 5000, candidates: [card({ symbol: "NVDA", bucket: "战术个股", tier: "highest" }),
    card({ symbol: "TLT", tier: "low" }), card({ symbol: "SPY", tier: "high" })] });
  assert.equal(p.kind, "PACK");
  if (p.kind === "PACK") assert.deepEqual(p.cards.map((c) => c.symbol), ["SPY", "TLT", "NVDA"]);
});

test("renderPack shows header, cap line, all card fields; NO_TRADE text", () => {
  const p = buildPack({ date: TUE, equity: 5000, openedTodayUsd: 50, candidates: [card()] });
  const md = renderPack(p, 5000);
  assert.ok(md.includes("## 推荐包（推荐只出计划，不自动开仓；模拟盘开仓仍要用户说「好」）"));
  assert.ok(md.includes("当日新增风险上限：$500（10% × 本金 $5,000）· 已用 $50 · 本包合计 $50"));
  for (const f of ["方向", "交易或投资", "出场", "结构类型", "入场区间", "止损（硬止损）", "目标1", "目标2", "到达时间", "信心档位：中", "单笔风险：$50（1%）", "理由（推断）", "做多陷阱", "做空陷阱", "报价来源：Yahoo chart SPY"])
    assert.ok(md.includes(f), f);
  const nt = renderPack(buildPack({ date: TUE, equity: 5000, candidates: [card({ stop: null })] }), 5000);
  assert.ok(nt.includes("**NO_TRADE**（这是有效输出）")); assert.ok(nt.includes("SPY：缺硬止损"));
});
