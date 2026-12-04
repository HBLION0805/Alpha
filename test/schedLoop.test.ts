import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCrontab } from "../scripts/lib/cron.ts";
import { DEFAULT_GRACE_MIN, GRACE_MIN, due, graceFor, initLast, nextLast } from "../scripts/lib/schedLoop.ts";
import { ROTATE_BYTES, etDayNumber, pruneLogs } from "../scripts/lib/logs.ts";

const min = (iso: string) => Math.floor(Date.parse(iso) / 60_000);
// Fri 2026-12-04, EST (UTC-5): 08:25 ET = 13:25Z
const ct = parseCrontab("CRON_TZ=America/New_York\n25 8 * * 1-5 bash job.sh premarket\n*/2 8 * * 1-5 bash job.sh poll\n");
const names = (xs: Array<{ job: { name: string } }>) => xs.map((x) => x.job.name);

test("grace: 15 min for run-0730/poll/close/bars, 3 min for everything time-sensitive", () => {
  for (const j of ["run-0730", "poll", "close", "bars"]) assert.equal(graceFor(j), 15);
  for (const j of ["premarket", "intraday-1030", "flash-0830", "overnight", "lineX"]) assert.equal(graceFor(j), DEFAULT_GRACE_MIN);
  assert.equal(DEFAULT_GRACE_MIN, 3); assert.equal(GRACE_MIN.poll, 15);
});

test("due: normal single minute fires exactly the matching jobs, not late", () => {
  const r = due(ct, min("2026-12-04T13:24:00Z"), min("2026-12-04T13:25:00Z"));
  assert.deepEqual(names(r.fire), ["premarket"]); assert.equal(r.fire[0]!.late, 0); assert.deepEqual(r.skipped, []);
  const r2 = due(ct, min("2026-12-04T13:25:00Z"), min("2026-12-04T13:26:00Z"));
  assert.deepEqual(names(r2.fire), ["poll"]);
  assert.deepEqual(due(ct, min("2026-12-04T13:26:00Z"), min("2026-12-04T13:26:00Z")), { fire: [], skipped: [] }); // same minute: nothing
});

test("due: 11-minute stall → poll fires once at its most recent slot, premarket (grace 3) is skipped", () => {
  const cur = min("2026-12-04T13:31:00Z");
  const r = due(ct, min("2026-12-04T13:20:00Z"), cur);
  assert.deepEqual(names(r.fire), ["poll"]);
  assert.equal(r.fire[0]!.minute, min("2026-12-04T13:30:00Z")); assert.equal(r.fire[0]!.late, 1);
  assert.deepEqual(names(r.skipped), ["premarket"]); assert.equal(r.skipped[0]!.late, 6);
});

test("due: a slot exactly at the grace edge still fires; one minute later it is skipped", () => {
  const pre = parseCrontab("25 8 * * 1-5 bash job.sh premarket"), at = min("2026-12-04T13:25:00Z");
  assert.deepEqual(names(due(pre, at - 1, at + 3).fire), ["premarket"]);
  assert.deepEqual(names(due(pre, at - 1, at + 4).skipped), ["premarket"]);
});

test("due: an absurdly old `last` scans at most 24 h", () => {
  const cur = min("2026-12-04T13:31:00Z");
  const r = due(ct, 0, cur);
  assert.ok(r.skipped.every((s) => cur - s.minute < 24 * 60));
  assert.equal(r.skipped.filter((s) => s.job.name === "premarket").length, 1); // Thu 08:25 is 24 h 06 m back: not scanned
});

test("nextLast: clock back resets to cur-1 and reports the step; forward/equal leave last alone", () => {
  assert.deepEqual(nextLast(1000, 990), { last: 989, backBy: 10 });
  assert.deepEqual(nextLast(1000, 1000), { last: 1000, backBy: 0 });
  assert.deepEqual(nextLast(1000, 1300), { last: 1000, backBy: 0 }); // forward jump: due() + grace decide what runs
  const after = nextLast(min("2026-12-04T13:40:00Z"), min("2026-12-04T13:25:00Z"));
  assert.equal(after.backBy, 15);
  assert.deepEqual(names(due(ct, after.last, min("2026-12-04T13:25:00Z")).fire), ["premarket"]); // processing continues
});

test("initLast: persisted minute ≤ cur is resumed; garbage, empty or future values fall back to cur", () => {
  assert.equal(initLast("990\n", 1000), 990);
  assert.equal(initLast("1000", 1000), 1000);
  for (const bad of [undefined, "", "abc", "12.5", "-3", "1001"]) assert.equal(initLast(bad, 1000), 1000, String(bad));
});

test("pruneLogs: deletes old dated scheduler/job logs by name, rotates big .out files, leaves the rest", () => {
  const d = mkdtempSync(join(tmpdir(), "alpha-logs-"));
  try {
    const files = ["scheduler-20261001.log", "job-20261103.log", "scheduler-20261120.log", "job-20261204.log", "run-20200101.log", "notes.txt", "scheduler-jobs.out"];
    for (const f of files) writeFileSync(join(d, f), "x\n");
    writeFileSync(join(d, "scheduler-daemon.out"), Buffer.alloc(ROTATE_BYTES + 1, 97));
    writeFileSync(join(d, "scheduler-daemon.out.1"), "old rotation");
    const done = pruneLogs(d, Date.parse("2026-12-04T15:00:00Z"));
    for (const gone of ["scheduler-20261001.log", "job-20261103.log"]) assert.equal(existsSync(join(d, gone)), false, gone);
    for (const kept of ["scheduler-20261120.log", "job-20261204.log", "run-20200101.log", "notes.txt", "scheduler-jobs.out"]) assert.equal(existsSync(join(d, kept)), true, kept);
    assert.equal(statSync(join(d, "scheduler-daemon.out")).size, 0);
    assert.equal(statSync(join(d, "scheduler-daemon.out.1")).size, ROTATE_BYTES + 1);
    assert.equal(readFileSync(join(d, "scheduler-jobs.out"), "utf8"), "x\n");
    assert.equal(done.length, 3);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("pruneLogs retention uses the ET calendar date, not UTC (22:00 ET is still that ET day)", () => {
  // 2026-12-05T04:30:00Z is 2026-12-04 23:30 ET. UTC day is Dec 5, so a UTC clock would treat Nov 4 as 31 days old.
  assert.equal(etDayNumber(Date.parse("2026-12-05T04:30:00Z")), Date.UTC(2026, 11, 4) / 86_400_000);
  assert.equal(etDayNumber(Date.parse("2026-12-04T15:00:00Z")), Date.UTC(2026, 11, 4) / 86_400_000);
  const d = mkdtempSync(join(tmpdir(), "alpha-logs-et-"));
  try {
    writeFileSync(join(d, "job-20261104.log"), "edge"); // exactly 30 ET days before Dec 4 → keep
    writeFileSync(join(d, "scheduler-20261103.log"), "old"); // 31 ET days → delete
    writeFileSync(join(d, "job-20261204.log"), "today");
    const done = pruneLogs(d, Date.parse("2026-12-05T04:30:00Z"));
    assert.equal(existsSync(join(d, "job-20261104.log")), true);
    assert.equal(existsSync(join(d, "scheduler-20261103.log")), false);
    assert.equal(existsSync(join(d, "job-20261204.log")), true);
    assert.deepEqual(done, ["deleted scheduler-20261103.log"]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
