import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { matches, nextFire, parseCrontab, wallClock } from "../scripts/lib/cron.ts";

const iso = (d: Date | null) => d?.toISOString() ?? null;
const ET = "America/New_York";

test("parse: fields, steps, ranges, dow 7=Sunday, CRON_TZ and env lines, command keeps spaces", () => {
  const ct = parseCrontab("CRON_TZ=America/New_York\nFOO=bar\n# c\n*/15 8-9 * * 1-5 bash scripts/job.sh x --flag\n0 20 * * 0,7 echo hi\n");
  assert.equal(ct.tz, ET); assert.deepEqual(ct.env, { FOO: "bar" }); assert.equal(ct.jobs.length, 2);
  assert.deepEqual([...ct.jobs[0]!.minute], [0, 15, 30, 45]); assert.deepEqual([...ct.jobs[0]!.hour], [8, 9]);
  assert.equal(ct.jobs[0]!.command, "bash scripts/job.sh x --flag"); assert.equal(ct.jobs[0]!.name, "x");
  assert.deepEqual([...ct.jobs[1]!.dow], [0]);
});

test("parse: rejects macros, short lines, out-of-range and bad steps", () => {
  for (const bad of ["@reboot echo", "1 2 3 4", "60 * * * * x", "* 24 * * * x", "*/0 * * * * x", "5-1 * * * * x", "* * * * 8 x"]) assert.throws(() => parseCrontab(bad), /crontab|field|range|step/, bad);
});

test("ET wall clock: 08:25 ET is 13:25Z in winter (EST) and 12:25Z in summer (EDT); weekdays only", () => {
  const j = parseCrontab("25 8 * * 1-5 x").jobs[0]!;
  assert.equal(matches(j, wallClock(new Date("2026-12-04T13:25:00Z"), ET)), true);
  assert.equal(matches(j, wallClock(new Date("2026-12-04T12:25:00Z"), ET)), false);
  assert.equal(matches(j, wallClock(new Date("2026-07-02T12:25:00Z"), ET)), true);
  assert.equal(matches(j, wallClock(new Date("2026-12-05T13:25:00Z"), ET)), false); // Saturday
});

test("nextFire across weekend and the March DST change (Fri 16:30 → Mon 07:30 stays 07:30 ET)", () => {
  const j = parseCrontab("30 7 * * 1-5 x").jobs[0]!;
  assert.equal(iso(nextFire(j, ET, new Date("2026-12-04T22:00:00Z"))), "2026-12-07T12:30:00.000Z");
  assert.equal(iso(nextFire(j, ET, new Date("2026-03-06T22:00:00Z"))), "2026-03-09T11:30:00.000Z"); // Mon 03-09 is EDT
  assert.equal(nextFire(parseCrontab("0 0 31 2 * x").jobs[0]!, ET, new Date("2026-01-01T00:00:00Z"), 60), null);
});

test("dom+dow both restricted → either may match (classic cron)", () => {
  const j = parseCrontab("0 12 1 * 5 x").jobs[0]!;
  assert.equal(matches(j, wallClock(new Date("2026-12-04T17:00:00Z"), ET)), true); // Friday the 4th
  assert.equal(matches(j, wallClock(new Date("2026-12-01T17:00:00Z"), ET)), true); // Tuesday the 1st
  assert.equal(matches(j, wallClock(new Date("2026-12-02T17:00:00Z"), ET)), false);
});

test("scripts/alpha.crontab parses and has every job the runtime needs, each with a job.sh name", () => {
  const ct = parseCrontab(readFileSync("scripts/alpha.crontab", "utf8"));
  assert.equal(ct.tz, ET);
  const names = new Set(ct.jobs.map((j) => j.name));
  for (const n of ["run-0730", "poll", "bars", "premarket", "flash-0830", "flash-0900", "intraday-1030", "intraday-1530", "close", "overnight"]) assert.ok(names.has(n), n);
  const at = (name: string) => ct.jobs.filter((j) => j.name === name).map((j) => iso(nextFire(j, ET, new Date("2026-12-03T05:00:00Z"))));
  assert.deepEqual(at("premarket"), ["2026-12-03T13:25:00.000Z"]);
  assert.deepEqual(at("overnight"), ["2026-12-04T01:00:00.000Z"]); // Thu 20:00 ET
  const overnight = ct.jobs.find((j) => j.name === "overnight")!;
  assert.equal(matches(overnight, wallClock(new Date("2026-12-05T01:00:00Z"), ET)), false); // Fri 20:00: not scheduled
  assert.equal(matches(overnight, wallClock(new Date("2026-12-07T01:00:00Z"), ET)), true); // Sun 20:00 ET
});

test("every crontab command calls scripts/job.sh (or scripts/fast.sh) through ${ALPHA_SRC:-.} (the runtime checkout may not contain scripts/)", () => {
  const ct = parseCrontab(readFileSync("scripts/alpha.crontab", "utf8"));
  for (const j of ct.jobs) assert.match(j.command, /^bash \$\{ALPHA_SRC:-\.\}\/scripts\/(job\.sh [a-z0-9-]+|fast\.sh)$/, j.command);
  assert.ok(existsSync("scripts/job.sh")); assert.ok(existsSync("scripts/fast.sh"));
});

test("job names: job.sh <name>, else scripts/<name>.sh basename, else line<N>", () => {
  const ct = parseCrontab("* * * * * bash x/scripts/job.sh poll\n* * * * * bash ${ALPHA_SRC:-.}/scripts/fast.sh\n* * * * * echo hi\n");
  assert.deepEqual(ct.jobs.map((j) => j.name), ["poll", "fast", "line3"]);
});

test("alpha.crontab fast tick: odd minutes 07:01–19:59 ET on weekdays, never in the same minute as run-0730/poll/close", () => {
  const ct = parseCrontab(readFileSync("scripts/alpha.crontab", "utf8"));
  const fast = ct.jobs.filter((j) => j.name === "fast");
  assert.equal(fast.length, 1);
  const at = (hm: string, day = "2026-12-03") => { // Thu, EST (UTC-5)
    const [h, m] = hm.split(":").map(Number) as [number, number];
    return matches(fast[0]!, wallClock(new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10), h + 5, m)), ET));
  };
  for (const hm of ["07:01", "07:03", "12:59", "19:59"]) assert.equal(at(hm), true, hm);
  for (const hm of ["06:59", "07:00", "08:30", "20:01"]) assert.equal(at(hm), false, hm);
  assert.equal(at("07:01", "2026-12-05"), false, "Saturday");
  assert.equal(at("12:59", "2026-12-06"), false, "Sunday");
  const runSh = ct.jobs.filter((j) => ["run-0730", "poll", "close"].includes(j.name));
  assert.ok(runSh.length >= 3);
  let fires = 0;
  for (let t = Date.parse("2026-11-30T05:00:00Z"); t < Date.parse("2026-12-07T05:00:00Z"); t += 60_000) { // Mon–Sun ET
    const w = wallClock(new Date(t), ET);
    if (!matches(fast[0]!, w)) continue;
    fires++;
    for (const j of runSh) assert.equal(matches(j, w), false, `${j.name} shares ${w.h}:${w.mi}`);
  }
  assert.equal(fires, 5 * 13 * 30);
});

test("DST spring gap: 02:xx ET on 2026-03-08 never exists, so a 02:30 Sunday job does not fire that day", () => {
  const j = parseCrontab("30 2 * * 0 x").jobs[0]!;
  const from = Math.floor(Date.parse("2026-03-08T06:00:00Z") / 60_000); // 01:00 EST
  const to = Math.floor(Date.parse("2026-03-08T08:00:00Z") / 60_000);   // 04:00 EDT
  const hits: string[] = [];
  for (let m = from; m <= to; m++) if (matches(j, wallClock(new Date(m * 60_000), ET))) hits.push(new Date(m * 60_000).toISOString());
  assert.deepEqual(hits, []);
  // next real 02:30 ET is the following Sunday, already in EDT
  assert.equal(iso(nextFire(j, ET, new Date("2026-03-08T06:59:00Z"))), "2026-03-15T06:30:00.000Z");
  const later = parseCrontab("30 3 * * 0 x").jobs[0]!;
  const hits3: string[] = [];
  for (let m = from; m <= to; m++) if (matches(later, wallClock(new Date(m * 60_000), ET))) hits3.push(new Date(m * 60_000).toISOString());
  assert.deepEqual(hits3, ["2026-03-08T07:30:00.000Z"]); // 03:30 EDT, once
});

test("DST fall repeat: 01:30 ET on 2026-11-01 occurs twice and a 01:30 Sunday job fires twice", () => {
  const j = parseCrontab("30 1 * * 0 x").jobs[0]!;
  const from = Math.floor(Date.parse("2026-11-01T04:00:00Z") / 60_000);
  const to = Math.floor(Date.parse("2026-11-01T08:00:00Z") / 60_000);
  const hits: string[] = [];
  for (let m = from; m <= to; m++) if (matches(j, wallClock(new Date(m * 60_000), ET))) hits.push(new Date(m * 60_000).toISOString());
  assert.deepEqual(hits, ["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]); // 01:30 EDT then 01:30 EST
});
