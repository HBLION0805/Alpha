// Per-host fast-tick request budget: no single host gets more than 60 requests/hour from the fast tick (offline: only
// sources.yaml + src/ingest/fastPolicy.ts, no network). Table in docs/RUNTIME.md §11.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hostRates } from "../src/ingest/fastPolicy.ts";
import { TRUTH_API, TRUTH_MIRROR } from "../src/ingest/truthTrump.ts";
import { loadSources } from "../src/sources.ts";

const MAX_PER_HOST = 60;
/** the --truth step is not a sources.yaml row: mirror every 120 s (30/h); official API skipped for 30 min after a 403 (≈2/h) */
const TRUTH_EXTRA = [
  { id: "truth_mirror(--truth)", url: TRUTH_MIRROR, ratePerHour: 30 },
  { id: "truth_official(--truth)", url: TRUTH_API, ratePerHour: 2 },
];
const table = (rs: ReturnType<typeof hostRates>) => rs.map((r) => `${r.host.padEnd(28)} ${String(r.perHour).padStart(4)}/h  ${r.ids.join(" ")}`).join("\n");

test("hostRates: per-host sum of effectiveRatePerHour ≤ 60 over enabled sources + the Truth step", () => {
  const rs = hostRates([...loadSources(), ...TRUTH_EXTRA]);
  const over = rs.filter((r) => r.perHour > MAX_PER_HOST);
  assert.deepEqual(over.map((r) => r.host), [], `per-host fast-tick rate > ${MAX_PER_HOST}/h:\n${table(rs)}`);
  // hosts shared by two 120 s feeds sit exactly at the cap; www. is not merged
  const get = (h: string) => rs.find((r) => r.host === h);
  for (const h of ["feeds.bbci.co.uk", "search.cnbc.com", "moxie.foxbusiness.com", "feeds.a.dj.com"]) assert.equal(get(h)?.perHour, 60, `${h}\n${table(rs)}`);
  assert.equal(get("www.trumpstruth.org")?.perHour, 30);
  assert.equal(get("truthsocial.com")?.perHour, 2);
});

test("hostRates: skips disabled, alpaca and local-file sources; groups by hostname as is", () => {
  const rs = hostRates([
    { id: "a", url: "https://x.example/a" }, { id: "b", url: "https://x.example/b" }, { id: "c", url: "https://www.x.example/c" },
    { id: "slow", url: "https://x.example/s", ratePerHour: 10 }, { id: "off", url: "https://x.example/off", enabled: false },
    { id: "alp", kind: "alpaca", url: "https://x.example/alp" }, { id: "file", kind: "truthfile", url: "data/in/truth-trump.json" },
  ]);
  assert.deepEqual(rs, [{ host: "x.example", perHour: 70, ids: ["a", "b", "slow"] }, { host: "www.x.example", perHour: 30, ids: ["c"] }]);
});
