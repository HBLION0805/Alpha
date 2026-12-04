/** Yahoo v8 chart adapter (src/adapters/yahooChart.ts) + brief formatting (src/monitor/fmt.ts). No network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseChart, fetchChart, fetchMany, YAHOO_UA, type ChartBar, type ChartResult } from "../src/adapters/yahooChart.ts";
import { qline, src, atr, px, chg, etStamp, hi, lo, sma, inf, MISSING, INF } from "../src/monitor/fmt.ts";

const sec = (iso: string) => Date.parse(iso) / 1000;
// daily bars stamped 09:30 ET; 11-26 (Thanksgiving) has a null close; 11-30 is "today"
const fixture = {
  chart: {
    result: [{
      meta: { symbol: "^TNX", regularMarketPrice: 4.923, regularMarketTime: sec("2026-11-30T21:00:00Z"), exchangeTimezoneName: "America/New_York",
        chartPreviousClose: 4.5, dataGranularity: "1d" },
      timestamp: ["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30"].map((d) => sec(`${d}T14:30:00Z`)),
      indicators: { quote: [{ open: [4.9, null, 4.91, 4.92], high: [4.95, null, 4.93, 4.94], low: [4.88, null, 4.9, 4.91],
        close: [4.91, null, 4.918, 4.923], volume: [0, null, 0, 0] }] },
    }],
    error: null,
  },
};
const errJson = { chart: { result: null, error: { code: "Not Found", description: "No data found, symbol may be delisted" } } };
const NOW = new Date("2026-11-30T21:30:00Z");

test("parseChart: daily bars in exchange tz, null close skipped, prevClose = yesterday close (not chartPreviousClose)", () => {
  const r = parseChart("^TNX", fixture);
  assert.ok(r.ok);
  assert.equal(r.source, "Yahoo chart ^TNX");
  assert.equal(r.price, 4.923);
  assert.equal(r.at, "2026-11-30T21:00:00.000Z");
  assert.deepEqual(r.daily.map((b) => b.t), ["2026-11-25", "2026-11-27", "2026-11-30"]);
  assert.equal(r.prevClose, 4.918);
  assert.deepEqual(r.intraday, []);
});

test("parseChart: no earlier daily bar → prevClose null", () => {
  const one = structuredClone(fixture);
  const res = one.chart.result[0]!;
  res.timestamp = [sec("2026-11-30T14:30:00Z")];
  res.indicators.quote[0] = { open: [4.92], high: [4.94], low: [4.91], close: [4.923], volume: [0] };
  const r = parseChart("^TNX", one);
  assert.ok(r.ok);
  assert.equal(r.prevClose, null);
});

test("parseChart: chart.error / empty / garbage → ChartMiss", () => {
  const e = parseChart("ZZZZ", errJson);
  assert.equal(e.ok, false);
  assert.ok(!e.ok && e.error.includes("Not Found"));
  assert.equal(parseChart("X", { chart: { result: [], error: null } }).ok, false);
  assert.equal(parseChart("X", "nope").ok, false);
});

test("fetchChart: sends UA header; rejected fetch → ok:false without throwing; HTTP error → miss", async () => {
  const seen: { url: string; ua: string | null }[] = [];
  const okFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), ua: new Headers(init?.headers).get("User-Agent") });
    return new Response(JSON.stringify(fixture), { status: 200 });
  }) as typeof fetch;
  const r = await fetchChart("^TNX", { fetchImpl: okFetch });
  assert.ok(r.ok);
  assert.equal(seen[0]?.ua, YAHOO_UA);
  assert.equal(seen[0]?.url, "https://query1.finance.yahoo.com/v8/finance/chart/%5ETNX?range=3mo&interval=1d");

  const boom = (async () => { throw new Error("network down"); }) as typeof fetch;
  const m = await fetchChart("^TNX", { fetchImpl: boom });
  assert.equal(m.ok, false);
  assert.ok(!m.ok && m.error.includes("network down"));

  const h500 = (async () => new Response("oops", { status: 500 })) as typeof fetch;
  const h = await fetchChart("^TNX", { fetchImpl: h500 });
  assert.ok(!h.ok && h.error === "HTTP 500");

  const many = await fetchMany(["^TNX", "SPY", "QQQ"], { fetchImpl: boom }, 2);
  assert.deepEqual(Object.keys(many).sort(), ["QQQ", "SPY", "^TNX"]);
  assert.ok(Object.values(many).every((x) => !x.ok));
});

test("fmt: qline ok / missing, px, chg, etStamp, inf", () => {
  const r = parseChart("^TNX", fixture);
  assert.equal(qline("10Y 美债收益率", r, { digits: 3, unit: "%", now: NOW }),
    "- 10Y 美债收益率：4.923%（较前收 +0.005 / +0.10%）· 来源 Yahoo chart ^TNX · 2026-11-30 16:00 ET");
  const miss: ChartResult = { symbol: "^TNX", ok: false, source: "Yahoo chart ^TNX", error: "HTTP 404" };
  const line = qline("10Y 美债收益率", miss);
  assert.ok(line.includes(MISSING) && line.includes("Yahoo chart ^TNX") && line.includes("HTTP 404"));
  assert.equal(line, "- 10Y 美债收益率：数据缺失 · 来源 Yahoo chart ^TNX · 拉取失败：HTTP 404");
  assert.equal(px(miss), MISSING);
  assert.equal(px(undefined), MISSING);
  assert.equal(chg(miss), null);
  assert.equal(etStamp("2026-07-01T13:05:00Z"), "2026-07-01 09:05 ET");
  assert.equal(inf("偏进攻"), "偏进攻" + INF);
  const big: ChartResult = { ...(r as Extract<ChartResult, { ok: true }>), price: 6123.4, prevClose: 6129.5 };
  assert.equal(px(big), "6,123.40");
  assert.ok(qline("SPX", big, { now: NOW }).includes("（较前收 -6.10 / -0.10%）"));
});

test("fmt: src() flags staleness past 36h", () => {
  const r = parseChart("^TNX", fixture);
  assert.equal(src(r, NOW), "来源 Yahoo chart ^TNX · 2026-11-30 16:00 ET");
  assert.equal(src(r, new Date("2026-12-02T10:00:00Z")), "来源 Yahoo chart ^TNX · 2026-11-30 16:00 ET ⚠️ 已滞后 37h");
  assert.equal(src(r, new Date("2026-12-02T08:00:00Z")), "来源 Yahoo chart ^TNX · 2026-11-30 16:00 ET");
});

test("fmt: atr / sma / hi / lo on a tiny series", () => {
  const b = (t: string, h: number, l: number, c: number): ChartBar => ({ t, o: c, h, l, c, v: 0 });
  const s = [b("d1", 10, 8, 9), b("d2", 11, 9, 10), b("d3", 12, 9, 11), b("d4", 15, 10, 14)];
  // TRs: 2, 3, 5 → seed(2) = 2.5, then (2.5*1 + 5)/2 = 3.75
  assert.equal(atr(s, 2), 3.75);
  assert.equal(atr(s, 14), null);
  assert.equal(sma([1, 2, 3, 4], 2), 3.5);
  assert.equal(sma([1], 2), null);
  assert.equal(hi(s, 2), 15);
  assert.equal(hi(s, 2, "d4"), 12);
  assert.equal(lo(s, 3, "d4"), 8);
});

test("parseChart: futures live bar after 18:00 ET shares the NY date → prevClose = that day's settlement (ES=F shape)", () => {
  const live = sec("2026-12-01T02:36:16Z");
  const es = { chart: { error: null, result: [{
    meta: { symbol: "ES=F", regularMarketPrice: 7371.25, regularMarketTime: live, exchangeTimezoneName: "America/New_York", dataGranularity: "1d" },
    timestamp: [sec("2026-11-27T14:30:00Z"), sec("2026-11-30T05:00:00Z"), live],
    indicators: { quote: [{ open: [7190.5, 7318, 7355.75], high: [7310, 7360, 7375], low: [7185, 7300, 7350], close: [7308.25, 7351, 7371.25], volume: [1, 1, 1] }] },
  }] } };
  const r = parseChart("ES=F", es);
  assert.ok(r.ok);
  assert.equal(r.prevClose, 7351);
});

test("fmt: continuous-futures roll jump (>5%) is flagged, not interpreted; equities untouched", () => {
  const mk = (symbol: string, price: number, prevClose: number): ChartResult => ({ symbol, ok: true, source: `Yahoo chart ${symbol}`, price, at: NOW.toISOString(), tz: "America/New_York", prevClose, daily: [], intraday: [] });
  assert.match(qline("Brent", mk("BZ=F", 88.5, 95.66), { now: NOW }), /连续合约可能刚换月.*（推断）/);
  assert.doesNotMatch(qline("WTI", mk("CL=F", 82.92, 82.4), { now: NOW }), /换月/);
  assert.doesNotMatch(qline("HYNIX", mk("000660.KS", 110, 100), { now: NOW }), /换月/);
});
