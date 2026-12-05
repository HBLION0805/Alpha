// scripts/job.sh ↔ scripts/fast.sh: run.sh jobs wait for data/run/fast.lock (bounded by ALPHA_FAST_WAIT_S), then run.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, killAll } from "./schedProc.ts";
import { holdLock, lockFree } from "./lockHolder.ts";

const JOB = join(ROOT, "scripts/job.sh");
const WED_1000 = "2026-12-02T15:00:00Z"; // Wed 10:00 ET (outside the paper.json backup window)
const temps: string[] = [];
after(() => { killAll(); for (const d of temps) rmSync(d, { recursive: true, force: true }); });

function alpha(): string {
  const dir = mkdtempSync(join(tmpdir(), "alpha-jobfast-")); temps.push(dir);
  mkdirSync(join(dir, "scripts")); mkdirSync(join(dir, "data/run"), { recursive: true });
  // the stub records when run.sh started (ms epoch)
  writeFileSync(join(dir, "scripts/run.sh"), "#!/usr/bin/env bash\ndate +%s%3N > data/stub-ran\necho stub ok\n");
  return dir;
}
function job(dir: string, extra: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; log: string; ms: number }> {
  const env: NodeJS.ProcessEnv = { ...process.env, ALPHA_DIR: dir, ALPHA_GATE_NOW: WED_1000, ALPHA_TEST_HM: "1000", ...extra };
  delete env.ALPHA_JOURNAL_DIR;
  const t0 = Date.now();
  const p = spawn("bash", [JOB, "poll"], { cwd: ROOT, env, stdio: "ignore" });
  return new Promise((res) => p.on("exit", (code) => res({ code, log: jobLog(dir), ms: Date.now() - t0 })));
}
const jobLog = (dir: string) => {
  const d = join(dir, "data/logs");
  return existsSync(d) ? readdirSync(d).filter((f) => f.startsWith("job-")).map((f) => readFileSync(join(d, f), "utf8")).join("") : "";
};

test("job.sh poll waits for a running fast tick (fast.lock held ~2 s), then runs run.sh and logs the wait", async () => {
  const dir = alpha();
  const lock = join(dir, "data/run/fast.lock");
  const h = await holdLock(lock, 2);
  const t0 = Date.now();
  const r = await job(dir);
  await h.exited;
  assert.equal(r.code, 0, r.log);
  assert.match(r.log, /waited \d+ ms for fast\.lock \(fast tick running\)/);
  assert.match(r.log, /done rc=0 attempts=1/);
  assert.ok(existsSync(join(dir, "data/stub-ran")), "run.sh stub ran");
  const ranAt = Number(readFileSync(join(dir, "data/stub-ran"), "utf8"));
  assert.ok(ranAt - t0 >= 1_500, `run.sh started only after the lock was released (${ranAt - t0} ms)`);
  assert.ok(lockFree(lock), "fast.lock released after job.sh exits");
});

test("job.sh: ALPHA_FAST_WAIT_S=1 and fast.lock held longer → warning logged, run.sh still runs", async () => {
  const dir = alpha();
  const h = await holdLock(join(dir, "data/run/fast.lock"), 30);
  try {
    const r = await job(dir, { ALPHA_FAST_WAIT_S: "1" });
    assert.equal(r.code, 0, r.log);
    assert.match(r.log, /fast\.lock still held after 1s; running run\.sh anyway/);
    assert.match(r.log, /done rc=0 attempts=1/);
    assert.ok(existsSync(join(dir, "data/stub-ran")), "run.sh stub ran");
    assert.ok(r.ms < 10_000, `${r.ms} ms`);
  } finally { await h.release(); }
});

test("job.sh: fast.lock free → runs at once, no wait line", async () => {
  const dir = alpha();
  const r = await job(dir);
  assert.equal(r.code, 0, r.log);
  assert.doesNotMatch(r.log, /fast\.lock/);
  assert.match(r.log, /done rc=0/);
});
