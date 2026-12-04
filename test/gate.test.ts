import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

test("gate 2027: holidays (New Year, Juneteenth observed, Thanksgiving, Christmas observed) skip; early close; normal Monday runs", () => {
  const ny = gate("premarket", at("2027-01-01T13:25:00Z")); // Fri
  assert.equal(ny.run, false); assert.match(ny.reason, /not an NYSE trading day/);
  assert.equal(gate("premarket", at("2027-06-18T12:25:00Z")).run, false); // Fri, Juneteenth observed (EDT)
  assert.equal(gate("poll", at("2027-11-25T14:00:00Z")).run, false);      // Thanksgiving
  assert.equal(gate("intraday-1530", at("2027-11-26T20:30:00Z")).run, false); // Black Friday 13:00 close
  assert.match(gate("intraday-1530", at("2027-11-26T20:30:00Z")).reason, /early close/);
  assert.equal(gate("intraday-1030", at("2027-11-26T15:30:00Z")).run, true);
  assert.equal(gate("close", at("2027-12-24T21:30:00Z")).run, false);     // Christmas observed (Fri)
  assert.equal(gate("overnight", at("2027-12-24T01:00:00Z")).run, false); // Thu 12-23 20:00 ET; next day is the holiday
  assert.match(gate("overnight", at("2027-12-24T01:00:00Z")).reason, /2027-12-24 is not a trading day/);
  const mon = gate("run-0730", at("2027-03-08T12:30:00Z")); // Mon 07:30 ET
  assert.equal(mon.run, true); assert.match(mon.reason, /trading day 2027-03-08/);
});

test("gate: missing or corrupt release calendar → flash runs anyway (never skip on doubt)", () => {
  const root = mkdtempSync(join(tmpdir(), "alpha-gate-"));
  try {
    const now = at("2027-03-09T13:30:00Z"); // Tue 08:30 ET
    const missing = gate("flash-0830", now, root);
    assert.equal(missing.run, true); assert.match(missing.reason, /unreadable/);
    mkdirSync(join(root, "calendar"));
    writeFileSync(join(root, "calendar/releases-2027.json"), "{ not json");
    assert.equal(releases0830("2027-03-09", root), null);
    const corrupt = gate("flash-0830", now, root);
    assert.equal(corrupt.run, true); assert.match(corrupt.reason, /unreadable/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("schedule-gate.ts CLI: --now exit codes 0 = RUN, 3 = SKIP, 2 = unknown job", () => {
  const cli = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "scripts/schedule-gate.ts");
  const run = (...a: string[]) => spawnSync(process.execPath, [cli, ...a], { encoding: "utf8", timeout: 10_000 });
  const r = run("poll", "--now", "2026-12-02T21:00:00Z");
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /^RUN /);
  const s = run("poll", "--now", "2026-12-05T21:00:00Z");
  assert.equal(s.status, 3, s.stderr); assert.match(s.stdout, /^SKIP .*2026-12-05/);
  const u = run("nope", "--now", "2026-12-02T21:00:00Z");
  assert.equal(u.status, 2, u.stderr); assert.match(u.stdout, /unknown job/);
});
