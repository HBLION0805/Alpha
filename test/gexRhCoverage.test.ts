import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleRhSnapshot, parseRhSnapshot, renderGexCompare, rhGexSets, snapshotFreshness } from "../src/options/gexRobinhood.ts";
import { loadRhForSymbols, refreshRhGex, validRhSymbol, writeRhSnapshot } from "../src/options/gexRhStore.ts";
import type { ChainSource } from "../src/options/chainRefresh.ts";

// Synthetic only: spot 100, window ±5% → lo 95 / hi 105. Strikes avoid the exact edges (float-safe).
const NOW = new Date("2026-12-04T15:00:00Z"), EXPS = ["2026-12-04", "2026-12-07", "2026-12-18"];
type I = { id: string; expiration_date: string; strike_price: string; type: "call" | "put" };
const equity = (t = "2026-12-04T14:59:00Z") => ({ data: { results: [{ quote: { symbol: "X", last_trade_price: "100", updated_at: t } }] } });
const chain = (d = EXPS) => ({ data: { chains: [{ symbol: "X", expiration_dates: d }] } });
const listing = (exps = EXPS, strikes = [90, 94, 96, 100, 104, 106, 110]): I[] =>
  strikes.flatMap((K) => exps.flatMap((e) => (["call", "put"] as const).map((type) => ({ id: `${e}-${type}-${K}`, expiration_date: e, strike_price: K.toFixed(4), type }))));
const inWin = (i: I) => Number(i.strike_price) > 95 && Number(i.strike_price) < 105;
const quotes = (is: I[], at = () => "2026-12-04T14:58:00Z") =>
  ({ data: { results: is.map((i) => ({ quote: { instrument_id: i.id, gamma: "0.01", open_interest: 100, implied_volatility: "0.3", updated_at: at() } })) } });
function pages(o: { exps?: string[]; strikes?: number[]; keep?: (i: I) => boolean; chainDates?: string[] | null } = {}) {
  const inst = listing(o.exps, o.strikes);
  return [equity(), ...(o.chainDates === null ? [] : [chain(o.chainDates)]), { data: { instruments: inst, next: null } }, quotes(inst.filter((i) => inWin(i) && (o.keep?.(i) ?? true)))];
}
const build = (p: unknown[], extra: Partial<Parameters<typeof assembleRhSnapshot>[0]> = {}) => assembleRhSnapshot({ symbol: "X", pages: p, now: NOW, ...extra });

test("coverage: complete when listing reaches both edges and edge strikes are quoted", () => {
  const c = build(pages()).coverage;
  assert.deepEqual(c.reasons, []); assert.equal(c.complete, true);
  assert.equal(c.plannedFrom, "chain"); assert.deepEqual(c.planned, EXPS); assert.deepEqual(c.missingExpiries, []);
  assert.equal(c.listedInWindow, 18); assert.equal(c.quotedInWindow, 18); assert.equal(c.ratio, 1);
  assert.deepEqual(c.perExpiry["2026-12-07"], { calls: 3, puts: 3, minK: 96, maxK: 104 });
  assert.deepEqual(parseRhSnapshot(build(pages())).coverage, c, "coverage survives parse");
});

test("coverage: missing upper edge / unquoted edge strike / missing planned expiry / missing puts each give a reason", () => {
  const up = build(pages({ strikes: [90, 94, 96, 100, 104] })).coverage;
  assert.equal(up.complete, false); assert.ok(up.reasons.includes("2026-12-04 call 行权价未覆盖到上沿 105"), up.reasons.join("|"));
  const edge = build(pages({ keep: (i) => i.id !== "2026-12-07-call-104" })).coverage;
  assert.deepEqual(edge.reasons, ["2026-12-07 call 窗口边缘行权价 104 无报价"]); assert.equal(edge.quotedInWindow, 17);
  const miss = build(pages({ exps: ["2026-12-04", "2026-12-18"] })).coverage;
  assert.deepEqual(miss.missingExpiries, ["2026-12-07"]); assert.deepEqual(miss.reasons, ["2026-12-07 无 call 报价", "2026-12-07 无 put 报价"]);
  const puts = build(pages({ keep: (i) => i.type === "call" })).coverage;
  assert.deepEqual(puts.reasons, EXPS.map((e) => `${e} 无 put 报价`)); assert.deepEqual(puts.missingExpiries, []);
});

test("build: planned expiries come from the chain page; holiday-Thursday monthly; no chain page → plannedFrom quoted + reason", () => {
  const d = ["2027-03-15", "2027-03-16", "2027-03-18"], now = new Date("2027-03-15T15:00:00Z"); // 03-19 (third Friday) not listed
  const s = build(pages({ exps: d.slice(0, 2), chainDates: d }), { now });
  assert.deepEqual(s.expiries, d); assert.equal(s.monthly, "2027-03-18"); assert.deepEqual(s.coverage.missingExpiries, ["2027-03-18"]);
  const q = build(pages({ exps: d, chainDates: null }), { now });
  assert.equal(q.coverage.plannedFrom, "quoted"); assert.deepEqual(q.expiries, d); assert.equal(q.monthly, "2027-03-18");
  assert.ok(q.coverage.reasons.includes("无 chain 页，到期计划未核对")); assert.equal(q.coverage.complete, false);
  assert.equal(build(pages({ exps: ["2027-03-18", "2027-03-19"], chainDates: null }), { now }).monthly, "2027-03-19", "Friday listed → Friday");
});

test("future quote updated_at ignored for fetchedAt; freshness -0.05h ok, -0.2h invalid, 17.99h ok, 18.01h stale", () => {
  let n = 0;
  const inst = listing();
  const s = build([equity(), chain(), { data: { instruments: inst } }, quotes(inst.filter(inWin), () => (n++ === 0 ? "2026-12-04T17:00:00Z" : "2026-12-04T14:00:00Z"))]);
  assert.equal(s.fetchedAt, "2026-12-04T14:00:00Z"); assert.equal(s.coverage.futureQuoteTimes, 1);
  const f = "2026-12-04T12:00:00Z", h = (x: number) => Date.parse(f) + x * 3600_000;
  assert.deepEqual([-0.05, -0.2, 17.99, 18.01].map((x) => snapshotFreshness(f, h(x)).status), ["ok", "invalid", "ok", "stale"]);
  const inDir = mkdtempSync(join(tmpdir(), "rhcov-"));
  writeRhSnapshot(inDir, s, "2026-12-04");
  const [l] = loadRhForSymbols(inDir, ["X"], Date.parse(s.fetchedAt) - 3600_000);
  assert.equal(l!.status, "invalid"); assert.equal(l!.sets, undefined);
  assert.match(renderGexCompare([], [l!]).join("\n"), /\| X \| Robinhood \| 不可用（快照时间在未来，检查时钟） \| — \|/);
});

test("parse/rhGexSets with viewer now: Thu 15:55 snapshot viewed Fri 08:00 ET drops Thursday expiry from 最近到期; same-day after 16:15 excluded", () => {
  const d = ["2026-12-03", "2026-12-04", "2026-12-18"], at = new Date("2026-12-03T20:55:00Z"); // Thu 15:55 ET
  const s = build([equity("2026-12-03T20:55:00Z"), chain(d), { data: { instruments: listing(d) } }, quotes(listing(d).filter(inWin), () => "2026-12-03T20:55:00Z")], { now: at });
  const own = rhGexSets(parseRhSnapshot(s));
  assert.deepEqual(own[0]!.expiries, ["2026-12-03"], "default now = fetchedAt keeps Thursday");
  const fri = Date.parse("2026-12-04T13:00:00Z"), p = parseRhSnapshot(s, fri);
  assert.equal(p.excluded.expired, 6); assert.ok(p.rows.every((r) => r.exp !== "2026-12-03"));
  const sets = rhGexSets(p, fri);
  assert.deepEqual(sets[0]!.expiries, ["2026-12-04"]); assert.deepEqual(sets.find((x) => x.label.endsWith("合计"))!.expiries, ["2026-12-04", "2026-12-18"]);
  const late = Date.parse("2026-12-03T21:20:00Z"); // Thu 16:20 ET
  assert.equal(parseRhSnapshot(s, late).excluded.expired, 6); assert.deepEqual(rhGexSets(parseRhSnapshot(s, late), late)[0]!.expiries, ["2026-12-04"]);
  const after = Date.parse("2026-12-18T21:30:00Z");
  assert.ok(!rhGexSets(parseRhSnapshot(s, after), after).some((x) => x.label.includes("月度")), "monthly no longer live → dropped");
});

test("refreshRhGex paging: follows next across pages, quotes batched ≤20, only the 4 read methods called; maxPages hit → pagingTruncated reason", async () => {
  const strikes = Array.from({ length: 25 }, (_, i) => 94.25 + i * 0.5); // 94.25..106.25, in window 95.25..104.75 = 20 strikes
  const all = listing(EXPS, strikes), PAGE = 40;
  const mk = () => {
    const seen: string[] = [], batches: number[] = [];
    const client: ChainSource = {
      equityQuotes: async () => { seen.push("eq"); return equity(); },
      optionChain: async () => { seen.push("chain"); return chain(); },
      optionInstruments: async (r) => { seen.push("inst"); const n = Number(r.cursor ?? 0), next = n + PAGE < all.length ? String(n + PAGE) : null; return { data: { instruments: all.slice(n, n + PAGE), next } }; },
      optionQuotes: async (ids) => { seen.push("q"); batches.push(ids.length); return quotes(all.filter((i) => ids.includes(i.id))); },
    };
    return { seen, batches, client: new Proxy(client, { get: (t, k) => { assert.ok(k in t || k === "then", `unexpected ${String(k)}`); return t[k as keyof ChainSource]; } }) };
  };
  const a = mk(), r = await refreshRhGex(a.client, "X", { today: "2026-12-04", now: () => NOW, delayMs: 0 });
  assert.deepEqual(a.seen.slice(0, 6), ["eq", "chain", "inst", "inst", "inst", "inst"]); assert.equal(a.seen.filter((x) => x === "inst").length, 4);
  assert.ok(a.batches.every((n) => n <= 20)); assert.equal(a.batches.reduce((x, y) => x + y, 0), 20 * 6);
  assert.equal(r.snap.coverage.complete, true, r.snap.coverage.reasons.join("|")); assert.equal(r.snap.coverage.plannedFrom, "opts");
  const b = mk(), t = await refreshRhGex(b.client, "X", { today: "2026-12-04", now: () => NOW, delayMs: 0, maxPages: 2 });
  assert.equal(b.seen.filter((x) => x === "inst").length, 2);
  assert.equal(t.snap.coverage.pagingTruncated, true); assert.ok(t.snap.coverage.reasons.includes("instrument 翻页在 maxPages 处停止"));
});

test("path safety: bad symbol / bad date rejected by writeRhSnapshot and CLI --build --date", () => {
  const inDir = mkdtempSync(join(tmpdir(), "rhpath-")), s = build(pages());
  assert.ok(validRhSymbol("brk.b")); assert.ok(!validRhSymbol("../X")); assert.ok(!validRhSymbol("1X"));
  assert.throws(() => writeRhSnapshot(inDir, { ...s, symbol: "../EVIL" }, "2026-12-04"), /invalid symbol/);
  for (const d of ["2026-02-30", "2026-1-01", "../2026-12-04", "2026-13-01"]) assert.throws(() => writeRhSnapshot(inDir, s, d), /invalid date/);
  const raw = mkdtempSync(join(tmpdir(), "rhpathraw-"));
  pages().forEach((p, i) => writeFileSync(join(raw, `${i}.json`), JSON.stringify(p)));
  const run = (...a: string[]) => spawnSync(process.execPath, ["src/cli/gexRh.ts", "--in", inDir, "--raw", raw, ...a], { encoding: "utf8" });
  const bs = run("--build", "../evil"); assert.equal(bs.status, 2); assert.match(bs.stderr, /标的代码不合法/);
  const bd = run("--build", "X", "--date", "2026-02-30"); assert.equal(bd.status, 2); assert.match(bd.stderr, /--date 需为真实日期/);
  const ok = run("--build", "X", "--date", "2026-12-04"); assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /\[gex-rh\] X (覆盖：✅ 完整 \(\d+\/\d+, \d+%\)|⚠️ 覆盖不全：.+)/); // CLI uses the real clock for the plan
});

test("coverage: exact ±10% edge strikes at spot 100 (90 and 110) are covered despite 100×1.1 float error", () => {
  // 100*(1+0.1) === 110.00000000000001; without slack, a listed 110 was flagged as 未覆盖到上沿
  const w = 0.1, exps = ["2026-12-04"], strikes = [90, 100, 110];
  const inst = listing(exps, strikes);
  const pgs = [equity(), chain(exps), { data: { instruments: inst, next: null } }, quotes(inst)];
  const c = build(pgs, { windowPct: w }).coverage;
  assert.deepEqual(c.reasons, [], c.reasons.join("|"));
  assert.equal(c.complete, true);
});

test("coverage: a real miss at spot 100 ±10% (max strike 109) is still flagged as 未覆盖到上沿", () => {
  const w = 0.1, exps = ["2026-12-04"], strikes = [90, 100, 109];
  const inst = listing(exps, strikes);
  const pgs = [equity(), chain(exps), { data: { instruments: inst, next: null } }, quotes(inst)];
  const c = build(pgs, { windowPct: w }).coverage;
  assert.equal(c.complete, false);
  assert.ok(c.reasons.includes("2026-12-04 call 行权价未覆盖到上沿 110"), c.reasons.join("|"));
  assert.ok(c.reasons.includes("2026-12-04 put 行权价未覆盖到上沿 110"), c.reasons.join("|"));
  assert.equal(c.reasons.some((r) => r.includes("未覆盖到下沿")), false, "lower edge 90 is listed");
});
