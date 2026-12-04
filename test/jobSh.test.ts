import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const JOB = join(REPO, "scripts/job.sh");
const BACKUP = /^paper\.json\.sched-\d{8}-\d{6}(?:-\d+)?$/;
const WED_1600 = "2026-12-02T21:00:00Z"; // Wed 16:00 ET, a trading day
const SAT = "2026-12-05T21:00:00Z";

const temps: string[] = [];
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

/** temp ALPHA_DIR with a run.sh stub (body = bash) and a fake paper ledger */
function alpha(stub: string, paper = '{"positions":[{"id":"p1","sym":"SPY"}]}\n'): string {
  const dir = mkdtempSync(join(tmpdir(), "alpha-jobsh-")); temps.push(dir);
  mkdirSync(join(dir, "scripts")); mkdirSync(join(dir, "data/journal"), { recursive: true });
  writeStub(dir, stub);
  writeFileSync(join(dir, "data/journal/paper.json"), paper);
  return dir;
}
const writeStub = (dir: string, body: string) => writeFileSync(join(dir, "scripts/run.sh"), `#!/usr/bin/env bash\n${body}\n`);

function job(dir: string, name = "poll", now = WED_1600, hm = "1600") {
  const env: NodeJS.ProcessEnv = { ...process.env, ALPHA_DIR: dir, ALPHA_GATE_NOW: now, ALPHA_TEST_HM: hm };
  delete env.ALPHA_JOURNAL_DIR;
  const r = spawnSync("bash", [JOB, name], { cwd: REPO, env, encoding: "utf8", timeout: 15_000 });
  return { code: r.status, log: jobLog(dir) };
}
const jobLog = (dir: string) => {
  const d = join(dir, "data/logs");
  return existsSync(d) ? readdirSync(d).filter((f) => f.startsWith("job-")).map((f) => readFileSync(join(d, f), "utf8")).join("") : "";
};
const backups = (dir: string) => { const d = join(dir, "data/journal-backups"); return existsSync(d) ? readdirSync(d).sort() : []; };
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const leftovers = (dir: string, name = "poll") => readdirSync(join(dir, "data/run")).filter((f) => f.startsWith(`${name}.out.`));

test("job.sh poll in the 15:45–17:00 window: backs up paper.json (name with seconds, same bytes), never changes it; unchanged → no new backup", () => {
  const dir = alpha('echo "[run] ok $(pwd)" > data/stub-ran; echo stub ok');
  const paper = join(dir, "data/journal/paper.json"), before = readFileSync(paper);
  const r1 = job(dir);
  assert.equal(r1.code, 0, r1.log);
  assert.match(r1.log, /done rc=0 attempts=1/);
  assert.ok(existsSync(join(dir, "data/stub-ran")), "stub ran");
  const b1 = backups(dir);
  assert.equal(b1.length, 1, b1.join(","));
  assert.match(b1[0]!, BACKUP);
  assert.deepEqual(readFileSync(join(dir, "data/journal-backups", b1[0]!)), before);
  assert.equal(sha(readFileSync(paper)), sha(before));
  assert.deepEqual(leftovers(dir), []);

  const r2 = job(dir);
  assert.equal(r2.code, 0, r2.log);
  assert.deepEqual(backups(dir), b1, "unchanged ledger → no new backup");
  assert.equal(sha(readFileSync(paper)), sha(before));
});

test("job.sh outside the backup window makes no backup", () => {
  const dir = alpha("echo stub ok");
  assert.equal(job(dir, "poll", "2026-12-02T15:00:00Z", "1000").code, 0);
  assert.deepEqual(backups(dir), []);
});

test("job.sh backup prune goes by NAME: old-dated backups with future mtimes are pruned, the new one stays, 20 kept", () => {
  const dir = alpha("echo stub ok", '{"v":2}\n');
  const bdir = join(dir, "data/journal-backups"); mkdirSync(bdir);
  const future = new Date(Date.now() + 365 * 86_400_000);
  const old: string[] = [];
  for (let i = 0; i < 20; i++) {
    const n = `paper.json.sched-202001${String(i + 1).padStart(2, "0")}-120000`; old.push(n);
    writeFileSync(join(bdir, n), `{"v":1,"i":${i}}\n`); utimesSync(join(bdir, n), future, future);
  }
  const r = job(dir);
  assert.equal(r.code, 0, r.log);
  const after = backups(dir);
  assert.equal(after.length, 20, after.join(","));
  assert.ok(!after.includes(old[0]!), "lexicographically oldest pruned");
  assert.ok(after.includes(old[1]!));
  const fresh = after.filter((f) => !old.includes(f));
  assert.equal(fresh.length, 1); assert.match(fresh[0]!, BACKUP);
  assert.equal(readFileSync(join(bdir, fresh[0]!), "utf8"), '{"v":2}\n');
  assert.deepEqual(readdirSync(bdir).filter((f) => f.startsWith(".")), [], "no backup temp file left");
});

test("job.sh: run.sh reporting 'previous run still active' is logged as SKIP, not done", () => {
  const dir = alpha('echo "[run] previous run still active; skipping" >&2; exit 0');
  const r = job(dir, "poll", WED_1600, "1000");
  assert.equal(r.code, 0, r.log);
  assert.match(r.log, /SKIP run\.sh: previous run still active/);
  assert.doesNotMatch(r.log, /done rc=0/);
  assert.deepEqual(leftovers(dir), []);
});

test("job.sh gate skip (Saturday) logs SKIP, exits 0 and never runs the command", () => {
  const dir = alpha("touch data/stub-ran");
  const r = job(dir, "poll", SAT);
  assert.equal(r.code, 0, r.log);
  assert.match(r.log, /SKIP .*not an NYSE trading day/);
  assert.equal(existsSync(join(dir, "data/stub-ran")), false);
  assert.deepEqual(backups(dir), []);
});

test("job.sh: a failing command → exit 1, FAILED logged, no temp output left in data/run", () => {
  const dir = alpha("echo boom; exit 1");
  const r = job(dir, "close", "2026-12-02T21:30:00Z", "1630");
  assert.equal(r.code, 1, r.log);
  assert.match(r.log, /FAILED rc=1 attempts=1/);
  assert.match(r.log, /\| boom/);
  assert.deepEqual(leftovers(dir, "close"), []);
});

test("job.sh: SIGTERM while the command runs stops it, exits 143 and removes the temp output", async () => {
  const { spawn } = await import("node:child_process");
  const dir = alpha("echo started > data/stub-started; sleep 30; touch data/stub-finished");
  const env: NodeJS.ProcessEnv = { ...process.env, ALPHA_DIR: dir, ALPHA_GATE_NOW: WED_1600, ALPHA_TEST_HM: "1000" };
  const p = spawn("bash", [JOB, "poll"], { cwd: REPO, env, stdio: "ignore" });
  const exited = new Promise<number | null>((res) => p.on("exit", (c) => res(c)));
  const t0 = Date.now();
  while (!existsSync(join(dir, "data/stub-started")) && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(join(dir, "data/stub-started")), "stub started");
  assert.equal(leftovers(dir).length, 1, "temp output exists while running");
  process.kill(p.pid!, "SIGTERM");
  assert.equal(await exited, 143);
  assert.ok(Date.now() - t0 < 10_000, "stopped promptly");
  assert.deepEqual(leftovers(dir), []);
  assert.match(jobLog(dir), /interrupted by SIGTERM/);
  assert.equal(existsSync(join(dir, "data/stub-finished")), false);
});
