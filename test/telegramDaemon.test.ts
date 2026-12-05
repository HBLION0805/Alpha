// Process tests for scripts/telegram-notifier.ts. Offline by construction: the env file does not exist, so the daemon
// can never build a Telegram request (it writes telegram-status.json and waits for the env instead).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, alive, killAll, startProc, started, waitFor } from "./schedProc.ts";
import { notifierPaths } from "../scripts/telegram-notifier.ts";

const NOTIFIER = join(ROOT, "scripts/telegram-notifier.ts");
const temps: string[] = [];
after(() => { killAll(); for (const d of temps) rmSync(d, { recursive: true, force: true }); });

function alpha() {
  const dir = mkdtempSync(join(tmpdir(), "alpha-tgd-")); temps.push(dir);
  mkdirSync(join(dir, "data/journal"), { recursive: true });
  writeFileSync(join(dir, "data/journal/alerts.jsonl"), JSON.stringify({ headline: "old" }) + "\n");
  const env: NodeJS.ProcessEnv = { ...process.env, ALPHA_DIR: dir, ALPHA_TELEGRAM_ENV: join(dir, "no-such-telegram.env") };
  delete env.ALPHA_JOURNAL_DIR;
  return { dir, env };
}
const readJson = (p: string) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return undefined; } };

test("notifierPaths: defaults under dir, ALPHA_JOURNAL_DIR respected, cursor beside the jsonl", () => {
  const p = notifierPaths("/a", undefined, {});
  assert.equal(p.jsonl, "/a/data/journal/alerts.jsonl");
  assert.equal(p.cursorPath, "/a/data/journal/telegram-push-cursor.json");
  assert.equal(p.statusPath, "/a/data/run/telegram-status.json");
  assert.equal(notifierPaths("/a", undefined, { ALPHA_JOURNAL_DIR: "/j" }).jsonl, "/j/alerts.jsonl");
  assert.equal(notifierPaths("/a", undefined, { ALPHA_JOURNAL_DIR: "jj" }).jsonl, "/a/jj/alerts.jsonl");
  assert.equal(notifierPaths("/a", "/x/y.jsonl", {}).cursorPath, "/x/telegram-push-cursor.json");
});

test("daemon without env: status ok:false, heartbeat, cursor at EOF; second instance exits 0; SIGTERM removes the state file", async () => {
  const a = alpha();
  const d = startProc("node", [NOTIFIER, "--dir", a.dir], a.env); started.add(d.pid);
  const state = join(a.dir, "data/run/telegram-notifier.json"), status = join(a.dir, "data/run/telegram-status.json");
  await waitFor(() => readJson(state)?.pid === d.pid && existsSync(status), 8_000, "state + status");
  const s = readJson(status);
  assert.equal(s.ok, false); assert.match(s.lastError, /no-such-telegram\.env.*TELEGRAM_BOT_TOKEN/);
  assert.equal(readJson(join(a.dir, "data/journal/telegram-push-cursor.json")).lineCount, 1);
  const second = startProc("node", [NOTIFIER, "--dir", a.dir], a.env); started.add(second.pid);
  assert.equal(await second.exited, 0);
  assert.match(second.out(), new RegExp(`notifier already running \\(pid ${d.pid}\\)`));
  assert.ok(alive(d.pid));
  process.kill(d.pid, "SIGTERM");
  assert.equal(await d.exited, 0);
  assert.equal(existsSync(state), false);
  const logs = readFileSync(join(a.dir, "data/logs", readdirSync(join(a.dir, "data/logs")).find((f) => f.startsWith("telegram-"))!), "utf8");
  assert.match(logs, /telegram env unavailable/); assert.match(logs, /stop on SIGTERM/);
});

test("--test without env: exit 1 with an error naming the missing keys; no lock, cursor untouched", async () => {
  const a = alpha();
  const p = startProc("node", [NOTIFIER, "--test", "--dir", a.dir], a.env); started.add(p.pid);
  assert.equal(await p.exited, 1);
  assert.match(p.out(), /telegram test failed: .*TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID/);
  assert.equal(existsSync(join(a.dir, "data/journal/telegram-push-cursor.json")), false);
  assert.equal(existsSync(join(a.dir, "data/run/telegram-notifier.lock")), false);
});
