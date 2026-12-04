// scripts/fast.sh: every test stops BEFORE fastPoll/alerts would touch the network (lock held or gate skip).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, killAll } from "./schedProc.ts";
import { holdLock } from "./lockHolder.ts";

const FAST = join(ROOT, "scripts/fast.sh");
const WED_1101 = "2026-12-02T16:01:00Z"; // Wed 11:01 ET, a trading day
const temps: string[] = [];
after(() => { killAll(); for (const d of temps) rmSync(d, { recursive: true, force: true }); });

function alpha(): string {
  const dir = mkdtempSync(join(tmpdir(), "alpha-fastsh-")); temps.push(dir);
  mkdirSync(join(dir, "data/run"), { recursive: true });
  return dir;
}
/** async (the lock holder must keep running while fast.sh waits) */
function fast(dir: string, now: string): Promise<{ code: number | null; log: string; ms: number }> {
  const env: NodeJS.ProcessEnv = { ...process.env, ALPHA_DIR: dir, ALPHA_GATE_NOW: now };
  delete env.ALPHA_JOURNAL_DIR;
  const t0 = Date.now();
  const p = spawn("bash", [FAST], { cwd: ROOT, env, stdio: "ignore" });
  return new Promise((res) => p.on("exit", (code) => res({ code, log: fastLog(dir), ms: Date.now() - t0 })));
}
const fastLog = (dir: string) => {
  const d = join(dir, "data/logs");
  return existsSync(d) ? readdirSync(d).filter((f) => f.startsWith("fast-")).map((f) => readFileSync(join(d, f), "utf8")).join("") : "";
};
const pollRan = (dir: string) => existsSync(join(dir, "data/run/fast-poll-state.json"));
const leftovers = (dir: string) => readdirSync(join(dir, "data/run")).filter((f) => f.startsWith("fast.out."));

test("fast.sh: data/.run.lock held (run.sh running) → SKIP, exit 0, fastPoll never ran", async () => {
  const dir = alpha();
  const h = await holdLock(join(dir, "data/.run.lock"), 30);
  try {
    const r = await fast(dir, WED_1101);
    assert.equal(r.code, 0, r.log);
    assert.match(r.log, /\[fast\] SKIP run\.sh holds data\/\.run\.lock/);
    assert.doesNotMatch(r.log, /done fast=/);
    assert.equal(pollRan(dir), false);
    assert.deepEqual(leftovers(dir), []);
  } finally { await h.release(); }
});

test("fast.sh: fast.lock held (previous tick or a run.sh job) → SKIP before the gate, exit 0", async () => {
  const dir = alpha();
  const h = await holdLock(join(dir, "data/run/fast.lock"), 30);
  try {
    const r = await fast(dir, WED_1101);
    assert.equal(r.code, 0, r.log);
    assert.match(r.log, /SKIP fast\.lock held \(previous fast tick or a run\.sh job\)/);
    assert.doesNotMatch(r.log, /gate/);
    assert.equal(pollRan(dir), false);
  } finally { await h.release(); }
});

test("fast.sh: Saturday and an NYSE holiday → SKIP gate, exit 0, nothing polled", async () => {
  for (const [now, why] of [["2026-12-05T16:01:00Z", /SKIP gate: SKIP 2026-12-05 is not an NYSE trading day/], ["2026-12-25T16:01:00Z", /SKIP gate: .*2026-12-25 .*Christmas/]] as const) {
    const dir = alpha();
    const r = await fast(dir, now);
    assert.equal(r.code, 0, r.log);
    assert.match(r.log, why);
    assert.equal(pollRan(dir), false);
    assert.deepEqual(leftovers(dir), []);
  }
});
