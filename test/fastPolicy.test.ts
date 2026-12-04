import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKOFF_CAP_S, DUE_SLACK_MS, dueSources, effectiveRatePerHour, minIntervalS, nextState, SLOW_SOURCES } from "../src/ingest/fastPolicy.ts";
import { runFastPoll, truthOutcome } from "../src/cli/fastPoll.ts";
import { fetchTruth } from "../src/ingest/truthTrump.ts";
import { loadSources } from "../src/sources.ts";
import type { Source } from "../src/types.ts";
import type { PollRow } from "../src/ingest/pollOne.ts";

const temps: string[] = [];
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
const src = (id: string, kind?: Source["kind"]): Source => ({ id, name: id, stance: "center", tier: 2, url: "x", enabled: true, ...(kind ? { kind } : {}) });

test("minIntervalS: 120 s for RSS/sitemap and local files, 300 s for the slow list; every slow id exists in sources.yaml", () => {
  assert.equal(minIntervalS(src("cnn_sitemap")), 120);
  assert.equal(minIntervalS(src("trump_x", "xfile")), 120);
  assert.equal(minIntervalS(src("trump_truth", "truthfile")), 120);
  for (const id of SLOW_SOURCES) assert.equal(minIntervalS(src(id)), 300);
  const ids = new Set(loadSources().map((s) => s.id));
  for (const id of SLOW_SOURCES) assert.ok(ids.has(id), id);
});

test("nextState: ok resets; failures double from minInterval×2 and cap at 30 min", () => {
  const now = 1_000_000;
  let s = nextState(undefined, 120, 200, now);
  assert.deepEqual(s, { nextAt: now + 120_000, failStreak: 0, lastStatus: "200" });
  assert.equal(nextState(s, 120, "304", now).failStreak, 0);
  const waits: number[] = [];
  for (const st of [403, 429, 503, "timeout", "error", 500]) { s = nextState(s, 120, st, now); waits.push((s.nextAt - now) / 1000); }
  assert.deepEqual(waits, [240, 480, 960, 1800, 1800, 1800]);
  assert.equal(s.failStreak, 6); assert.equal(s.lastStatus, "500");
  assert.equal(nextState(s, 120, 200, now).failStreak, 0);
  assert.equal((nextState(undefined, 300, 403, now).nextAt - now) / 1000, 600);
  assert.equal(BACKOFF_CAP_S, 1800);
});

test("dueSources: never-polled and elapsed (with tick-jitter slack) are due; alpaca excluded; effective rate", () => {
  const now = 10_000_000;
  const ss = [src("a"), src("b"), src("c"), src("alpaca_benzinga", "alpaca"), src("d")];
  const st = { a: { nextAt: now + 60_000, failStreak: 0, lastStatus: "200" }, b: { nextAt: now - 1, failStreak: 0, lastStatus: "200" }, c: { nextAt: now + DUE_SLACK_MS - 1, failStreak: 0, lastStatus: "200" } };
  assert.deepEqual(dueSources(ss, st, now).map((s) => s.id), ["b", "c", "d"]);
  assert.equal(effectiveRatePerHour(src("cnn_sitemap")), 30);
  assert.equal(effectiveRatePerHour(src("bea")), 10); // 300 s rounds up to 3 ticks = 6 min
  assert.equal(effectiveRatePerHour(src("alpaca_benzinga", "alpaca")), 0);
});

test("runFastPoll: polls only due sources, one summary line, state saved atomically, failures back off, exit-safe", async () => {
  const d = mkdtempSync(join(tmpdir(), "alpha-fast-")); temps.push(d);
  const statePath = join(d, "run/fast-poll-state.json");
  let now = 5_000_000;
  const status: Record<string, PollRow["status"]> = { r1: 200, r2: "304", bea: 403, x: "timeout" };
  const polled: string[] = [];
  const poll = async (s: Source): Promise<PollRow> => { polled.push(s.id); if (s.id === "boom") throw new Error("kaput"); return { id: s.id, status: status[s.id] ?? 200, items: 1, inserted: s.id === "r1" ? 2 : 0, ms: 5, error: "" }; };
  const sources = [src("r1"), src("r2"), src("bea"), src("x"), src("alpaca_benzinga", "alpaca"), { ...src("off"), enabled: false }, src("boom")];
  const line = await runFastPoll({ sources, poll, statePath, now: () => now });
  assert.deepEqual(polled.sort(), ["bea", "boom", "r1", "r2", "x"]);
  assert.match(line, /^\[fast\] polled 5\/5 due · inserted 2 · 304 1 · err 3 \(bea:403, x:timeout, boom:error\) · \d+ ms$/);
  const st = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(st.sources.bea.nextAt, now + 600_000); assert.equal(st.sources.r1.nextAt, now + 120_000);
  assert.deepEqual(readdirSync(join(d, "run")).filter((f) => f.endsWith(".tmp")), []);
  polled.length = 0; now += 120_000;
  await runFastPoll({ sources, poll, statePath, now: () => now });
  assert.deepEqual(polled.sort(), ["r1", "r2"]);
  writeFileSync(statePath, "{corrupt");
  polled.length = 0;
  await runFastPoll({ sources, poll, statePath, now: () => now });
  assert.equal(polled.length, 5, "corrupt state → everything due");
});

test("truth step: runs before polling, honors its 120 s interval, official 403 → mirror only for 30 min, mirror 429 backs off", async () => {
  const d = mkdtempSync(join(tmpdir(), "alpha-fastt-")); temps.push(d);
  const statePath = join(d, "s.json"), order: string[] = [], calls: boolean[] = [];
  let now = 1_000_000, mirror = 200;
  const urls: string[] = [];
  const fetcher = async (url: string) => { urls.push(url); if (/truthsocial\.com/.test(url)) return { status: 403, body: "Just a moment..." }; return mirror === 200 ? { status: 200, body: `<rss><item><truth:originalId>1</truth:originalId><pubDate>Fri, 04 Dec 2026 15:00:00 GMT</pubDate><description>Hi</description></item></rss>` } : { status: mirror, body: "" }; };
  const truthFetch = async (o: { skipOfficial: boolean }) => { order.push("truth"); calls.push(o.skipOfficial); return { truth: await fetchTruth({ fetcher, skipOfficial: o.skipOfficial }) }; };
  const poll = async (s: Source): Promise<PollRow> => { order.push(s.id); return { id: s.id, status: 200, items: 0, inserted: 0, ms: 1, error: "" }; };
  const run = () => runFastPoll({ sources: [src("trump_truth", "truthfile")], poll, truthFetch, statePath, now: () => now });
  assert.match(await run(), /truth mirror 1$/);
  assert.deepEqual(order, ["truth", "trump_truth"]);
  assert.deepEqual(calls, [false]); assert.equal(urls.length, 2);
  now += 60_000; assert.match(await run(), /truth not due/);
  now += 60_000; mirror = 429; urls.length = 0;
  assert.match(await run(), /truth fail 429 \(official skipped\)/);
  assert.deepEqual(calls, [false, true]); assert.equal(urls.length, 1, "official API not called while skipped");
  const st = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(st.truth.nextAt, now + 240_000); assert.equal(st.officialSkipUntil, 1_000_000 + 30 * 60_000);
  now += 30 * 60_000; mirror = 200;
  await run(); assert.equal(calls.at(-1), false, "official retried after 30 min");
  assert.equal(truthOutcome({ sources: {} }, { via: "official", errors: [] }, 0, false).status, "200");
});

test("fetchTruth without skipOfficial is unchanged (official first)", async () => {
  const urls: string[] = [];
  const r = await fetchTruth({ fetcher: async (u) => { urls.push(u); return { status: 500, body: "" }; } });
  assert.equal(r.via, "none"); assert.equal(urls.length, 2); assert.match(r.errors[0]!, /^official: HTTP 500/);
});
