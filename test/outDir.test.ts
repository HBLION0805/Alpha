import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { migrateLegacyOutDir, outDir, outPath } from "../src/storage/paths.ts";

const REPO = new URL("..", import.meta.url).pathname;
const env0 = process.env.ALPHA_OUT_DIR, cwd0 = process.cwd();
let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "alpha-outdir-")); delete process.env.ALPHA_OUT_DIR; });
afterEach(() => {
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
  const files = ["src/cli", "src/macro", "src/monitor", "src/options", "src/shadow", "src/flash"].flatMap((d) =>
    readdirSync(join(REPO, d)).filter((f) => f.endsWith(".ts")).map((f) => `${d}/${f}`));
  for (const f of files) assert.doesNotMatch(code(f), /["'`]data\/out\b/, f);
  const sh = (p: string) => readFileSync(join(REPO, p), "utf8").split("\n").filter((l) => !/^\s*#/.test(l) && !/migrate-out-dir/.test(l)).join("\n");
  for (const f of ["scripts/run.sh", "scripts/job.sh", "scripts/restore.sh"]) assert.doesNotMatch(sh(f), /data\/out\b/, f);
  assert.match(sh("scripts/run.sh"), /OUT="\$\{ALPHA_OUT_DIR:-data\/reports\}"/);
});
