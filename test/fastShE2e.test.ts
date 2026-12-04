// scripts/fast.sh end to end with stub steps (ALPHA_TEST=1 + ALPHA_FAST_POLL_CMD / ALPHA_FAST_ALERTS_CMD): temp ALPHA_DIR, offline,
// the stubs only write marker files and append one row to <temp>/data/journal/alerts.jsonl.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, killAll, started } from "./schedProc.ts";
import { holdLock, lockFree } from "./lockHolder.ts";

const FAST = join(ROOT, "scripts/fast.sh");
const WED_1101 = "2026-12-02T16:01:00Z"; // Wed 11:01 ET, a trading day
const SAT_1101 = "2026-12-05T16:01:00Z";
const temps: string[] = [];
after(() => { killAll(); for (const d of temps) rmSync(d, { recursive: true, force: true }); });

// $1 = step name; records order + whether each lock is held by someone else (fast.sh) while the step runs
const LOCKS = 'for f in data/run/fast.lock data/.run.lock; do if flock -n "$f" true; then echo "$1 $f free"; else echo "$1 $f locked"; fi; done >>stub.locks';
const STUB = `#!/usr/bin/env bash
echo "$1" >>stub.order
${LOCKS}
[ -n "\${STUB_SLEEP:-}" ] && sleep "$STUB_SLEEP"
if [ "$1" = alerts ]; then printf '{"line":"stub alert","at":"%s"}\\n' "$(date -u +%FT%TZ)" >>"$2"; echo "stub: 1 new alert" >&2; fi
if [ "$1" = poll ]; then echo "[fast] stub polled"; exit "\${STUB_POLL_RC:-0}"; fi
`;

function alpha(): string {
  const dir = mkdtempSync(join(tmpdir(), "alpha-faste2e-")); temps.push(dir);
  mkdirSync(join(dir, "data/run"), { recursive: true });
  writeFileSync(join(dir, "stub.sh"), STUB, { mode: 0o755 });
  return dir;
}
interface Res { code: number | null; log: string }
function fast(dir: string, now: string, extra: NodeJS.ProcessEnv = {}, script = FAST): Promise<Res> {
  const env: NodeJS.ProcessEnv = {
    ...process.env, ALPHA_DIR: dir, ALPHA_GATE_NOW: now, ALPHA_TEST: "1",
    ALPHA_FAST_POLL_CMD: `bash "${dir}/stub.sh" poll`, ALPHA_FAST_ALERTS_CMD: `bash "${dir}/stub.sh" alerts "$1"`, ...extra,
  };
  delete env.ALPHA_JOURNAL_DIR;
  for (const [k, v] of Object.entries(extra)) if (v === undefined) delete env[k];
  const p = spawn("bash", [script], { cwd: ROOT, env, stdio: "ignore" });
  if (p.pid !== undefined) started.add(p.pid);
  return new Promise((res) => p.on("exit", (code) => res({ code, log: fastLog(dir) })));
}
const fastLog = (dir: string) => {
  const d = join(dir, "data/logs");
  return existsSync(d) ? readdirSync(d).filter((f) => f.startsWith("fast-")).map((f) => readFileSync(join(d, f), "utf8")).join("") : "";
};
const read = (dir: string, f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
const order = (dir: string) => read(dir, "stub.order").split("\n").filter(Boolean);
const jsonl = (dir: string) => read(dir, "data/journal/alerts.jsonl").split("\n").filter(Boolean);
const locksReleased = (dir: string) => lockFree(join(dir, "data/run/fast.lock")) && lockFree(join(dir, "data/.run.lock"));
const leftovers = (dir: string) => readdirSync(join(dir, "data/run")).filter((f) => f.startsWith("fast.out."));

test("fast.sh e2e: weekday in window → poll then alerts under both locks, row appended, done line, exit 0, locks released", async () => {
  const dir = alpha();
  const r = await fast(dir, WED_1101);
  assert.equal(r.code, 0, r.log);
  assert.deepEqual(order(dir), ["poll", "alerts"]);
  assert.deepEqual(read(dir, "stub.locks").split("\n").filter(Boolean), [
    "poll data/run/fast.lock locked", "poll data/.run.lock locked", "alerts data/run/fast.lock locked", "alerts data/.run.lock locked",
  ]);
  assert.match(r.log, /\[fast\] done fast=\d+ alerts=\d+ total=\d+$/m);
  assert.doesNotMatch(r.log, /FAILED|with failures/);
  assert.match(r.log, /    \| \[fast\] stub polled/);
  assert.match(r.log, /    \| stub: 1 new alert/);
  const rows = jsonl(dir);
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0]!).line, "stub alert");
  assert.ok(locksReleased(dir), "locks released after exit");
  assert.deepEqual(leftovers(dir), []);
});

test("fast.sh e2e: data/.run.lock held → SKIP, exit 0, stubs never ran", async () => {
  const dir = alpha();
  const h = await holdLock(join(dir, "data/.run.lock"), 30);
  try {
    const r = await fast(dir, WED_1101);
    assert.equal(r.code, 0, r.log);
    assert.match(r.log, /SKIP run\.sh holds data\/\.run\.lock/);
    assert.deepEqual(order(dir), []);
    assert.deepEqual(jsonl(dir), []);
  } finally { await h.release(); }
});

test("fast.sh e2e: fast.lock held → SKIP, exit 0, stubs never ran", async () => {
  const dir = alpha();
  const h = await holdLock(join(dir, "data/run/fast.lock"), 30);
  try {
    const r = await fast(dir, WED_1101);
    assert.equal(r.code, 0, r.log);
    assert.match(r.log, /SKIP fast\.lock held/);
    assert.deepEqual(order(dir), []);
  } finally { await h.release(); }
});

test("fast.sh e2e: failing poll → fastPoll FAILED, alerts still runs, exit 1, done … (with failures)", async () => {
  const dir = alpha();
  const r = await fast(dir, WED_1101, { STUB_POLL_RC: "1" });
  assert.equal(r.code, 1, r.log);
  assert.match(r.log, /fastPoll FAILED rc=1/);
  assert.doesNotMatch(r.log, /alerts FAILED/);
  assert.deepEqual(order(dir), ["poll", "alerts"]);
  assert.equal(jsonl(dir).length, 1);
  assert.match(r.log, /done fast=\d+ alerts=\d+ total=\d+ \(with failures\)$/m);
  assert.ok(locksReleased(dir));
});

test("fast.sh e2e: Saturday → SKIP gate, exit 0, stubs never ran", async () => {
  const dir = alpha();
  const r = await fast(dir, SAT_1101);
  assert.equal(r.code, 0, r.log);
  assert.match(r.log, /SKIP gate: /);
  assert.deepEqual(order(dir), []);
  assert.deepEqual(leftovers(dir), []);
});

test("fast.sh e2e: two ticks started together with a slow stub → exactly one runs the stubs, the other SKIPs", async () => {
  const dir = alpha();
  const [a, b] = await Promise.all([fast(dir, WED_1101, { STUB_SLEEP: "2" }), fast(dir, WED_1101, { STUB_SLEEP: "2" })]);
  assert.equal(a.code, 0, a.log); assert.equal(b.code, 0, b.log);
  assert.deepEqual(order(dir), ["poll", "alerts"]);
  assert.equal(jsonl(dir).length, 1);
  const log = fastLog(dir);
  assert.equal((log.match(/\[fast\] done fast=/g) ?? []).length, 1, log);
  assert.equal((log.match(/\[fast\] SKIP fast\.lock held/g) ?? []).length, 1, log);
  assert.ok(locksReleased(dir));
});

const IGNORED = /\[fast\] WARN ALPHA_FAST_POLL_CMD\/ALPHA_FAST_ALERTS_CMD ignored \(test-only; needs ALPHA_TEST=1\)/;

test("fast.sh e2e: overrides without ALPHA_TEST → WARN logged before the gate (Saturday SKIP), stubs never ran", async () => {
  const dir = alpha();
  const r = await fast(dir, SAT_1101, { ALPHA_TEST: undefined });
  assert.equal(r.code, 0, r.log);
  assert.match(r.log, IGNORED);
  assert.ok(r.log.search(IGNORED) < r.log.search(/SKIP gate: /), "WARN comes before the gate line");
  assert.deepEqual(order(dir), []);
});

test("fast.sh e2e: overrides without ALPHA_TEST → the normal node steps run instead (offline stand-ins), no stub marker", async () => {
  // a copy of fast.sh in a temp tree: $here/src/cli/{fastPoll,alerts}.ts are offline stand-ins that only write
  // markers, so "the normal node commands ran" is observable without network; the real gate is symlinked in.
  const tree = mkdtempSync(join(tmpdir(), "alpha-faste2e-tree-")); temps.push(tree);
  mkdirSync(join(tree, "scripts")); mkdirSync(join(tree, "src/cli"), { recursive: true });
  copyFileSync(FAST, join(tree, "scripts/fast.sh"));
  symlinkSync(join(ROOT, "scripts/schedule-gate.ts"), join(tree, "scripts/schedule-gate.ts"));
  writeFileSync(join(tree, "package.json"), '{"type":"module"}\n');
  const standIn = (name: string) => `import { appendFileSync } from "node:fs";\nappendFileSync("real.order", "${name} " + process.argv.slice(2).join(" ") + "\\n");\n`;
  writeFileSync(join(tree, "src/cli/fastPoll.ts"), standIn("fastPoll"));
  writeFileSync(join(tree, "src/cli/alerts.ts"), standIn("alerts"));
  const dir = alpha();
  const marker = join(dir, "override.marker");
  const r = await fast(dir, WED_1101, { ALPHA_TEST: undefined, ALPHA_FAST_POLL_CMD: `touch "${marker}"`, ALPHA_FAST_ALERTS_CMD: `touch "${marker}"` }, join(tree, "scripts/fast.sh"));
  assert.equal(r.code, 0, r.log);
  assert.match(r.log, IGNORED);
  assert.ok(!existsSync(marker), "override command must not run");
  assert.deepEqual(read(dir, "real.order").split("\n").filter(Boolean), ["fastPoll --truth", "alerts --jsonl data/journal/alerts.jsonl"]);
  assert.match(r.log, /\[fast\] done fast=\d+ alerts=\d+ total=\d+$/m);
  assert.ok(locksReleased(dir));
});

test("fast.sh e2e: ALPHA_TEST=1 → overrides honoured, no WARN", async () => {
  const dir = alpha(), r = await fast(dir, WED_1101);
  assert.doesNotMatch(r.log, IGNORED);
  assert.deepEqual(order(dir), ["poll", "alerts"]);
});
