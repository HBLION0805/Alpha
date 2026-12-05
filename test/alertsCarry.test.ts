/** src/cli/alerts.ts --out carry-over of rows fast ticks appended (src/alertsCarry.ts) + failing-push line. Offline: temp cwd, empty SQLite. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MARKER_FILE } from "../src/alertsCarry.ts";

const CLI = resolve("src/cli/alerts.ts");

function setup() {
  const root = mkdtempSync(join(tmpdir(), "alpha-carry-"));
  const env = { ...process.env, ALPHA_OUT_DIR: join(root, "reports"), ALPHA_JOURNAL_DIR: join(root, "journal"), ALPHA_DB: join(root, "a.sqlite"), ALPHA_TELEGRAM_STATUS: join(root, "run", "telegram-status.json") };
  const jsonl = join(root, "journal", "alerts.jsonl"), out = join(root, "reports", "alerts-latest.md"), marker = join(root, "journal", MARKER_FILE);
  mkdirSync(join(root, "journal"), { recursive: true });
  const run = (...extra: string[]) => {
    const r = spawnSync(process.execPath, [CLI, "--out", out, "--jsonl", jsonl, ...extra], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    assert.equal(r.status, 0, r.stderr);
    return { stdout: r.stdout, stderr: r.stderr, md: existsSync(out) ? readFileSync(out, "utf8") : "" };
  };
  return { root, env, jsonl, out, marker, run };
}
const row = (headline: string, at = new Date().toISOString()) => JSON.stringify({ at, score: 77, headline, topics: ["fed"], watch: ["SPY"], sources: ["Reuters"], stances: [], firstSeen: at, lastSeen: at, escalation: false, links: [{ source: "Reuters", title: headline, url: "https://ex.com/a" }] }) + "\n";
const marker = (p: string) => JSON.parse(readFileSync(p, "utf8")) as { byteOffset: number; lineCount: number };

test("carry: first run (no marker) carries nothing; marker starts at EOF", () => {
  const t = setup();
  appendFileSync(t.jsonl, row("Old history row"));
  const r = t.run();
  assert.doesNotMatch(r.md, /Old history row/);
  assert.match(r.stderr, /0 new \+ 0 carried from fast ticks/);
  assert.equal(marker(t.marker).byteOffset, statSync(t.jsonl).size);
});

test("carry: a fast-tick row is rendered once, then the marker has moved past it", () => {
  const t = setup();
  appendFileSync(t.jsonl, row("Old history row"));
  t.run();
  appendFileSync(t.jsonl, row("Fast tick: Fed surprise cut"));
  const r = t.run();
  assert.match(r.md, /Fast tick: Fed surprise cut/);
  assert.doesNotMatch(r.md, /Old history row/);
  assert.match(r.stdout, /Fast tick: Fed surprise cut/);
  assert.match(r.stderr, /0 new \+ 1 carried from fast ticks/);
  assert.deepEqual([marker(t.marker).byteOffset, marker(t.marker).lineCount], [statSync(t.jsonl).size, 2]);
  const r2 = t.run();
  assert.doesNotMatch(r2.md, /Fast tick/);
  assert.match(r2.stderr, /0 carried/);
});

test("carry: json format includes carried rows and count; malformed/duplicate/too-old rows skipped", () => {
  const t = setup();
  t.run();
  const dup = row("Dup row");
  appendFileSync(t.jsonl, "{not json\n" + JSON.stringify({ headline: "no score" }) + "\n" + dup + dup + row("Stale row", "2020-01-01T00:00:00Z") + row("Second row"));
  const r = t.run("--format", "json");
  const j = JSON.parse(r.stdout) as { count: number; alerts: Array<{ headline: string }> };
  assert.equal(j.count, 2);
  assert.deepEqual(j.alerts.map((a) => a.headline), ["Dup row", "Second row"]);
  assert.match(r.stderr, /skipped 2 malformed/);
});

test("carry: --dry-run does not move the marker (rows still carried by the next real run)", () => {
  const t = setup();
  t.run();
  const before = readFileSync(t.marker, "utf8");
  appendFileSync(t.jsonl, row("Pending row"));
  t.run("--dry-run");
  assert.equal(readFileSync(t.marker, "utf8"), before);
  assert.match(t.run().md, /Pending row/);
});

test("carry: rewritten file resyncs after the remembered line (no replay); shrunk file resets to EOF (no crash)", () => {
  const t = setup();
  appendFileSync(t.jsonl, row("A", "2026-12-04T14:00:00Z"));
  t.run();
  // rewrite: earlier bytes change, remembered last line still present → only the rows after it are carried
  const old = readFileSync(t.jsonl, "utf8");
  writeFileSync(t.jsonl, row("Inserted earlier") + old + row("After rewrite"));
  const r = t.run("--hours", "100000");
  assert.match(r.stderr, /marker resync/);
  assert.match(r.md, /After rewrite/);
  assert.doesNotMatch(r.md, /Inserted earlier|\bA\b\n/);
  // shrink: remembered line gone → reset to EOF, nothing carried, marker at EOF
  writeFileSync(t.jsonl, row("Unrelated 1") + row("Unrelated 2"));
  const r2 = t.run();
  assert.match(r2.stderr, /marker reset/);
  assert.doesNotMatch(r2.md, /Unrelated/);
  assert.equal(marker(t.marker).byteOffset, statSync(t.jsonl).size);
  appendFileSync(t.jsonl, row("After reset"));
  assert.match(t.run().md, /After reset/);
});

test("carry: corrupt marker → logged, start at EOF, nothing carried", () => {
  const t = setup();
  appendFileSync(t.jsonl, row("History"));
  writeFileSync(t.marker, "garbage");
  const r = t.run();
  assert.match(r.stderr, /not JSON; starting at EOF/);
  assert.doesNotMatch(r.md, /History/);
  assert.equal(marker(t.marker).byteOffset, statSync(t.jsonl).size);
});

test("alerts.ts: failing Telegram push is the first line of alerts-latest.md (even with no alerts); absent when ok", () => {
  const t = setup();
  mkdirSync(join(t.root, "run"));
  writeFileSync(t.env.ALPHA_TELEGRAM_STATUS, JSON.stringify({ ok: false, lastError: "network down", since: "2026-12-04T14:05:00Z", failures: 5 }));
  const r = t.run();
  assert.match(r.md, /^⚠ Telegram 推送失败：12-04 09:05 ET 起，5 次，network down\n\n/);
  assert.match(r.stdout, /^⚠ Telegram 推送失败/);
  const j = t.run("--format", "json", "--dry-run");
  assert.doesNotMatch(j.stdout, /推送失败/);
  writeFileSync(t.env.ALPHA_TELEGRAM_STATUS, JSON.stringify({ ok: true, skipped: 1 }));
  assert.doesNotMatch(t.run().md, /推送失败/);
});
