/** Premarket brief (src/monitor/premarket.ts): quadrant/chain, breadth, ATR card math, pack order, missing data. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChartBar, ChartResult, ChartSeries } from "../src/adapters/yahooChart.ts";
import { buildPremarket, breadth, premarketCandidates, quadrant, PREMARKET_SYMBOLS, type PremarketInput } from "../src/monitor/premarket.ts";

const NOW = new Date("2026-12-01T13:25:00Z"); // Tue 08:25 ET
const TUE = "2026-12-01";
/** 20 daily bars at close `c` with h=c+1, l=c−1 → TR = 2 → ATR(14) = 2 */
const bars = (c: number, n = 20): ChartBar[] => Array.from({ length: n }, (_, k) => ({ t: `2026-11-${String(k + 1).padStart(2, "0")}`, o: c, h: c + 1, l: c - 1, c, v: 1000 }));
const S = (symbol: string, price: number, prevClose: number | null, daily = bars(price)): ChartSeries =>
  ({ symbol, ok: true, source: `Yahoo chart ${symbol}`, price, at: "2026-12-01T13:20:00Z", tz: "America/New_York", prevClose, daily, intraday: [] });
const M = (symbol: string): ChartResult => ({ symbol, ok: false, source: `Yahoo chart ${symbol}`, error: "HTTP 404" });
/** pct move → series with prevClose 100 */
const P = (symbol: string, movePct: number) => S(symbol, 100 + movePct, 100);

/** base: yields ↓ (−0.05), dollar ↓ (−0.3%), HYG up, all futures +0.4% → ③ 狂欢窗口 + 全市场, VIX 16 */
function baseQ(): Record<string, ChartResult> {
  const q: Record<string, ChartResult> = {};
  for (const s of PREMARKET_SYMBOLS) q[s] = P(s, 0.1);
  Object.assign(q, {
    "^TNX": S("^TNX", 4.15, 4.2), "2YY=F": S("2YY=F", 3.9, 3.92), "DX-Y.NYB": P("DX-Y.NYB", -0.3), HYG: P("HYG", 0.2),
    "ES=F": P("ES=F", 0.4), "NQ=F": P("NQ=F", 0.5), "YM=F": P("YM=F", 0.3), "RTY=F": P("RTY=F", 0.2),
    "^VIX": S("^VIX", 16, 17), "BTC-USD": P("BTC-USD", 1), "GC=F": P("GC=F", 0.2), "CL=F": P("CL=F", 0.1),
    QQQ: S("QQQ", 100, 99), SPY: S("SPY", 200, 199, bars(200)), UUP: S("UUP", 28, 28.1, bars(28)), NVDA: S("NVDA", 50, 49),
  });
  return q;
}
const input = (o: Partial<PremarketInput> = {}): PremarketInput => ({
  now: NOW, q: baseQ(), events: [{ date: TUE, timeEt: "10:00", title: "ISM 制造业", source: "calendar/releases-2026.json" }],
  date: TUE, equity: 5000, openedTodayUsd: 0, longBookUsd: 0, watchlist: ["SPY", "QQQ", "UUP", "GLD", "TLT", "USO", "IWM", "HYG"],
  tactical: [{ symbol: "NVDA", why: "大佬点名", source: "大佬教学清单", rs5d: 3, atrPct: 2 }], ...o });

test("quadrant/chain: ①, ②, ③, HYG weak, sovereign, 2Y vs 10Y, missing", () => {
  const q = baseQ();
  assert.match(quadrant(q).chain!, /^③ 狂欢窗口/);
  assert.equal(quadrant(q).label, "收益率↓ 美元↓");
  assert.match(quadrant({ ...q, HYG: P("HYG", -0.3) }).chain!, /可能衰退上半场，先防守/);
  const up = { ...q, "^TNX": S("^TNX", 4.25, 4.2), "DX-Y.NYB": P("DX-Y.NYB", 0.2) };
  assert.match(quadrant({ ...up, "CL=F": P("CL=F", 0.6) }).chain!, /^① 通胀冲击/);
  assert.match(quadrant({ ...up, "2YY=F": S("2YY=F", 4.0, 3.92) }).chain!, /2Y 涨幅大于 10Y/);
  assert.match(quadrant({ ...up, "2YY=F": S("2YY=F", 3.93, 3.92) }).chain!, /期限溢价/);
  assert.match(quadrant({ ...q, "DX-Y.NYB": P("DX-Y.NYB", 0.2) }).chain!, /^② 衰退上半场/);
  const yUpDDown = { ...q, "^TNX": S("^TNX", 4.25, 4.2) };
  assert.match(quadrant({ ...yUpDDown, "GC=F": P("GC=F", 2) }).chain!, /^主权信用危机信号/);
  assert.match(quadrant(yUpDDown).chain!, /先观察/);
  assert.deepEqual(quadrant({ ...q, "^TNX": M("^TNX") }), { yields: null, dollar: "↓", label: null, chain: null });
  assert.equal(quadrant({ ...q, HYG: M("HYG") }).chain, null);
});

test("breadth: 只有科技 / 全市场 / 混合", () => {
  const q = baseQ();
  assert.equal(breadth(q), "全市场");
  assert.equal(breadth({ ...q, "NQ=F": P("NQ=F", 0.8), "RTY=F": P("RTY=F", -0.1) }), "只有科技");
  assert.equal(breadth({ ...q, SMH: P("SMH", 1), RSP: P("RSP", -0.2), IWM: P("IWM", -0.3), DIA: P("DIA", -0.1) }), "只有科技");
  assert.equal(breadth({ ...q, "YM=F": P("YM=F", -0.1) }), "混合");
});

test("candidates: ATR math exact, macro from watchlist with chain directions, tactical last", () => {
  const i = input(), quad = quadrant(i.q), c = premarketCandidates(i, quad, breadth(i.q));
  assert.deepEqual(c.map((x) => `${x.direction}${x.symbol}`), ["多QQQ", "多SPY", "多IWM", "空UUP", "多NVDA"]);
  const qqq = c[0]!;
  assert.deepEqual([qqq.entry, qqq.stop, qqq.t1, qqq.t2], [[99.5, 100], 97.5, 103, 106]);
  const uup = c.find((x) => x.symbol === "UUP")!;
  assert.deepEqual([uup.entry, uup.stop, uup.t1, uup.t2], [[28, 28.5], 30.5, 25, 22]);
  assert.equal(qqq.tier, "medium");
  assert.match(qqq.exit, /清单 #15/);
  assert.equal(c.find((x) => x.symbol === "NVDA")!.bucket, "战术个股");
  // shorts on index ETFs while holding a long book are hedges
  const d = premarketCandidates(input({ longBookUsd: 100 }), { yields: "↓", dollar: "↑", label: "收益率↓ 美元↑", chain: "② 衰退上半场（…）" }, "全市场");
  assert.equal(d.find((x) => x.symbol === "SPY")!.isHedge, true);
  assert.equal(d.find((x) => x.symbol === "UUP")!.direction, "多");
});

test("missing VIX → tier low; rendered pack lists macro ETFs before tactical", () => {
  const i = input();
  const low = premarketCandidates({ ...i, q: { ...i.q, "^VIX": M("^VIX") } }, quadrant(i.q), "全市场");
  assert.ok(low.length && low.every((x) => x.tier === "low"));
  const { md, summary } = buildPremarket(i);
  assert.ok(md.startsWith("# 盘前简报 2026-12-01（2026-12-01 08:25 ET 生成）"));
  assert.ok(md.includes("数据：Yahoo chart API（v8，带 UA）；所有判断标注（推断）；不自动下单。"));
  assert.equal(summary.pack.kind, "PACK");
  assert.equal(summary.lean, "偏多");
  assert.ok(md.indexOf("QQQ（宏观ETF）") < md.indexOf("NVDA（战术个股）"));
  assert.ok(md.indexOf("## 1. 六项") < md.indexOf("## 3. 象限") && md.indexOf("## 7. 日历门") < md.indexOf("## 推荐包"));
  assert.match(md, /ISM 制造业/);
  assert.doesNotMatch(md, /NaN|undefined/);
});

test("several ChartMiss → 数据缺失, no NaN/undefined; all missing → NO_TRADE", () => {
  const q = baseQ();
  for (const s of ["^VIX", "HYG", "KRW=X", "^KS11", "TLT", "2YY=F"]) q[s] = M(s);
  const part = buildPremarket(input({ q }));
  assert.match(part.md, /数据缺失/);
  assert.match(part.md, /VIX 对照 20：数据缺失，无法判断/);
  assert.doesNotMatch(part.md, /NaN|undefined/);
  const all: Record<string, ChartResult> = {};
  for (const s of [...PREMARKET_SYMBOLS, "UUP", "GLD", "USO", "NVDA"]) all[s] = M(s);
  const { md, summary } = buildPremarket(input({ q: all, date: "2026-11-30", now: new Date("2026-11-30T13:25:00Z") }));
  assert.equal(summary.pack.kind, "NO_TRADE");
  assert.equal(summary.quadrant, null);
  assert.equal(summary.lean, null);
  assert.match(md, /NO_TRADE/);
  assert.match(md, /象限：数据缺失，无法判断/);
  assert.match(md, /周一以看盘为主/);
  assert.doesNotMatch(md, /NaN|undefined/);
});

test("rs5dVsQqq: named tactical tickers get 5-session RS vs QQQ from fetched daily closes; short series → null", async () => {
  const { rs5dVsQqq } = await import("../src/monitor/premarketCards.ts");
  const ser = (symbol: string, closes: number[]) => ({ symbol, ok: true as const, source: `Yahoo chart ${symbol}`, price: closes.at(-1)!, at: "2026-11-30T21:00:00Z", tz: "America/New_York", prevClose: null,
    daily: closes.map((c, k) => ({ t: `2026-11-${String(20 + k).padStart(2, "0")}`, o: c, h: c, l: c, c, v: 1 })), intraday: [] });
  const q = { NVDA: ser("NVDA", [100, 101, 102, 103, 104, 110]), QQQ: ser("QQQ", [100, 100, 100, 100, 100, 102]), SHORT: ser("SHORT", [1, 2]) };
  assert.ok(Math.abs(rs5dVsQqq({ q }, "NVDA")! - 8) < 1e-9);
  assert.equal(rs5dVsQqq({ q }, "SHORT"), null);
  assert.equal(rs5dVsQqq({ q }, "MISSING"), null);
});
