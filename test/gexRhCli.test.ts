import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleRhSnapshot, classifyRhPage, computeRhGex, parseRhSnapshot, parseRhText, planRhGex, thirdFriday, type RhGexResult } from "../src/options/gexRobinhood.ts";
import { latestRhSnapshot, loadRhForSymbols, readRawPages, refreshRhGex, writeRhSnapshot } from "../src/options/gexRhStore.ts";
import type { ChainSource } from "../src/options/chainRefresh.ts";

const FIX = new URL("./fixtures/rh-gex-SPY-mini.json", import.meta.url);
const real = () => JSON.parse(readFileSync(FIX, "utf8"));
const NOW = new Date("2026-12-04T18:00:00Z");
const wrap = (j: unknown) => `Tool result:\r\n${JSON.stringify(j, null, 2)}\r\nend`;
/** The fixture split back into raw MCP pages (equity, chain, instruments ×2 incl. a duplicate, quotes ×2) as wrapped text files. */
function rawDir(): string {
  const s = real(), dir = mkdtempSync(join(tmpdir(), "rhraw-"));
  const inst = s.instruments[0].data.instruments;
  const pages: unknown[] = [
    s.equity,
    { data: { chains: [{ symbol: "SPY", expiration_dates: ["2026-12-04", "2026-12-07", "2026-12-18"] }] } },
    { data: { instruments: inst.slice(0, 30), next: "cursor-2" } },
    { data: { instruments: [...inst.slice(25), { ...inst[0], chain_symbol: "QQQ", id: "other" }], next: null } }, // 25–29 duplicated
    ...s.quotes,
  ];
  pages.forEach((p, i) => writeFileSync(join(dir, `${String(i).padStart(2, "0")}.${i % 2 ? "txt" : "json"}`), wrap(p)));
  return dir;
}

test("thirdFriday", () => {
  assert.equal(thirdFriday(2026, 12), "2026-12-18");
  assert.equal(thirdFriday(2027, 1), "2027-01-15");
  assert.equal(thirdFriday(2026, 5), "2026-05-15"); // May 1 2026 is a Friday
});

test("planRhGex: nearest 2 + monthly, no past dates, monthly not duplicated, next month after this month's passed", () => {
  const ch = ["2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-18", "2027-01-15"];
  assert.deepEqual(planRhGex(ch, "2026-12-04"), { expiries: ["2026-12-04", "2026-12-07", "2026-12-18"], monthly: "2026-12-18" });
  assert.deepEqual(planRhGex(["2026-12-17", "2026-12-18", "2027-01-15"], "2026-12-17"), { expiries: ["2026-12-17", "2026-12-18"], monthly: "2026-12-18" });
  assert.deepEqual(planRhGex(ch, "2026-12-19"), { expiries: ["2027-01-15"], monthly: "2027-01-15" });
  assert.deepEqual(planRhGex(["2026-12-04"], "2026-12-05"), { expiries: [], monthly: null });
  // Good-Friday style: only the Thursday before the third Friday is listed
  assert.equal(planRhGex(["2027-03-15", "2027-03-16", "2027-03-18"], "2027-03-15").monthly, "2027-03-18");
});

test("assembleRhSnapshot: wrapped pages → classification, dedupe, spot, fetchedAt, monthly; same GEX as the fixture", () => {
  const { pages, files, bad } = readRawPages(rawDir());
  assert.equal(files, 6); assert.deepEqual(bad, []);
  assert.deepEqual(pages.map(classifyRhPage), ["equity", "chain", "instruments", "instruments", "optionQuotes", "optionQuotes"]);
  const s = assembleRhSnapshot({ symbol: "spy", pages, now: NOW });
  assert.equal(s.symbol, "SPY"); assert.equal(s.spot, 731.19); assert.equal(s.spotAsOf, "2026-12-04T17:29:11.787595675Z");
  assert.equal(s.fetchedAt, "2026-12-04T17:24:51.673248487Z");
  assert.deepEqual(s.expiries, ["2026-12-04", "2026-12-07", "2026-12-18"]); assert.equal(s.monthly, "2026-12-18");
  assert.equal(s.counts.instruments, 42, "dupes and the other chain_symbol dropped"); assert.equal(s.counts.quotes, 42);
  const a = computeRhGex("SPY", parseRhSnapshot(s)) as RhGexResult, b = computeRhGex("SPY", parseRhSnapshot(real())) as RhGexResult;
  assert.equal(a.contracts, 40); assert.ok(Math.abs(a.net - b.net) < 1e-3);
  assert.throws(() => assembleRhSnapshot({ symbol: "SPY", pages: pages.slice(1), now: NOW }), /no equity quote/);
  assert.throws(() => assembleRhSnapshot({ symbol: "SPY", pages: pages.slice(0, 4), now: NOW }), /no option quotes/);
  assert.throws(() => assembleRhSnapshot({ symbol: "QQQ", pages, now: NOW }), /no equity quote/);
});

test("latestRhSnapshot picks the newest date dir; loadRhForSymbols ok / stale / missing", () => {
  const inDir = mkdtempSync(join(tmpdir(), "rhin-")), s = real();
  writeRhSnapshot(inDir, { ...s, fetchedAt: "2026-12-01T17:00:00Z" }, "2026-12-01");
  writeRhSnapshot(inDir, s, "2026-12-04");
  mkdirSync(join(inDir, "rh-gex", "notes"));
  const l = latestRhSnapshot(inDir, "SPY")!;
  assert.equal(l.date, "2026-12-04"); assert.equal((l.snap as { fetchedAt: string }).fetchedAt, s.fetchedAt);
  assert.equal(latestRhSnapshot(inDir, "QQQ"), null);
  const [spy, qqq] = loadRhForSymbols(inDir, ["SPY", "QQQ"], NOW, 18);
  assert.equal(spy!.status, "ok"); assert.ok(spy!.sets!.length); assert.equal(qqq!.status, "missing");
  assert.equal(loadRhForSymbols(inDir, ["SPY"], Date.parse("2026-12-07T13:25:00Z"), 18)[0]!.status, "stale", "Friday snapshot stale on Monday 8:25");
});

test("refreshRhGex: only the 4 read methods, quotes ≤20 ids, only window + planned expiries", async () => {
  const s = real(), inst = s.instruments[0].data.instruments as Array<{ id: string; strike_price: string }>;
  const quoteOf = new Map(s.quotes.flatMap((p: any) => p.data.results).map((r: any) => [r.quote.instrument_id, r]));
  const far = { ...inst[0], id: "far", strike_price: "900.0000" };
  const seen: string[] = [], batches: number[] = [];
  const client: ChainSource = {
    equityQuotes: async (x) => { seen.push("eq"); assert.deepEqual(x, ["SPY"]); return wrap(s.equity); },
    optionChain: async () => { seen.push("chain"); return { data: { chains: [{ expiration_dates: ["2026-12-03", "2026-12-04", "2026-12-07", "2026-12-11", "2026-12-18"] }] } }; },
    optionInstruments: async (r) => { seen.push("inst"); assert.deepEqual(r.expirationDates, ["2026-12-04", "2026-12-07", "2026-12-18"]); return { data: { instruments: [...inst, far], next: null } }; },
    optionQuotes: async (ids) => { seen.push("q"); batches.push(ids.length); assert.ok(!ids.includes("far")); return { data: { results: ids.map((id) => quoteOf.get(id)).filter(Boolean) } }; },
  };
  const { snap, calls } = await refreshRhGex(client, "SPY", { today: "2026-12-04", now: () => NOW, delayMs: 0 });
  assert.deepEqual(seen, ["eq", "chain", "inst", "q", "q", "q"]); assert.equal(calls, 6);
  assert.ok(batches.every((n) => n <= 20)); assert.equal(batches.reduce((a, b) => a + b, 0), 42);
  assert.equal(snap.monthly, "2026-12-18"); assert.equal(parseRhSnapshot(snap).rows.length, 40);
});

test("npm run gex-rh --build writes <in>/rh-gex/<ET date>/SYM.json into a temp dir; --status reads it", () => {
  const inDir = mkdtempSync(join(tmpdir(), "rhcli-"));
  const r = spawnSync(process.execPath, ["src/cli/gexRh.ts", "--build", "SPY", "--raw", rawDir(), "--in", inDir, "--now", NOW.toISOString()], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = join(inDir, "rh-gex", "2026-12-04", "SPY.json");
  assert.ok(existsSync(out)); assert.ok(!existsSync(out + ".tmp"));
  assert.match(r.stdout, /合约 42 · 报价 42 · 可用 40 · gamma 缺失 2/); assert.match(r.stdout, /窗口 ±5% · 到期 2026-12-04,2026-12-07,2026-12-18（月度 2026-12-18）/);
  assert.equal((parseRhText(readFileSync(out, "utf8")) as { spot: number }).spot, 731.19);
  const st = spawnSync(process.execPath, ["src/cli/gexRh.ts", "--in", inDir, "--now", NOW.toISOString()], { encoding: "utf8", env: { ...process.env, ALPHA_RH_GEX_SYMBOLS: "SPY,QQQ" } });
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /- SPY: (✅|⚠️ 快照过期) 抓取于/); assert.match(st.stdout, /- QQQ: ❔ 数据缺失/);
  const nr = spawnSync(process.execPath, ["src/cli/gexRh.ts", "--refresh", "--in", inDir], { encoding: "utf8", env: { ...process.env, ALPHA_CHAIN_SOURCE: "" } });
  assert.equal(nr.status, 2); assert.match(nr.stderr, /ROUTINE_GEX_RH\.md/);
});

test("gex-rh --now: empty or invalid value exits 2; does not fall back to the wall clock", () => {
  const inDir = mkdtempSync(join(tmpdir(), "rhnow-"));
  const run = (v: string) => spawnSync(process.execPath, ["src/cli/gexRh.ts", "--in", inDir, "--now", v], { encoding: "utf8" });
  for (const v of ["", "not-a-date", "2026-13-01"]) {
    const r = run(v);
    assert.equal(r.status, 2, `value ${JSON.stringify(v)}: ${r.stderr}`);
    assert.match(r.stderr, /--now 需为有效时间/);
  }
});
