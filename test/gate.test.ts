import { test } from "node:test";
import assert from "node:assert/strict";
import { gate, releases0830 } from "../scripts/lib/gate.ts";

const at = (iso: string) => new Date(iso);

test("gate: NFP Friday 2026-12-04 → flash runs (08:30 release in the calendar), claims Thursday too, a release-free Monday skips", () => {
  assert.equal(gate("flash-0830", at("2026-12-04T13:30:00Z")).run, true);
  assert.match(gate("flash-0900", at("2026-12-04T14:00:00Z")).reason, /NFP/);
  assert.equal(gate("flash-0830", at("2026-12-10T13:30:00Z")).run, true); // Thursday: weekly claims
  const mon = gate("flash-0830", at("2026-12-07T13:30:00Z")); assert.equal(mon.run, false); assert.match(mon.reason, /no 08:30/);
  assert.ok(releases0830("2026-12-04")!.some((e) => e.kind === "NFP"));
});

test("gate: holidays and weekends skip every day-job; Thanksgiving 2026-11-26 and Christmas", () => {
  for (const job of ["run-0730", "poll", "bars", "premarket", "intraday-1030", "close", "flash-0830"]) {
    assert.equal(gate(job, at("2026-11-26T13:00:00Z")).run, false, job);
    assert.equal(gate(job, at("2026-12-25T13:00:00Z")).run, false, job);
    assert.equal(gate(job, at("2026-12-05T15:00:00Z")).run, false, job); // Saturday
  }
  assert.equal(gate("premarket", at("2026-12-04T13:25:00Z")).run, true);
});

test("gate: early close (Fri 2026-11-27, 12-24) skips intraday-1530 but keeps 10:30 and close", () => {
  assert.equal(gate("intraday-1530", at("2026-11-27T20:30:00Z")).run, false);
  assert.equal(gate("intraday-1030", at("2026-11-27T15:30:00Z")).run, true);
  assert.equal(gate("close", at("2026-11-27T21:30:00Z")).run, true);
  assert.equal(gate("intraday-1530", at("2026-12-03T20:30:00Z")).run, true);
});

test("gate: overnight runs Sun–Thu evenings when the next day trades; skips Thu before a holiday-Friday, Fri and Sat", () => {
  assert.equal(gate("overnight", at("2026-12-07T01:00:00Z")).run, true);  // Sun 12-06 20:00 ET
  assert.equal(gate("overnight", at("2026-12-04T01:00:00Z")).run, true);  // Thu 12-03 20:00 ET
  assert.equal(gate("overnight", at("2026-12-05T01:00:00Z")).run, false); // Fri 12-04 20:00 ET
  assert.equal(gate("overnight", at("2026-12-06T01:00:00Z")).run, false); // Sat 12-05 20:00 ET
  assert.equal(gate("overnight", at("2026-12-25T01:00:00Z")).run, false); // Thu 12-24 20:00 ET; Fri 12-25 is a holiday
});

test("gate: unknown job never runs", () => { assert.equal(gate("rm-rf", new Date()).run, false); });
