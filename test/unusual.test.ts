import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { DEFAULT_UA, scanUnusual, uaConfig, groupDetail, groupTitle, premiumOf, UA_NO_SIDE } from "../src/options/unusual.ts";
import { buildVolumeReport, volumeAlarmItems, TAG } from "../src/macro/volume.ts";
import type { Chain, Contract } from "../src/options/chain.ts";
import { backtest, dropCounts } from "../scripts/uaBacktest.ts";

const FX = new URL("./fixtures/ua-2026-12-04/", import.meta.url);
const K = (expiration: string, strike: number, type: "call" | "put", volume: number, openInterest: number, mark = 1): Contract =>
  ({ expiration, strike, type, bid: mark - 0.01, ask: mark + 0.01, mark, iv: 0.3, delta: type === "call" ? 0.5 : -0.5, gamma: 0, theta: 0, vega: 0, volume, openInterest });
// Friday 2026-12-04 15:48 ET; spot 100; expiries: same-day 12-04, next week 12-11
const chain = (contracts: Contract[], symbol = "ZZZ"): Chain => ({ symbol, underlyingPrice: 100, asOf: "2026-12-04T20:48:00Z", contracts });
const kept = (ch: Chain, cfg = DEFAULT_UA) => scanUnusual(ch, cfg).rows.filter((r) => r.kept).map((r) => `${r.expiration} ${r.strike}${r.type[0]}`);
const row = (ch: Chain, e: string, k: number, t: "call" | "put", cfg = DEFAULT_UA) => scanUnusual(ch, cfg).rows.find((r) => r.expiration === e && r.strike === k && r.type === t)!;

test("size floors: volume, premium, OI dust; tiny OI cannot inflate vol/OI", () => {
  const ch = chain([K("2026-12-11", 100, "call", 800, 50, 2), K("2026-12-11", 101, "call", 2000, 50, 0.1), K("2026-12-11", 102, "call", 3000, 3, 1), K("2026-12-11", 103, "call", 3000, 60, 1)]);
  assert.deepEqual(row(ch, "2026-12-11", 100, "call").fails, ["min_volume"], "800 < 1000");
  assert.deepEqual(row(ch, "2026-12-11", 101, "call").fails, ["min_premium"], "2000 × 0.10 × 100 = $20k");
  const dust = row(ch, "2026-12-11", 102, "call");
  assert.deepEqual(dust.fails, ["min_oi"]); assert.equal(dust.rawRatio, 1000); assert.equal(dust.ratio, 30, "ratio uses max(OI, 100)");
  assert.deepEqual(kept(ch), ["2026-12-11 103c"]);
});
test("churn: a call and a put at similar strikes spiking together are dropped; one side alone survives", () => {
  const both = chain([K("2026-12-11", 100, "call", 5000, 100), K("2026-12-11", 100, "put", 4000, 100)]);
  assert.deepEqual(kept(both), []);
  assert.ok(row(both, "2026-12-11", 100, "call").fails.includes("churn_pair"));
  const far = chain([K("2026-12-11", 100, "call", 5000, 100), K("2026-12-11", 110, "put", 4000, 100)]); // 10% away: not "similar strikes"
  assert.ok(!row(far, "2026-12-11", 100, "call").fails.includes("churn_pair"));
  const one = chain([K("2026-12-11", 100, "call", 5000, 100), K("2026-12-11", 100, "put", 90, 100)]);
  assert.deepEqual(kept(one), ["2026-12-11 100c"]);
});
test("one-sidedness: strike-window share and same-expiry share both gate", () => {
  // calls dominate the 100 strike window but the expiry's put premium (far strike, big) dominates the expiry total
  const ch = chain([K("2026-12-11", 100, "call", 3000, 100, 1), K("2026-12-11", 100, "put", 100, 500, 1), K("2026-12-11", 120, "put", 5000, 5000, 5)]);
  const r = row(ch, "2026-12-11", 100, "call");
  assert.ok(r.localShare >= 0.7); assert.ok(r.expiryShare < 0.65); assert.deepEqual(r.fails, ["expiry_share"]);
});
test("same-day expiry: excluded by default, extreme size passes only with ≥0.85 dominance, include mode turns the gate off", () => {
  const small = chain([K("2026-12-04", 100, "call", 5000, 100, 1)]);
  assert.deepEqual(row(small, "2026-12-04", 100, "call").fails, ["same_day"]);
  assert.deepEqual(kept(small, { ...DEFAULT_UA, sameDay: "include" }), ["2026-12-04 100c"]);
  const big = (putVol: number) => chain([K("2026-12-04", 100, "call", 30000, 500, 2), K("2026-12-04", 100, "put", putVol, 50000, putVol > 1000 ? 1 : 0.1)]);
  assert.ok(row(big(100), "2026-12-04", 100, "call").extremeSameDay); assert.deepEqual(kept(big(100)), ["2026-12-04 100c"], "extreme + one-sided");
  // extreme but only ~0.80 one-sided (put premium 20% of the window): needs 0.85 on same-day
  const d = row(big(12000), "2026-12-04", 100, "call"); assert.ok(d.localShare < 0.85 && d.localShare >= 0.7); assert.ok(d.fails.includes("local_share"));
  assert.equal(row(chain([K("2026-12-11", 100, "call", 30000, 500, 2)]), "2026-12-11", 100, "call").extremeSameDay, false, "next-week expiry is never same-day");
});
test("grouping: one alert per underlying, top strikes by premium, group premium floor, mixed side", () => {
  const ch = chain([K("2026-12-11", 99, "call", 2000, 100, 1), K("2026-12-11", 100, "call", 4000, 100, 2), K("2026-12-11", 101, "call", 3000, 100, 1.5), K("2026-12-11", 102, "call", 1500, 100, 1), K("2026-12-11", 98, "put", 50, 100, 0.1)]);
  const r = scanUnusual(ch); assert.equal(r.groups.length, 1);
  const g = r.groups[0]!; assert.equal(g.rows.length, 4); assert.deepEqual(g.top.map((x) => x.strike), [100, 101, 99]); assert.equal(g.side, "call");
  assert.equal(groupTitle(g), "ZZZ 异常期权活动 UA（认购主导）");
  assert.match(groupDetail(g), /12-11 100C 量4,000\/OI100/); assert.match(groupDetail(g), /另 1 个合约/); assert.match(groupDetail(g), new RegExp(UA_NO_SIDE.slice(0, 12)));
  const tiny = scanUnusual(chain([K("2026-12-11", 100, "call", 1000, 100, 0.3)]), { ...DEFAULT_UA, minPremium: 1 }); // $30k < groupMinPremium 100k
  assert.equal(tiny.groups.length, 0); assert.deepEqual(tiny.rows[0]!.fails, ["group_premium"]);
  const mixed = scanUnusual(chain([K("2026-12-11", 100, "call", 3000, 100, 1), K("2026-12-18", 90, "put", 3000, 100, 1)]));
  assert.equal(mixed.groups[0]!.side, "mixed");
});
test("config: defaults, overlay, invalid fields ignored with a warning", () => {
  assert.deepEqual(uaConfig("/nonexistent/ua.json").cfg, DEFAULT_UA);
  const d = mkdtempSync(`${tmpdir()}/ua-`), p = `${d}/ua.json`;
  writeFileSync(p, JSON.stringify({ note: "x", minVolume: 2500, sameDay: "include", minRatio: -1, bogus: 1, minOi: "9" }));
  const { cfg, warnings } = uaConfig(p);
  assert.equal(cfg.minVolume, 2500); assert.equal(cfg.sameDay, "include"); assert.equal(cfg.minRatio, DEFAULT_UA.minRatio); assert.equal(cfg.minOi, DEFAULT_UA.minOi);
  assert.equal(warnings.length, 3);
  writeFileSync(p, "{ nope"); assert.deepEqual(uaConfig(p).cfg, DEFAULT_UA);
  assert.deepEqual(uaConfig("config/unusual-activity.json").cfg, DEFAULT_UA, "the shipped config file equals the code defaults");
});
test("no trade-side / sweep data in the saved Robinhood quotes (key census of 1584 quotes, 2026-12-04)", () => {
  const raw = JSON.parse(readFileSync(new URL("raw-quote-keys.json", FX), "utf8")) as { quotesChecked: number; quoteKeys: string[]; topKeys: string[]; sample: { quote: Record<string, unknown> } };
  assert.equal(raw.quotesChecked, 1584);
  for (const k of [...raw.quoteKeys, ...raw.topKeys]) assert.doesNotMatch(k, /side|sweep|aggress|trade|last|exchange|condition/i, k);
  assert.ok(raw.quoteKeys.includes("volume") && raw.quoteKeys.includes("open_interest") && raw.quoteKeys.includes("bid_size"));
});

// ---- 2026-12-04 16:31 ET close run backtest (fixtures: the chains behind it + the old rule's 63 rows) ----
const dir = new URL(".", new URL("./fixtures/ua-2026-12-04/x", import.meta.url)).pathname;
test("backtest 2026-12-04: the old rule's 63 rows reproduce, new rule ($100k floors) keeps 5 contracts in USO + GLD", () => {
  const b = backtest(dir);
  assert.equal(b.oldRows.length, 63); assert.ok(b.oldRows.every((x) => x.row), "every old row found in the chains"); assert.equal(b.poolOldRule, 113, "old rule capped output at 12 rows per chain (113 qualified)");
  assert.deepEqual(b.groups.map((g) => `${g.symbol}:${g.side}:${g.rows.length}`).sort(), ["GLD:call:1", "USO:call:4"]);
  assert.deepEqual(b.outsideOld, []);
});
test("backtest: USO next-week 138–140C survive; XLF 12/9 55.5/56P only under the old $25k floor; churn and 0DTE rows do not", () => {
  const b = backtest(dir), by = (s: string) => b.oldRows.find((x) => x.title.startsWith(s))!.row!;
  for (const t of ["USO 2026-12-09 140C", "USO 2026-12-11 140C", "USO 2026-12-11 138C", "USO 2026-12-11 139C"]) assert.ok(by(t).kept, t);
  for (const t of ["XLF 2026-12-09 56P", "XLF 2026-12-09 55.5P"]) assert.deepEqual(by(t).fails, ["min_premium"], t);
  const old = backtest(dir, { ...DEFAULT_UA, minPremium: 25_000, groupMinPremium: 50_000 });
  assert.deepEqual(old.groups.map((g) => g.symbol).sort(), ["GLD", "RSP", "USO", "XLE", "XLF"], "previous $25k/$50k defaults");
  assert.deepEqual(by("XLP 2026-12-04 93P").fails, ["same_day", "min_oi"], "OI 3 / 1279x");
  assert.equal(by("XLP 2026-12-04 93P").rawRatio, 1279.3); assert.equal(by("XLP 2026-12-04 93P").ratio, 38.4);
  assert.deepEqual(by("XLP 2026-12-11 93P").fails, ["churn_pair"], "93C and 93P both spike");
  assert.deepEqual(by("FXI 2026-12-11 31.5C").fails, ["min_premium", "expiry_share"]);
  for (const x of b.oldRows.filter((x) => /^(SPY|QQQ|IWM) /.test(x.title))) assert.ok(!x.row!.kept, x.title);
  for (const x of b.oldRows.filter((x) => x.row!.sameDay)) assert.ok(!x.row!.kept && x.row!.fails.includes(x.row!.extremeSameDay ? "churn_pair" : "same_day"), x.title);
  const d = dropCounts(b); assert.equal(d.primary.same_day, 18); assert.equal(d.primary.churn_pair, 29); assert.equal(d.primary.min_premium, 7);
  // without the 0DTE gate the same 9 survive: churn / one-sidedness already remove the near-ATM index 0DTE rows
  assert.equal(backtest(dir, { ...DEFAULT_UA, sameDay: "include" }).groups.reduce((s, g) => s + g.rows.length, 0), 5);
});
test("report on the fixture chains: UA section, one alert per underlying, side/sweep data labelled 数据缺失, tag on every line", async () => {
  const { readdirSync } = await import("node:fs"); const { parseChain } = await import("../src/options/chain.ts");
  const chains = readdirSync(dir).filter((f) => f.endsWith("-chain.json")).map((f) => parseChain(JSON.parse(readFileSync(dir + f, "utf8"))));
  const r = buildVolumeReport({ now: new Date("2026-12-04T21:31:35Z"), bars: {}, chains });
  assert.deepEqual(r.strong.map((s) => s.title).sort(), ["GLD 异常期权活动 UA（认购主导）", "USO 异常期权活动 UA（认购主导）"]);
  assert.match(r.md, /## 异常期权活动（UA/); assert.match(r.md, /数据缺失/); assert.match(r.md, /<summary>被丢弃的 UA 候选/);
  for (const l of r.md.split("\n").filter((x) => /^- /.test(x))) assert.ok(l.includes(TAG), l);
  assert.equal(r.md.split("\n").filter((l) => /^- 🚨 \*\*\w+\*\* UA/.test(l)).length, 2, "one summary line per underlying");
  assert.equal(r.ua.groups.length, 2); assert.equal(r.ua.sideData, false); assert.ok(r.ua.dropped.length > 100);
  const items = volumeAlarmItems(r.strong, new Date("2026-12-04T21:31:35Z"));
  assert.equal(items.length, 2); assert.match(items[0]!.summary, /方向与扫单（sweep）数据缺失/);
  assert.equal(new Set(items.map((i) => i.url)).size, 2, "stable per-underlying alert key");
});
test("premium helper uses mark, falls back to mid", () => {
  assert.equal(premiumOf(K("2026-12-11", 100, "call", 10, 1, 2)), 2000);
  assert.equal(premiumOf({ ...K("2026-12-11", 100, "call", 10, 1), mark: null, bid: 1, ask: 3 }), 2000);
});
