import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RESTORE, alive, killAll, schedulersFor, startProc, startSched, started, statePid, tempAlpha, waitFor } from "./schedProc.ts";

const temps: Array<() => void> = [];
after(() => { killAll(); for (const c of temps) c(); });

async function restore(a: { dir: string; crontab: string }, ...args: string[]): Promise<{ code: number | null; out: string }> {
  const p = startProc("bash", [RESTORE, ...args], { ...process.env, ALPHA_DIR: a.dir, ALPHA_CRONTAB: a.crontab, ALPHA_NOTIFIER: "0" } /* never a real notifier here (test/notifierSh.test.ts covers it) */);
  const code = await p.exited;
  return { code, out: p.out() };
}

test("restore.sh --stop never kills a pid that is not a scheduler (recycled pid in the state file)", async () => {
  const a = tempAlpha(); temps.push(a.cleanup);
  const decoy = startProc("sleep", ["300"]);
  writeFileSync(join(a.dir, "data/run/scheduler.json"), JSON.stringify({ pid: decoy.pid, startedAt: new Date().toISOString(), beat: new Date().toISOString() }));
  const r = await restore(a, "--stop");
  assert.match(r.out, new RegExp(`pid ${decoy.pid} is not a scheduler`));
  assert.ok(alive(decoy.pid), "decoy still alive");
  process.kill(decoy.pid, "SIGKILL"); await decoy.exited;
});

test("restore.sh --stop stops a real scheduler and says so only once it is gone", async () => {
  const a = tempAlpha(); temps.push(a.cleanup);
  const s = startSched(a);
  await waitFor(() => statePid(a.dir) === s.pid, 5_000, "scheduler state");
  const r = await restore(a, "--stop");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`scheduler pid ${s.pid} stopped`));
  assert.equal(await s.exited, 0);
  assert.equal(alive(s.pid), false);
});

test("restore.sh --ensure starts exactly one scheduler; a second --ensure reports it and starts nothing", async () => {
  const a = tempAlpha(); temps.push(a.cleanup);
  mkdirSync(join(a.dir, "node_modules")); // present → --ensure skips npm ci / bars rebuild
  const r1 = await restore(a, "--ensure");
  const pid = statePid(a.dir);
  for (const p of schedulersFor(a.dir)) started.add(p); // not our children (setsid): remember them for pid-only cleanup
  assert.equal(r1.code, 0, r1.out);
  assert.match(r1.out, /scheduler up \(pid \d+/);
  assert.ok(pid && alive(pid));
  assert.deepEqual(schedulersFor(a.dir), [pid]);

  const r2 = await restore(a, "--ensure");
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, new RegExp(`already running \\(pid ${pid}\\)`));
  assert.deepEqual(schedulersFor(a.dir), [pid]);

  const r3 = await restore(a, "--stop");
  assert.match(r3.out, /stopped/);
  await waitFor(() => !alive(pid), 3_000, "scheduler gone");
});

test("restore.sh --stop does not kill a scheduler whose --dir is a different ALPHA_DIR", async () => {
  const a = tempAlpha(); const b = tempAlpha(); temps.push(a.cleanup, b.cleanup);
  const s = startSched(a);
  await waitFor(() => statePid(a.dir) === s.pid, 5_000, "scheduler A state");
  writeFileSync(join(b.dir, "data/run/scheduler.json"), JSON.stringify({ pid: s.pid, startedAt: new Date().toISOString(), beat: new Date().toISOString() }));
  const r = await restore(b, "--stop");
  assert.match(r.out, new RegExp(`pid ${s.pid} is not a scheduler`));
  assert.ok(alive(s.pid), "scheduler for the other dir still alive");
  const r2 = await restore(a, "--stop");
  assert.match(r2.out, new RegExp(`scheduler pid ${s.pid} stopped`));
  await waitFor(() => !alive(s.pid), 3_000, "scheduler A gone");
});
