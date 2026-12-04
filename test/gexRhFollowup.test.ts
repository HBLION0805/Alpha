import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assembleRhSnapshot, ladderHoles, parseRhSnapshot, renderGexCompare, rhGexSets } from "../src/options/gexRobinhood.ts";

// Synthetic only (no account data): spot 100, ±5% → lo 95 / hi 105.
const NOW = new Date("2026-12-04T15:00:00Z"), E = "2026-12-07";
type I = { id: string; expiration_date: string; strike_price: string; type: "call" | "put" };
const listing = (ks: number[]): I[] => ks.flatMap((K) => (["call", "put"] as const).map((type) => ({ id: `${type}-${K}`, expiration_date: E, strike_price: K.toFixed(4), type })));
const pages = (ks: number[], keep: (i: I) => boolean = () => true, at = "2026-12-04T14:58:00Z") => {
  const inst = listing(ks);
  return [{ data: { results: [{ quote: { symbol: "X", last_trade_price: "100" } }] } }, { data: { chains: [{ symbol: "X", expiration_dates: [E] }] } },
    { data: { instruments: inst, next: null } },
    { data: { results: inst.filter((i) => Number(i.strike_price) >= 95 && Number(i.strike_price) <= 105 && keep(i)).map((i) => ({ quote: { instrument_id: i.id, gamma: "0.01", open_interest: 100, implied_volatility: "0.3", updated_at: at } })) } }];
};
const build = (p: unknown[]) => assembleRhSnapshot({ symbol: "X", pages: p, now: NOW, expiries: [E], monthly: null });
const LADDER = Array.from({ length: 23 }, (_, i) => 94.5 + i * 0.5); // 94.5 … 105.5, step 0.5; band edges 95 / 105 are listed

test("followup: every quote updated_at in the future → first coverage reason, shown in the brief", () => {
  const snap = build(pages(LADDER, () => true, "2026-12-05T15:00:00Z"));
  assert.equal(snap.coverage.futureQuoteTimes, snap.counts.quotes);
  assert.match(snap.coverage.reasons[0]!, /^全部 \d+ 个报价的 updated_at 都在未来（检查时钟）/);
  assert.equal(snap.fetchedAt, NOW.toISOString(), "fetchedAt falls back to assembly time, never the future");
  const p = parseRhSnapshot(snap, NOW);
  const md = renderGexCompare([], [{ symbol: "X", status: "ok", fetchedAt: snap.fetchedAt, sets: rhGexSets(p, NOW), coverage: p.coverage }]).join("\n");
  assert.match(md, /⚠️ 覆盖不全：全部 \d+ 个报价的 updated_at 都在未来/);
  assert.match(md, /⚠️ 未来时间报价 \d+/);
  const some = build(pages(LADDER, () => true, "2026-12-04T14:58:00Z")).coverage;
  assert.equal(some.reasons.some((r) => r.includes("都在未来")), false, "normal times: no reason");
});

test("followup: listed strike with no quote in the middle of the ladder is reported (list capped)", () => {
  const c = build(pages(LADDER, (i) => !(i.type === "call" && [99, 100].includes(Number(i.strike_price))))).coverage;
  assert.deepEqual(c.reasons, [`${E} call 窗口中间 2 个行权价无报价：99、100`]);
  const many = build(pages(LADDER, (i) => i.type === "put" || [95, 105].includes(Number(i.strike_price)))).coverage;
  assert.deepEqual(many.reasons, [`${E} call 窗口中间 19 个行权价无报价：95.5、96、96.5、97、97.5、98、98.5、99 等 19 个`]);
});

test("followup: gap larger than the normal strike step inside the window is reported; spacing changes are not", () => {
  assert.deepEqual(ladderHoles([96, 96.5, 97, 99, 99.5, 100]), [97.5, 98, 98.5]);
  assert.deepEqual(ladderHoles([96, 97, 98, 99, 100, 105, 110, 115]), [], "$1 → $5 spacing change is legitimate");
  assert.deepEqual(ladderHoles([96, 97, 98]), []);
  const hole = LADDER.filter((k) => k < 99 || k > 101);
  const c = build(pages(hole)).coverage;
  assert.deepEqual(c.reasons, [`${E} call 行权价梯子中间缺档（未列出）：99、99.5、100、100.5、101`, `${E} put 行权价梯子中间缺档（未列出）：99、99.5、100、100.5、101`]);
  assert.deepEqual(build(pages(LADDER)).coverage.reasons, [], "full ladder: complete");
  const edgeSpacing = [94, 95.5, 96, 97, 98, 99, 100, 101, 102, 103, 104, 104.5, 107, 109.5, 112];
  assert.deepEqual(build(pages(edgeSpacing)).coverage.reasons, [], "spacing change at the window edge (… 104, 104.5 | 107, 109.5 …) is not a hole");
  assert.deepEqual(build(pages([94, 95.5, 96, 97, 98, 99, 100, 101, 102, 104.5, 105.5, 106, 107])).coverage.reasons.filter((r) => r.includes("缺档")).length, 2, "hole near the edge still caught");
});

test("followup: brief.ts no longer imports the unused GexOut type", () => {
  assert.doesNotMatch(readFileSync(new URL("../src/cli/brief.ts", import.meta.url), "utf8"), /\bGexOut\b/);
});
