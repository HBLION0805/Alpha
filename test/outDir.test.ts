import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { migrateLegacyOutDir, outDir, outPath, writeAtomic, ensureOutMigrated, readOutPath, resetOutMigrationForTests, migratingTempPid, isPidLiveOrProtected } from "../src/storage/paths.ts";
const execFileAsync = promisify(execFile);

const REPO = new URL("..", import.meta.url).pathname;
const env0 = process.env.ALPHA_OUT_DIR, cwd0 = process.cwd();
let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "alpha-outdir-")); delete process.env.ALPHA_OUT_DIR; resetOutMigrationForTests(); });
afterEach(() => {
  try { chmodSync(join(root, "data"), 0o755); } catch { /* root may already be gone */ }
  process.chdir(cwd0); rmSync(root, { recursive: true, force: true });
  if (env0 == null) delete process.env.ALPHA_OUT_DIR; else process.env.ALPHA_OUT_DIR = env0;
});
const put = (p: string, s: string) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, s); };
const BRIEF = "briefs/2026-12-04_0730_premarket.md";
/** <root>/data/out with a nested archive brief + brief-latest.md */
const legacy = () => {
  put(join(root, "data/out", BRIEF), "# premarket 12-04\n"); put(join(root, "data/out/brief-latest.md"), "# latest\n");
  const old = new Date("2026-12-04T12:30:00Z"); utimesSync(join(root, "data/out", BRIEF), old, old);
};
const tree = (d: string): string[] => readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(d.length + 1)).sort();

/** Spawn a process, wait for it to exit, and return its pid — a pid that is actually dead (ESRCH). Never uses 1. */
const deadPid = (): number => {
  const r = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const pid = r.pid;
  if (pid == null || pid === 1) throw new Error(`could not obtain a dead pid (got ${pid})`);
  try { process.kill(pid, 0); throw new Error(`pid ${pid} still alive`); } catch (e) {
    if ((e as { code?: string }).code !== "ESRCH") throw e;
  }
  return pid;
};


describe("outDir", { concurrency: 1 }, () => {

test("outDir: default data/reports (ALPHA_OUT_DIR unset)", () => {
  assert.equal(outDir(), "data/reports");
  assert.equal(outPath("brief-latest.md"), "data/reports/brief-latest.md");
  assert.equal(outPath("briefs", "x.md"), "data/reports/briefs/x.md");
  process.env.ALPHA_OUT_DIR = ""; assert.equal(outDir(), "data/reports", "empty override = default");
});

test("outDir: ALPHA_OUT_DIR override wins (not data/reports, not data/out)", () => {
  process.env.ALPHA_OUT_DIR = "some/tmp/dir";
  assert.equal(outDir(), "some/tmp/dir"); assert.equal(outPath("brief-latest.md"), "some/tmp/dir/brief-latest.md");
});

test("outDir is a pure getter: never creates or copies anything", () => {
  legacy(); process.chdir(root);
  outDir(); outPath("brief-latest.md");
  assert.ok(!existsSync(join(root, "data/reports")));
});

test("migrateLegacyOutDir: copies data/out → data/reports once (recursive, timestamps kept, source left in place)", () => {
  legacy(); process.chdir(root);
  const r = migrateLegacyOutDir();
  assert.equal(r.copied, true); assert.equal(r.from, join(root, "data/out")); assert.equal(r.to, join(root, "data/reports"));
  const src = join(root, "data/out"), dst = join(root, "data/reports");
  assert.deepEqual(tree(dst), [BRIEF, "brief-latest.md"].sort());
  for (const f of tree(src)) assert.equal(readFileSync(join(dst, f), "utf8"), readFileSync(join(src, f), "utf8"), f);
  assert.equal(statSync(join(dst, BRIEF)).mtimeMs, statSync(join(src, BRIEF)).mtimeMs, "mtime preserved");
  assert.ok(existsSync(join(src, BRIEF)) && existsSync(join(src, "brief-latest.md")), "copy, not move");
  assert.ok(!readdirSync(join(root, "data")).some((n) => n.includes("migrating")), "no temp dir left behind");
  // second call: dest exists → no copy, dest unchanged even if the legacy copy changed meanwhile
  writeFileSync(join(src, "brief-latest.md"), "# changed in data/out\n");
  assert.deepEqual(migrateLegacyOutDir(), { copied: false });
  assert.equal(readFileSync(join(dst, "brief-latest.md"), "utf8"), "# latest\n");
});

test("migrateLegacyOutDir: explicit root works without chdir", () => {
  legacy();
  assert.equal(migrateLegacyOutDir(root).copied, true);
  assert.ok(existsSync(join(root, "data/reports", BRIEF)));
});

test("migrateLegacyOutDir: dest already exists (even empty) → no copy, never overwritten", () => {
  legacy(); mkdirSync(join(root, "data/reports"));
  assert.deepEqual(migrateLegacyOutDir(root), { copied: false });
  assert.deepEqual(readdirSync(join(root, "data/reports")), []);
  put(join(root, "data/reports/brief-latest.md"), "# new\n");
  assert.deepEqual(migrateLegacyOutDir(root), { copied: false });
  assert.equal(readFileSync(join(root, "data/reports/brief-latest.md"), "utf8"), "# new\n");
});

test("migrateLegacyOutDir: no data/out → no copy, nothing created", () => {
  assert.deepEqual(migrateLegacyOutDir(root), { copied: false });
  assert.ok(!existsSync(join(root, "data/reports")));
  put(join(root, "data/out"), "a file, not a dir"); // data/out as a plain file is not a legacy dir
  assert.deepEqual(migrateLegacyOutDir(root), { copied: false });
});

test("migrateLegacyOutDir: ALPHA_OUT_DIR set → never reaches into data/out", () => {
  legacy(); process.env.ALPHA_OUT_DIR = join(root, "custom");
  assert.deepEqual(migrateLegacyOutDir(root), { copied: false });
  assert.ok(!existsSync(join(root, "data/reports")) && !existsSync(join(root, "custom")));
});

test("scripts/migrate-out-dir.ts: copies in the cwd once and says so; then silent", () => {
  legacy();
  const env = { ...process.env }; delete env.ALPHA_OUT_DIR;
  const run = () => execFileSync(process.execPath, [join(REPO, "scripts/migrate-out-dir.ts")], { cwd: root, env, encoding: "utf8" });
  assert.match(run(), /\[out-dir\] copied .*data\/out → .*data\/reports \(legacy data\/out left in place\)/);
  assert.ok(existsSync(join(root, "data/reports", BRIEF)));
  assert.equal(run(), "");
});

test("no hard-coded data/out defaults left in CLIs / src / run.sh (use outPath / outDir / $OUT)", () => {
  const code = (p: string) => readFileSync(join(REPO, p), "utf8").replace(/^\s*(\*|\/\*\*|\/\/).*$/gm, "");
  const files = ["src/cli", "src/macro", "src/monitor", "src/options", "src/shadow", "src/flash", "src/storage"].flatMap((d) =>
    readdirSync(join(REPO, d)).filter((f) => f.endsWith(".ts")).map((f) => `${d}/${f}`));
  files.push("src/digest.ts");
  for (const f of files) {
    const src = code(f).replace(/export const LEGACY_OUT_DIR = "data\/out";/, "");
    assert.doesNotMatch(src, /["'`]data\/out\b/, f);
  }
  const sh = (p: string) => readFileSync(join(REPO, p), "utf8").split("\n").filter((l) => !/^\s*#/.test(l) && !/migrate-out-dir/.test(l)).join("\n");
  for (const f of ["scripts/run.sh", "scripts/job.sh", "scripts/restore.sh"]) assert.doesNotMatch(sh(f), /data\/out\b/, f);
  assert.match(sh("scripts/run.sh"), /OUT="\$\{ALPHA_OUT_DIR:-data\/reports\}"/);
});


test("migratingTempPid: only a positive integer suffix is a pid", () => {
  assert.equal(migratingTempPid("reports.migrating-123", "reports"), 123);
  assert.equal(migratingTempPid("reports.migrating-0", "reports"), null);
  assert.equal(migratingTempPid("reports.migrating-abc", "reports"), null);
  assert.equal(migratingTempPid("reports.migrating-12-3", "reports"), null);
  assert.equal(migratingTempPid("other.migrating-123", "reports"), null);
  const d = deadPid();
  assert.notEqual(d, 1);
  assert.equal(isPidLiveOrProtected(d), false);
  assert.equal(isPidLiveOrProtected(process.pid), true);
});

test("migrateLegacyOutDir: sweeps leftover temps of clearly dead pids, then copies", () => {
  legacy();
  const a = deadPid(), b = deadPid();
  assert.notEqual(a, 1); assert.notEqual(b, 1);
  const orphanDir = join(root, `data/reports.migrating-${a}`), orphanFile = join(root, `data/reports.migrating-${b}`);
  mkdirSync(join(orphanDir, "junk"), { recursive: true }); writeFileSync(join(orphanDir, "junk/x"), "stale");
  writeFileSync(orphanFile, "stale file");
  assert.equal(migrateLegacyOutDir(root).copied, true);
  const names = readdirSync(join(root, "data"));
  assert.ok(!names.some((n) => n.includes("migrating")), names.join(","));
  assert.ok(existsSync(join(root, "data/reports", BRIEF)));
});

test("migrateLegacyOutDir: sweeps leftover temps of a dead pid even when dest already exists (no copy)", () => {
  legacy(); mkdirSync(join(root, "data/reports"));
  const pid = deadPid(); assert.notEqual(pid, 1);
  const orphan = join(root, `data/reports.migrating-${pid}`);
  writeFileSync(orphan, "stale");
  assert.deepEqual(migrateLegacyOutDir(root), { copied: false });
  assert.ok(!existsSync(orphan));
  assert.deepEqual(readdirSync(join(root, "data/reports")), []);
});

test("migrateLegacyOutDir: concurrent callers — exactly one copy, dest complete, no temps left", async () => {
  legacy();
  const env = { ...process.env }; delete env.ALPHA_OUT_DIR;
  const src = `import { migrateLegacyOutDir } from ${JSON.stringify(join(REPO, "src/storage/paths.ts"))};
process.stdout.write(JSON.stringify(migrateLegacyOutDir(${JSON.stringify(root)})));`;
  const run = () => execFileAsync(process.execPath, ["--input-type=module", "-e", src], { cwd: root, env, encoding: "utf8" });
  const [a, b] = await Promise.all([run(), run()]);
  const ra = JSON.parse(a.stdout), rb = JSON.parse(b.stdout);
  assert.equal([ra.copied, rb.copied].filter(Boolean).length, 1, `${a.stdout} | ${b.stdout}`);
  assert.ok(existsSync(join(root, "data/reports", BRIEF)));
  assert.equal(readFileSync(join(root, "data/reports", BRIEF), "utf8"), "# premarket 12-04\n");
  assert.ok(existsSync(join(root, "data/out", BRIEF)), "source left in place");
  assert.ok(!readdirSync(join(root, "data")).some((n) => n.includes("migrating")));
});

test("writeAtomic: migrates leftover data/out once before creating dest", () => {
  legacy(); process.chdir(root);
  writeAtomic(outPath("fresh.md"), "new\n");
  assert.ok(existsSync(join(root, "data/reports", BRIEF)), "archive copied before the write");
  assert.equal(readFileSync(join(root, "data/reports/fresh.md"), "utf8"), "new\n");
  assert.ok(existsSync(join(root, "data/out", BRIEF)), "copy, not move");
});

test("writeAtomic / ensureOutMigrated: a failed migrate does not create dest, so a retry still copies", () => {
  legacy(); process.chdir(root);
  chmodSync(join(root, "data"), 0o555);
  resetOutMigrationForTests();
  assert.throws(() => writeAtomic(outPath("fresh.md"), "new\n"));
  chmodSync(join(root, "data"), 0o755);
  assert.ok(!existsSync(join(root, "data/reports")), "dest must stay absent after a failed migrate");
  resetOutMigrationForTests();
  writeAtomic(outPath("fresh.md"), "new\n");
  assert.ok(existsSync(join(root, "data/reports", BRIEF)) && existsSync(join(root, "data/reports/fresh.md")));
});

test("ensureOutMigrated is once per process (second call does not re-copy)", () => {
  legacy(); process.chdir(root);
  const first = ensureOutMigrated();
  assert.equal(first.copied, true);
  writeFileSync(join(root, "data/out/brief-latest.md"), "# changed\n");
  assert.deepEqual(ensureOutMigrated(), first, "cached first result; does not re-copy");
  assert.equal(readFileSync(join(root, "data/reports/brief-latest.md"), "utf8"), "# latest\n");
});

test("readOutPath: migrates then returns the dest path", () => {
  legacy(); process.chdir(root);
  const p = readOutPath(BRIEF);
  assert.equal(p, join("data/reports", BRIEF));
  assert.equal(readFileSync(p, "utf8"), "# premarket 12-04\n");
});

test("readOutPath: falls back to data/out when dest was never created (migrate failed)", () => {
  legacy(); process.chdir(root);
  chmodSync(join(root, "data"), 0o555);
  resetOutMigrationForTests();
  const p = readOutPath(BRIEF);
  chmodSync(join(root, "data"), 0o755);
  assert.equal(p, join("data/out", BRIEF));
  assert.ok(!existsSync(join(root, "data/reports")));
  assert.equal(readFileSync(p, "utf8"), "# premarket 12-04\n");
});

test("ensure-out-dir.sh: non-zero migrator with no dest does not mkdir; a retry still copies", () => {
  legacy();
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "scripts/ensure-out-dir.sh"), readFileSync(join(REPO, "scripts/ensure-out-dir.sh"), "utf8"));
  writeFileSync(join(root, "scripts/migrate-out-dir.ts"), "process.exit(1);\n");
  const env = { ...process.env }; delete env.ALPHA_OUT_DIR;
  const bash = (cmd: string) => execFileSync("bash", ["-c", cmd], { cwd: root, env, encoding: "utf8" });
  let failed = "";
  try { bash("set -uo pipefail; . scripts/ensure-out-dir.sh; ensure_out_dir ."); } catch (e) {
    const err = e as { stderr?: string; status?: number };
    failed = err.stderr ?? "";
    assert.equal(err.status, 1);
  }
  assert.match(failed, /legacy out-dir copy failed; not creating data\/reports/);
  assert.ok(!existsSync(join(root, "data/reports")), "shell must not create the dest after a failed migrate");
  // retry with the real migrator (lives in the repo; cwd is the temp root so the copy happens here)
  const out = bash(`set -uo pipefail; . scripts/ensure-out-dir.sh; ensure_out_dir ${JSON.stringify(REPO)}`);
  assert.match(out, /\[out-dir\] copied /);
  assert.ok(existsSync(join(root, "data/reports", BRIEF)));
  assert.ok(existsSync(join(root, "data/out", BRIEF)), "copy, not move");
});

test("ensure-out-dir.sh: failed migrator still mkdirs when dest exists or ALPHA_OUT_DIR is set", () => {
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "scripts/ensure-out-dir.sh"), readFileSync(join(REPO, "scripts/ensure-out-dir.sh"), "utf8"));
  writeFileSync(join(root, "scripts/migrate-out-dir.ts"), "process.exit(1);\n");
  mkdirSync(join(root, "data/reports"), { recursive: true });
  const env = { ...process.env }; delete env.ALPHA_OUT_DIR;
  execFileSync("bash", ["-c", "set -uo pipefail; . scripts/ensure-out-dir.sh; ensure_out_dir ."], { cwd: root, env, encoding: "utf8" });
  assert.ok(existsSync(join(root, "data/reports")));
  rmSync(join(root, "data/reports"), { recursive: true, force: true });
  execFileSync("bash", ["-c", "set -uo pipefail; . scripts/ensure-out-dir.sh; ensure_out_dir ."], { cwd: root, env: { ...env, ALPHA_OUT_DIR: "custom-out" }, encoding: "utf8" });
  assert.ok(existsSync(join(root, "custom-out")));
  assert.ok(!existsSync(join(root, "data/reports")));
});

test("run.sh / job.sh / restore.sh mkdir the default dest only through ensure_out_dir", () => {
  for (const f of ["scripts/run.sh", "scripts/job.sh", "scripts/restore.sh"]) {
    const sh = readFileSync(join(REPO, f), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
    assert.match(sh, /\. .*ensure-out-dir\.sh/, f);
    assert.match(sh, /ensure_out_dir /, f);
    assert.doesNotMatch(sh, /mkdir -p "\$\{ALPHA_OUT_DIR:-data\/reports\}"/, f);
    assert.doesNotMatch(sh, /mkdir -p "\$OUT"/, f);
  }
});

test("sweep: a live child's migrating temp survives a concurrent migrate", async () => {
  legacy();
  const script = join(root, "hold-temp.mjs");
  writeFileSync(script, [
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    `const tmp = join(${JSON.stringify(root)}, "data", "reports.migrating-" + process.pid);`,
    "mkdirSync(tmp, { recursive: true });",
    'writeFileSync(join(tmp, "held"), "live");',
    'process.stdout.write("ready");',
    "setInterval(() => {}, 1e6);",
  ].join("\n"));
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => {
      let err = "";
      child.stderr!.on("data", (b: Buffer) => { err += String(b); });
      const t = setTimeout(() => reject(new Error(`child did not start: ${err}`)), 8_000);
      child.stdout!.on("data", (b: Buffer) => { if (String(b).includes("ready")) { clearTimeout(t); resolve(); } });
      child.on("error", reject);
      child.on("exit", (c) => { clearTimeout(t); reject(new Error(`child exited early ${c}: ${err}`)); });
    });
    const pid = child.pid!;
    assert.notEqual(pid, 1);
    const liveTmp = join(root, "data", `reports.migrating-${pid}`);
    assert.ok(existsSync(join(liveTmp, "held")));
    assert.equal(migrateLegacyOutDir(root).copied, true);
    assert.ok(existsSync(join(liveTmp, "held")), "live pid temp must not be swept");
    assert.equal(readFileSync(join(liveTmp, "held"), "utf8"), "live");
    assert.ok(existsSync(join(root, "data/reports", BRIEF)));
  } finally {
    if (child.pid) try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ }
    await new Promise<void>((r) => { if (child.exitCode != null || child.signalCode) r(); else child.once("close", () => r()); });
  }
});

test("writeAtomic: a failed migrate does not block a journal write", () => {
  legacy(); process.chdir(root);
  chmodSync(join(root, "data"), 0o555);
  resetOutMigrationForTests();
  const jp = join(root, "journal/plans/x.json");
  writeAtomic(jp, "ok\n");
  assert.equal(readFileSync(jp, "utf8"), "ok\n");
  assert.ok(!existsSync(join(root, "data/reports")), "journal write must not mkdir or migrate the out dir");
  assert.throws(() => writeAtomic(outPath("fresh.md"), "new\n"), "out-dir writes still migrate and fail while data/ is not writable");
  chmodSync(join(root, "data"), 0o755);
});

test("brief.ts writes futures/macro/scenario state to outPath, not a legacy readOutPath", () => {
  const src = readFileSync(join(REPO, "src/cli/brief.ts"), "utf8");
  assert.match(src, /write\(outPath\("futures-front\.json"\)/);
  assert.match(src, /write\(outPath\("macro-latest\.json"\)/);
  assert.match(src, /write\(outPath\("scenarios-latest\.json"\)/);
  assert.doesNotMatch(src, /write\(futStatePath/);
  assert.doesNotMatch(src, /write\(prevMacroF/);
  assert.doesNotMatch(src, /write\(scPath/);
});

test("shadow.ts reads the default ledger and brief through readOutPath, writes the ledger to outPath", () => {
  const src = readFileSync(join(REPO, "src/cli/shadow.ts"), "utf8");
  assert.match(src, /readOutPath\("shadow", "ledger\.json"\)/);
  assert.match(src, /readOutPath\("brief-latest\.json"\)/);
  assert.match(src, /writeAtomic\(path,/);
  assert.match(src, /default: outPath\("shadow", "ledger\.json"\)/);
});

});
