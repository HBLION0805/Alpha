/** Overnight brief (src/monitor/overnight.ts): futures at cash close, Korea read, BTC four states, lean, missing data. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChartBar, ChartResult, ChartSeries } from "../src/adapters/yahooChart.ts";
import { OVERNIGHT_SYMBOLS, buildOvernight, futAtCashClose, koreaRead, btcState, type OvernightInput } from "../src/monitor/overnight.ts";
import { lastCashCloseDate } from "../src/monitor/overnightLogic.ts";

const NOW = new Date("2026-12-01T01:00:00Z"); // Mon 2026-11-30 20:00 ET
const bar = (t: string, o: number, h: number, l: number, c: number): ChartBar => ({ t, o, h, l, c, v: 1000 });
function series(symbol: string, price: number, prevClose: number | null, x: Partial<ChartSeries> = {}): ChartSeries {
  return { symbol, ok: true, source: `Yahoo chart ${symbol}`, price, at: "2026-11-30T21:00:00Z", tz: "America/New_York", prevClose, daily: [], intraday: [], ...x };
}
const miss = (symbol: string): ChartResult => ({ symbol, ok: false, source: `Yahoo chart ${symbol}`, error: "HTTP 404" });
/** 15m bars on 2026-11-30 ET 15:30, 15:45, 16:00 (UTC 20:30…21:00) */
const fut = (sym: string, c1530: number, c1545: number, c1600: number, price: number) => series(sym, price, c1545, { at: "2026-12-01T00:45:00Z", intraday: [
  bar("2026-11-30T20:30:00Z", c1530, c1530, c1530, c1530), bar("2026-11-30T20:45:00Z", c1545, c1545, c1545, c1545), bar("2026-11-30T21:00:00Z", c1600, c1600, c1600, c1600)] });
const kr = (sym: string, price: number, prev: number, h: number, l: number) =>
  series(sym, price, prev, { tz: "Asia/Seoul", at: "2026-12-01T01:00:00Z", daily: [bar("2026-11-30", prev, prev, prev, prev), bar("2026-12-01", prev, h, l, price)] });
/** 20 prior UTC bars ranging 90k–100k, then today */
const btc = (price: number, th: number, tl: number) => {
  const daily = Array.from({ length: 20 }, (_, k) => bar(`2026-11-${String(k + 10).padStart(2, "0")}`, 95_000, 100_000, 90_000, 95_000));
  daily.push(bar("2026-11-30", 95_000, th, tl, price));
  return series("BTC-USD", price, 95_000, { tz: "UTC", daily });
};

function fullQ(): Record<string, ChartResult> {
  const q: Record<string, ChartResult> = {
    "ES=F": fut("ES=F", 6800, 6810, 6805, 6850), "NQ=F": fut("NQ=F", 25000, 25100, 25050, 25300),
    "YM=F": fut("YM=F", 47000, 47100, 47050, 47300), "RTY=F": fut("RTY=F", 2400, 2410, 2405, 2425),
    "005930.KS": kr("005930.KS", 103_000, 100_000, 103_500, 100_500), "000660.KS": kr("000660.KS", 520_000, 500_000, 522_000, 505_000),
    "JPY=X": series("JPY=X", 159.4, 159.0), "BTC-USD": btc(101_000, 101_500, 96_000), "^TNX": series("^TNX", 4.1, 4.15),
    "2YY=F": series("2YY=F", 3.6, 3.62), "SMH": series("SMH", 300, 295),
  };
  for (const s of OVERNIGHT_SYMBOLS) q[s] ??= series(s, 100, 99);
  return q;
}
const input = (q: Record<string, ChartResult>, o: Partial<OvernightInput> = {}): OvernightInput =>
  ({ now: NOW, q, events: [{ date: "2026-12-01", timeEt: "10:00", title: "ISM 制造业 PMI", source: "releases-2026.json" }], positions: [], posQuotes: {}, ...o });
const clean = (md: string) => { assert.ok(!/NaN|undefined|Infinity/.test(md), md); };

test("futAtCashClose: last bar starting before 16:00 ET; early close 13:00; none → null", () => {
  assert.deepEqual(futAtCashClose(fullQ()["NQ=F"], "2026-11-30"), { price: 25100, at: "2026-11-30T20:45:00Z" });
  assert.equal(futAtCashClose(fullQ()["NQ=F"], "2026-11-27"), null);
  assert.equal(futAtCashClose(miss("NQ=F"), "2026-11-30"), null);
  const ec = series("ES=F", 1, 1, { intraday: [bar("2026-11-27T17:45:00Z", 1, 1, 1, 11), bar("2026-11-27T18:00:00Z", 1, 1, 1, 12)] });
  assert.equal(futAtCashClose(ec, "2026-11-27")?.price, 11); // 12:45 ET bar; 13:00 bar is after the early close
  assert.equal(lastCashCloseDate(NOW), "2026-11-30");
  assert.equal(lastCashCloseDate(new Date("2026-11-29T01:00:00Z")), "2026-11-27"); // Sat evening → Fri
  assert.equal(lastCashCloseDate(new Date("2026-11-30T20:00:00Z")), "2026-11-27"); // Mon 15:00 ET → Fri
});

test("koreaRead: 资金在追 / 一起走弱 / 冲高回落 / 分化", () => {
  const q = fullQ();
  assert.equal(koreaRead(q["005930.KS"], q["000660.KS"])?.verdict, "资金在追");
  assert.equal(koreaRead(q["005930.KS"], q["000660.KS"])?.leader, "SK 海力士");
  assert.equal(koreaRead(kr("a", 99_000, 100_000, 100_500, 98_000), kr("b", 490_000, 500_000, 501_000, 489_000))?.verdict, "一起走弱");
  assert.equal(koreaRead(kr("a", 100_800, 100_000, 103_000, 99_800), kr("b", 501_000, 500_000, 502_000, 499_000))?.verdict, "冲高回落");
  assert.equal(koreaRead(kr("a", 100_500, 100_000, 100_600, 99_900), kr("b", 499_000, 500_000, 501_000, 498_000))?.verdict, "分化/平淡");
  assert.equal(koreaRead(miss("005930.KS"), q["000660.KS"]), null);
});

test("btcState: four states + middle; S/R from the 20 prior bars", () => {
  assert.deepEqual(btcState(btc(101_000, 101_500, 96_000)), { state: "主动突破", support: 90_000, resistance: 100_000 });
  assert.equal(btcState(btc(92_000, 93_000, 90_500))?.state, "回踩有人接");
  assert.equal(btcState(btc(97_000, 99_500, 96_500))?.state, "到阻力上不去");
  assert.equal(btcState(btc(90_500, 91_000, 90_400))?.state, "到支撑没人买");
  assert.equal(btcState(btc(95_000, 95_500, 94_500))?.state, "区间中部");
  assert.equal(btcState(series("BTC-USD", 1, 1)), null);
});

test("buildOvernight: full data → header, sections, bullish lean, events, yen warning", () => {
  const md = buildOvernight(input(fullQ()));
  clean(md);
  assert.match(md, /^# 隔夜简报（2026-11-30 20:00 ET 生成）\n\n数据：Yahoo chart API（v8，带 UA）；所有判断标注（推断）；不自动下单。/);
  const order = ["## 1. 美股期货", "## 2. 韩国", "## 3. 日本", "## 4. BTC", "## 5. 商品", "## 6. 明日事件", "## 7. 次日倾向", "## 8. 模拟盘持仓"];
  const idx = order.map((h) => md.indexOf(h));
  assert.ok(idx.every((x, k) => x >= 0 && (k === 0 || x > idx[k - 1]!)), String(idx));
  assert.match(md, /较现货收盘时期货价 25,100\.00/);
  assert.match(md, /资金在追.*（推断）/);
  assert.match(md, /接近 160 警戒线/);
  assert.match(md, /四态：主动突破（推断）/);
  assert.match(md, /2Y 美债收益率（CME 2YY 期货）/);
  assert.match(md, /2s10s：\+50\.0bp/);
  assert.match(md, /10:00 ET：ISM 制造业 PMI · 来源 releases-2026\.json/);
  assert.match(md, /综合：偏多（推断）/);
  assert.match(md, /NQ 守在现货收盘时价位 25,100\.00 上方/);
  assert.match(md, /BTC 守住支撑 S 90,000/);
  assert.match(md, /模拟盘当前没有持仓/);
});

test("buildOvernight: ChartMiss for several symbols → 数据缺失, no NaN/undefined; 160 alert; split #22; positions", () => {
  const q = fullQ();
  for (const s of ["NQ=F", "ES=F", "005930.KS", "BTC-USD", "^TNX", "^KS11", "GC=F"]) q[s] = miss(s);
  q["YM=F"] = series("YM=F", 47_300, 47_000); // no intraday bars
  q["RTY=F"] = fut("RTY=F", 2400, 2410, 2405, 2425);
  q["JPY=X"] = series("JPY=X", 160.5, 163);   // ≥160 and −1.5%
  const md = buildOvernight(input(q, { events: [],
    positions: [{ id: "p1", symbol: "QQQ", direction: "多", horizon: "交易", stop: "QQQ 收盘跌破 600", underlyingAtEntry: 610 },
      { id: "p2", symbol: "IWM", direction: "空", strategy: "借记 Put 价差" }],
    posQuotes: { QQQ: series("QQQ", 620, 615), IWM: miss("IWM") } }));
  clean(md);
  assert.match(md, /纳指期货 NQ：数据缺失 · 来源 Yahoo chart NQ=F · 拉取失败：HTTP 404/);
  assert.match(md, /较现货收盘时期货价：数据缺失（日内 15 分钟线缺失）/);
  assert.match(md, /韩国芯片读法：数据缺失，无法判断（推断）/);
  assert.match(md, /四态：数据缺失，无法判断（推断）/);
  assert.match(md, /🚨 USDJPY ≥ 160 警戒/);
  assert.match(md, /套息交易平仓风险.*清单 #19/);
  assert.match(md, /2s10s：数据缺失/);
  assert.match(md, /事件文件中没有明日事件/);
  assert.match(md, /10Y 方向：数据缺失，无法判断/);
  assert.match(md, /NQ 现货收盘时价位：数据缺失/);
  assert.match(md, /较入场标的价 610\.00：\+1\.64% → 走强（推断），对持仓有利/);
  assert.match(md, /触及硬止损按止损离场，不改成投资（清单 #15）/);
  assert.match(md, /优先落袋（清单 #24\/#10）/);
  assert.match(md, /IWM：数据缺失/);
  assert.match(md, /日志未写硬止损/);
});

test("buildOvernight: two bullish + two bearish drivers → 清单 #22", () => {
  const q = fullQ();
  q["005930.KS"] = kr("005930.KS", 99_000, 100_000, 100_500, 98_000);
  q["000660.KS"] = kr("000660.KS", 490_000, 500_000, 501_000, 489_000); // 一起走弱
  q["^TNX"] = series("^TNX", 4.2, 4.1);                                   // +10bp → bearish
  const md = buildOvernight(input(q));
  clean(md);
  assert.match(md, /按清单 #22 当作接近减风险的位置，不当成趋势反转/);
  assert.match(md, /综合：中性（推断）/);
});
