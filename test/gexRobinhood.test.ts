import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRhSnapshot, parseRhSnapshot, computeRhGex, rhGexSets, snapshotFreshness, renderGexCompare, RH_GEX_MAX_AGE_H, type RhGexResult } from "../src/options/gexRobinhood.ts";
import type { GexResult } from "../src/options/gex.ts";

const FIX = new URL("./fixtures/rh-gex-SPY-mini.json", import.meta.url);
const real = () => JSON.parse(readFileSync(FIX, "utf8"));
const STRIKES = new Set([700, 725, 728, 730, 731, 732, 735]);

type C = { id: string; exp: string; K: number; type: "call" | "put"; g: string | null; oi: number | null; iv?: string | null; noQuote?: boolean };
function mini(cs: C[], extra: Record<string, unknown> = {}) {
  return {
    symbol: "X", source: "robinhood-mcp", fetchedAt: "2026-10-15T18:00:00Z", spot: 100, spotAsOf: "2026-10-15T17:59:00Z",
    expiries: ["2026-10-16"], monthly: null, strikeWindowPct: 0.1, equity: {},
    instruments: [{ data: { instruments: cs.map((c) => ({ id: c.id, expiration_date: c.exp, strike_price: c.K.toFixed(4), type: c.type })) } }],
    quotes: [{ data: { results: cs.filter((c) => !c.noQuote).map((c) => ({ quote: { instrument_id: c.id, gamma: c.g, open_interest: c.oi, implied_volatility: c.iv ?? "0.30" } })) } }],
    ...extra,
  };
}
const BASE: C[] = [{ id: "c", exp: "2026-10-16", K: 105, type: "call", g: "0.05", oi: 1000 }, { id: "p", exp: "2026-10-16", K: 95, type: "put", g: "0.05", oi: 400 }];

test("RH GEX: parses the real SPY fixture; null gamma excluded and counted", () => {
  const s = real();
  const nI = s.instruments.reduce((n: number, p: any) => n + p.data.instruments.length, 0), nQ = s.quotes.reduce((n: number, p: any) => n + p.data.results.length, 0);
  assert.equal(nI, 42); assert.equal(nQ, 42);
  const p = parseRhSnapshot(s);
  assert.equal(p.symbol, "SPY"); assert.equal(p.spot, 731.19);
  assert.equal(p.excluded.nullGamma, 2); assert.equal(p.excluded.noQuote, 0);
  assert.equal(p.rows.length, 40);
  const r = computeRhGex("SPY", p) as RhGexResult;
  assert.ok(r.ok); assert.ok(Number.isFinite(r.net)); assert.equal(r.contracts, 40);
  assert.ok(STRIKES.has(r.callWall!)); assert.ok(STRIKES.has(r.putWall!));
  assert.ok(r.callGex > 0 && r.putGex < 0); assert.ok(Math.abs(r.net - (r.callGex + r.putGex)) < 1e-6);
  if (r.flip != null) assert.ok(r.flip >= 731.19 * 0.95 && r.flip <= 731.19 * 1.05, "flip restricted to the strike window");
  if (r.flipCum != null) assert.ok(STRIKES.has(r.flipCum));
  assert.deepEqual(r.perStrike.map((x) => x.K), [...r.perStrike.map((x) => x.K)].sort((a, b) => a - b));
  const sets = rhGexSets(p);
  assert.deepEqual(sets.map((x) => x.label), ["最近到期", "最近两个到期", "月度到期", "合计"]);
  assert.deepEqual(sets[0]!.expiries, ["2026-12-04"]); assert.deepEqual(sets[3]!.expiries, ["2026-12-04", "2026-12-07", "2026-12-18"]);
});

// Γ·OI·100·S²·0.01 = 0.05·1000·100·100²·0.01 = 500,000 (call); put 0.05·400·100·100²·0.01 = 200,000
test("RH GEX: formula exact (gamma per $1/share, no conversion), walls, sign", () => {
  const r = computeRhGex("X", parseRhSnapshot(mini(BASE))) as RhGexResult;
  assert.ok(r.ok);
  assert.equal(r.callGex, 500000); assert.equal(r.putGex, -200000); assert.equal(r.net, 300000);
  assert.equal(r.callWall, 105); assert.equal(r.putWall, 95);
  assert.deepEqual(r.perStrike, [{ K: 95, call: 0, put: -200000, net: -200000 }, { K: 105, call: 500000, put: 0, net: 500000 }]);
  assert.equal(r.flipCum, 105, "cumulative net goes − → + at 105");
  const none = computeRhGex("X", parseRhSnapshot(mini([])));
  assert.equal(none.ok, false);
});

test("RH GEX: expired / outside-expiries / zero-OI / null-OI / no-quote exclusions are counted, never invented", () => {
  const p = parseRhSnapshot(mini([...BASE,
    { id: "e", exp: "2026-10-14", K: 100, type: "call", g: "0.1", oi: 50 },
    { id: "o", exp: "2026-11-20", K: 100, type: "call", g: "0.1", oi: 50 },
    { id: "z", exp: "2026-10-16", K: 100, type: "put", g: "0.1", oi: 0 },
    { id: "n", exp: "2026-10-16", K: 100, type: "put", g: "0.1", oi: null },
    { id: "g", exp: "2026-10-16", K: 100, type: "put", g: "", oi: 10 },
    { id: "q", exp: "2026-10-16", K: 100, type: "call", g: "0.1", oi: 10, noQuote: true }]));
  assert.deepEqual(p.excluded, { noQuote: 1, nullGamma: 1, nullOi: 1, zeroOi: 1, expired: 1, outsideExpiries: 1 });
  assert.equal(p.rows.length, 2);
});

test("RH GEX: staleness ok / stale / missing", () => {
  const f = "2026-12-04T12:00:00Z", h = (n: number) => Date.parse(f) + n * 3600_000;
  assert.equal(RH_GEX_MAX_AGE_H, 18);
  assert.equal(snapshotFreshness(f, h(1)).status, "ok");
  assert.equal(snapshotFreshness(f, h(19)).status, "stale");
  assert.equal(snapshotFreshness(null, h(1)).status, "missing");
  assert.ok(Math.abs(snapshotFreshness(f, h(1)).ageH! - 1) < 1e-9);
});

test("RH GEX: tolerates MCP text wrappers (incl. newline inside a string token); missing file → null", () => {
  const dir = mkdtempSync(join(tmpdir(), "rhgex-"));
  const body = JSON.stringify(mini(BASE)).replace('"robinhood-mcp"', '"robinhood-\nmcp"');
  writeFileSync(join(dir, "X.json"), `Here is the result:\r\n${body}\nDone.`);
  const s = loadRhSnapshot(join(dir, "X.json")) as { symbol: string };
  assert.equal(s.symbol, "X");
  assert.equal((computeRhGex("X", parseRhSnapshot(s)) as RhGexResult).net, 300000);
  assert.equal(loadRhSnapshot(join(dir, "nope.json")), null);
});

const cb = (symbol: string, net: number, extra: Partial<GexResult> = {}): GexResult => ({ symbol, ok: true, spot: 100, asOfUtc: "2026-10-15T18:00:00Z", net, flip: 101, callWall: 105, putWall: 95, nextExpiry: "2026-10-16", maxPain: 100, nextExpiryShare: 0.5, expiries: 3, ...extra });
test("RH GEX: renderGexCompare — missing/stale rows carry no numbers; disagreement flagged; 推断 present", () => {
  const p = parseRhSnapshot(mini(BASE));
  const md = renderGexCompare([cb("X", -5e8), cb("M", 1e9), cb("S", 1e9), { symbol: "F", ok: false, error: "CBOE: boom" }], [
    { symbol: "X", status: "ok", fetchedAt: p.fetchedAt, sets: rhGexSets(p), path: "data/in/rh-gex/2026-10-15/X.json" },
    { symbol: "M", status: "missing" },
    { symbol: "S", status: "stale", fetchedAt: "2026-10-14T10:00:00Z" },
  ]).join("\n");
  assert.match(md, /### 5\.1b 两个来源并列/); assert.match(md, /推断/);
  const row = (sym: string, src: string) => md.split("\n").find((l) => l.startsWith(`| ${sym} | ${src} |`))!;
  assert.match(row("M", "Robinhood"), /数据缺失/); assert.match(row("S", "Robinhood"), /快照过期（抓取于 .*ET，>18h）/);
  for (const l of [row("M", "Robinhood"), row("S", "Robinhood"), row("F", "CBOE"), row("F", "Robinhood")]) {
    assert.doesNotMatch(l, /\$/); assert.match(l, /\| — \| — \| — \| — \| — \| — \|$/);
  }
  assert.match(row("F", "CBOE"), /不可用（CBOE: boom）/);
  assert.match(row("X", "CBOE"), /45 天内全部/);
  assert.match(md, /⚠️ 两源不一致：净 GEX 符号/);
  assert.deepEqual(rhGexSets(p).map((x) => x.label), ["最近到期 / 最近两个到期 / 合计"], "identical sets deduped, labels kept");
  assert.match(md, /剔除：无报价 0，gamma 缺失 0，OI 缺失 0，OI=0 0，已过期 0，非计划到期 0（不参与计算）；覆盖率 未知/);
  assert.match(md, /data\/in\/rh-gex\/2026-10-15\/X\.json，行权价窗口 ±10%，gamma 单位为每 \$1\/股/);
  const same = renderGexCompare([cb("X", 5e8, { flip: null })], [{ symbol: "X", status: "ok", fetchedAt: p.fetchedAt, sets: rhGexSets(p) }]).join("\n");
  assert.match(same, /两源方向一致（净 GEX 同号）/);
});
