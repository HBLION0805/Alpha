import { after, test } from "node:test";
import assert from "node:assert/strict";
import { alive, killAll, lockFree, startSched, statePid, tempAlpha, waitFor, sleep } from "./schedProc.ts";

const temps: Array<() => void> = [];
after(() => { killAll(); for (const c of temps) c(); });

test("scheduler: one instance per ALPHA_DIR, also while the holder is frozen (SIGSTOP)", async () => {
  const a = tempAlpha(); temps.push(a.cleanup);
  const first = startSched(a);
  await waitFor(() => statePid(a.dir) === first.pid, 5_000, "first scheduler state");

  const second = startSched(a);
  assert.equal(await second.exited, 0);
  assert.match(second.out(), /already running/);
  assert.ok(alive(first.pid), "first keeps running");

  process.kill(first.pid, "SIGSTOP");
  try {
    const third = startSched(a);
    assert.equal(await third.exited, 0);
    assert.match(third.out(), /already running/);
  } finally { process.kill(first.pid, "SIGCONT"); }
  process.kill(first.pid, "SIGTERM");
  assert.equal(await first.exited, 0);
  assert.equal(statePid(a.dir), undefined, "state file removed on SIGTERM");
  await waitFor(() => lockFree(a.dir), 3_000, "lock released");

  const fourth = startSched(a);
  await waitFor(() => statePid(a.dir) === fourth.pid, 5_000, "new scheduler state");
  await sleep(300);
  assert.ok(alive(fourth.pid));
  process.kill(fourth.pid, "SIGTERM"); await fourth.exited;
});

test("scheduler: two simultaneous starts → exactly one survives", async () => {
  const a = tempAlpha(); temps.push(a.cleanup);
  const procs = [startSched(a), startSched(a)];
  const loser = await Promise.race(procs.map((p) => p.exited.then(() => p)));
  assert.equal(await loser.exited, 0);
  assert.match(loser.out(), /already running/);
  const winner = procs.find((p) => p !== loser)!;
  await waitFor(() => statePid(a.dir) === winner.pid, 5_000, "winner state");
  await sleep(500);
  assert.ok(alive(winner.pid) && !alive(loser.pid));
  process.kill(winner.pid, "SIGTERM"); await winner.exited;
});
