/** Intraday brief (src/monitor/intraday.ts): helpers on synthetic fixtures + 10:30 / 15:30 rendering, missing-data safety. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChartBar, ChartResult, ChartSeries } from "../src/adapters/yahooChart.ts";
import { buildIntraday, INTRADAY_SYMBOLS, sessionBars, openingRange, vwap, gapFill, tone, cardStatus, closeQuality, roundLevels, type IntradayInput } from "../src/monitor/intraday.ts";
import { buildPack, type Card } from "../src/monitor/cards.ts";
import type { PremarketSummary } from "../src/monitor/types.ts";

const TUE = "2026-12-01", MON = "2026-11-30";
/** ET HH:MM on `date` (EST, UTC−5) → ISO UTC */
const iso = (hm: string, date = TUE) => { const [h, m] = hm.split(":").map(Number); return new Date(`${date}T00:00:00Z`).getTime() + ((h! + 5) * 60 + m!) * 60_000; };
const bar = (hm: string, o: number, h: number, l: number, c: number, v = 1000, date = TUE): ChartBar => ({ t: new Date(iso(hm, date)).toISOString(), o, h, l, c, v });
/** 5-min bars from 09:30 for `count` bars walking linearly from `from` to `to` */
function walk(from: number, to: number, count: number, v = 1000, date = TUE): ChartBar[] {
  return Array.from({ length: count }, (_, k) => {
    const m = 570 + 5 * k, hm = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    const c = from + ((to - from) * (k + 1)) / count, o = from + ((to - from) * k) / count;
    return bar(hm, o, Math.max(o, c) + 0.1, Math.min(o, c) - 0.1, c, v, date);
  });
}
const days = (k: number, close: number, v = 2000): ChartBar[] => Array.from({ length: k }, (_, j) =>
  ({ t: new Date(Date.parse("2026-10-01T12:00:00Z") + j * 86400_000).toISOString().slice(0, 10), o: close, h: close + j * 0.1 + 1, l: close - 1 - j * 0.05, c: close, v }));
function series(symbol: string, price: number, prevClose: number | null, o: { daily?: ChartBar[]; intraday?: ChartBar[]; at?: string } = {}): ChartSeries {
  return { symbol, ok: true, source: `Yahoo chart ${symbol}`, price, at: o.at ?? new Date(iso("10:30")).toISOString(), tz: "America/New_York", prevClose, daily: o.daily ?? [], intraday: o.intraday ?? [] };
}
const miss = (symbol: string): ChartResult => ({ symbol, ok: false, source: `Yahoo chart ${symbol}`, error: "HTTP 404" });

const card = (o: Partial<Card> = {}): Card => ({
  symbol: "SPY", bucket: "宏观ETF", direction: "多", horizon: "交易", exit: "硬止损：跌破止损位认错离场", structure: "股票+止损",
  entry: [100, 101], stop: 98, t1: 104, t2: 107, timeToTarget: "1–3 个交易日", tier: "medium", why: "测试", trapLong: "熊市反弹", trapShort: "空头回补", quoteSource: "Yahoo chart SPY", ...o });

test("sessionBars keeps only 09:30–16:00 ET of the date", () => {
  const r = series("SPY", 1, 1, { intraday: [bar("09:25", 1, 1, 1, 1), bar("09:30", 1, 1, 1, 1), bar("15:55", 1, 1, 1, 1), bar("16:00", 1, 1, 1, 1), bar("10:00", 1, 1, 1, 1, 1, MON)] });
  assert.equal(sessionBars(r, TUE).length, 2);
  assert.deepEqual(sessionBars(miss("SPY"), TUE), []);
});

test("openingRange needs the full 30 minutes; vwap uses typical price, null without volume", () => {
  const b = walk(100, 103, 8);
  assert.deepEqual(openingRange(b), { high: Math.max(...b.slice(0, 6).map((x) => x.h)), low: 99.9 });
  assert.equal(openingRange(b.slice(0, 4)), null);
  const two = [bar("09:30", 10, 12, 8, 10, 100), bar("09:35", 10, 13, 10, 13, 300)];
  assert.equal(vwap(two), (10 * 100 + 12 * 300) / 400);
  assert.equal(vwap([bar("09:30", 1, 2, 0, 1, 0)]), null);
});

test("gapFill: gap up filled / gap down not filled", () => {
  const up = gapFill(series("SPY", 101, 100), [bar("09:30", 102, 102.5, 101, 101.5), bar("09:35", 101.5, 101.6, 99.9, 101)]);
  assert.equal(up?.dir, "上"); assert.equal(up?.filled, true); assert.ok(Math.abs(up!.gapPct - 2) < 1e-9);
  const dn = gapFill(series("SPY", 97, 100), [bar("09:30", 98, 99, 97, 97.5)]);
  assert.equal(dn?.dir, "下"); assert.equal(dn?.filled, false);
  assert.equal(gapFill(series("SPY", 1, null), [bar("09:30", 1, 1, 1, 1)]), null);
});

test("tone: offense − defense thresholds; null with < 2 per side", () => {
  const q = (o: number, d: number): Record<string, ChartResult> => ({ SMH: series("SMH", 100 + o, 100), XLK: series("XLK", 100 + o, 100), XLU: series("XLU", 100 + d, 100), XLP: series("XLP", 100 + d, 100) });
  assert.equal(tone(q(1, 0))?.label, "偏进攻");
  assert.equal(tone(q(-1, 0.5))?.label, "偏防守");
  assert.equal(tone(q(0.2, 0))?.label, "混乱并列");
  assert.equal(tone({ SMH: series("SMH", 101, 100), XLU: series("XLU", 100, 100), XLP: series("XLP", 100, 100) }), null);
});

test("cardStatus: triggered / target1 / invalidated / waiting", () => {
  const b = [bar("09:30", 102, 102, 100.5, 101), bar("09:35", 101, 104.5, 101, 104)];
  assert.deepEqual(cardStatus(card(), b, 104), { state: "已触发", t1Hit: true });
  assert.deepEqual(cardStatus(card(), [bar("09:30", 103, 103.5, 102, 103)], 103), { state: "等待中", t1Hit: false });
  assert.equal(cardStatus(card(), [bar("09:30", 100, 100.5, 97.5, 99)], 99).state, "已失效");
  const s = card({ direction: "空", stop: 103, t1: 97, t2: 94 });
  assert.equal(cardStatus(s, [bar("09:30", 101, 103.2, 100, 100)], 100).state, "已失效");
  assert.equal(cardStatus(card(), [], null).state, "数据缺失");
});

test("closeQuality: range position, volume vs 20d average, dominance", () => {
  const r = series("SPY", 109, 100, { at: new Date(iso("15:30")).toISOString(), daily: [...days(20, 100, 2000), { t: TUE, o: 1, h: 1, l: 1, c: 1, v: 1500 }] });
  const cq = closeQuality(r, [bar("09:30", 100, 110, 100, 105, 500), bar("09:35", 105, 106, 104, 109, 500)], r.daily)!;
  assert.equal(cq.rangePos, 0.9); assert.equal(cq.dominance, "多头主导");
  assert.equal(cq.avgVol20, 2000, "today's daily bar excluded from the 20d average"); assert.equal(cq.volRatio, 0.75, "today = max(Σ5m 1000, Yahoo daily-bar running total 1500)");
  assert.equal(closeQuality(series("SPY", 100.5, 100), [bar("09:30", 100, 110, 100, 105)], [])?.dominance, "空头主导");
  assert.equal(closeQuality(miss("SPY"), [], []), null);
});

test("roundLevels: two nearest multiples below and above", () => {
  assert.deepEqual(roundLevels(27_180, 250), { below: [27_000, 26_750], above: [27_250, 27_500] });
  assert.deepEqual(roundLevels(683.4, 5), { below: [680, 675], above: [685, 690] });
  assert.deepEqual(roundLevels(6_812, 50), { below: [6_800, 6_750], above: [6_850, 6_900] });
});

/** full q: every INTRADAY symbol present with session bars and 25 daily bars */
function fullQ(at: string): Record<string, ChartResult> {
  const q: Record<string, ChartResult> = {};
  INTRADAY_SYMBOLS.forEach((s, k) => {
    const pc = 100 + k, up = k % 3 === 0 ? 1.01 : 0.995, bars = walk(pc * 1.002, pc * up, 70, s.startsWith("^") ? 0 : 1000);
    q[s] = series(s, pc * up, pc, { at, intraday: bars, daily: days(25, pc) });
  });
  return q;
}
const premarket = (date: string, cards: Card[]): PremarketSummary => ({ date, generatedAt: `${date}T13:00:00.000Z`, chain: "链 ③ 狂欢窗口", quadrant: "收益率↓ 美元↓", breadth: "全市场", lean: "偏多",
  pack: buildPack({ date, equity: 5000, candidates: cards }) });
const input = (o: Partial<IntradayInput> = {}): IntradayInput => ({ now: new Date(iso("10:31")), q: fullQ(new Date(iso("10:30")).toISOString()), events: [], slot: "1030", date: TUE,
  premarket: premarket(TUE, [card({ entry: [100, 101], stop: 95, t1: 103, t2: 106 })]), ...o });
const clean = (s: string) => { assert.ok(!/NaN|undefined|null|Infinity/.test(s), s); };
const CLOSE_HEADS = ["## 8.", "## 9.", "## 10.", "## 11."];

test("10:30 brief: header, sections 1–7, no 8–11, card status with source", () => {
  const out = buildIntraday(input());
  clean(out); assert.ok(!out.includes("-0.00"));
  assert.match(out, /^# 盘中简报 10:30（2026-12-01 10:31 ET 生成）\n\n数据：Yahoo chart API（v8，带 UA）；所有判断标注（推断）；不自动下单。/);
  for (const h of ["## 1.", "## 2.", "## 3.", "## 4.", "## 5.", "## 6.", "## 7."]) assert.ok(out.includes(h), h);
  for (const h of CLOSE_HEADS) assert.ok(!out.includes(h), h);
  assert.match(out, /清单 #48/); assert.match(out, /清单 #50/);
  assert.match(out, /SPY 多 交易 · 入场 100\.00–101\.00.*：已触发（推断） · 现价 .*来源 Yahoo chart SPY · 2026-12-01 10:30 ET/);
});

test("15:30 brief on Monday: sections 8–11, events, overnight not allowed", () => {
  const at = new Date(iso("15:30", MON)).toISOString(), q = fullQ(at);
  for (const r of Object.values(q)) if (r.ok) r.intraday = r.intraday.map((b) => ({ ...b, t: new Date(Date.parse(b.t) - 86400_000).toISOString() }));
  const events = [{ date: TUE, timeEt: "10:00", title: "ISM 制造业", source: "test" }, { date: "2026-12-05", timeEt: "08:30", title: "非农", source: "test" }];
  const out = buildIntraday(input({ slot: "1530", date: MON, now: new Date(iso("15:31", MON)), q, events, premarket: premarket(MON, [card({ entry: [100, 101], stop: 95, t1: 103, t2: 106 })]) }));
  clean(out);
  for (const h of CLOSE_HEADS) assert.ok(out.includes(h), h);
  assert.match(out, /数据截至 15:30 ET，非全日/); assert.match(out, /关键位以收盘为准，盘中扫过先不下结论/);
  assert.match(out, /2026-12-01 10:00 ET：ISM 制造业/); assert.ok(!out.includes("非农"));
  assert.match(out, /SPY 多 交易（已触发）：不可以（推断） — 周一以看盘为主.*清单 #11\/#12/);
});

test("null premarket + several ChartMiss → 数据缺失, no NaN/undefined", () => {
  const q = fullQ(new Date(iso("15:30")).toISOString());
  for (const s of ["SPY", "^VIX", "TLT", "005930.KS", "000660.KS", "XLU", "XLP", "NQ=F"]) q[s] = miss(s);
  for (const slot of ["1030", "1530"] as const) {
    const out = buildIntraday(input({ slot, q, premarket: null }));
    clean(out);
    assert.match(out, /SPY 标普500：数据缺失 · 来源 Yahoo chart SPY · 拉取失败：HTTP 404/);
    assert.match(out, /今天没有盘前 summary（data\/reports\/2026-12-01\/premarket\.json），无法对照/);
    assert.match(out, /进攻\/防守：数据缺失，无法判断/);
    assert.match(out, /TLT[\s\S]*判断：数据缺失，无法判断/);
    assert.match(out, /传导：数据缺失，无法判断/);
  }
  const np = buildIntraday(input({ premarket: { ...premarket(TUE, []) } }));
  assert.match(np, /盘前为 NO_TRADE，无卡片/);
});
