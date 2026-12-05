// scripts/notifier.sh + restore.sh notifier hooks. Offline: every Telegram request goes to a local fake server
// (ALPHA_TELEGRAM_API_BASE), credentials are fake and live in the temp ALPHA_DIR. Daemons are stopped by verified pid.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RESTORE, ROOT, alive, killAll, sleep, startProc, started, waitFor } from "./schedProc.ts";
import { FAKE_CHAT, FAKE_TOKEN, fakeEnvFile, fakeTelegram, type FakeTelegram } from "./fakeTelegram.ts";
import { lockFree } from "./lockHolder.ts";

const NOTIFIER_SH = join(ROOT, "scripts/notifier.sh");
const temps: string[] = [];
const servers: FakeTelegram[] = [];
const isNotifier = (pid: number) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("telegram-notifier.ts"); } catch { return false; } };
const readJson = (p: string) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return undefined; } };
const statePid = (dir: string): number | undefined => readJson(join(dir, "data/run/telegram-notifier.json"))?.pid;

after(async () => {
  for (const d of temps) { // stop any daemon we started: verified pid only
    const pid = statePid(d);
    if (pid && alive(pid) && isNotifier(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  }
  killAll();
  for (const s of servers) await s.close();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

function alpha(rows = 1): string {
  const dir = mkdtempSync(join(tmpdir(), "alpha-notifsh-")); temps.push(dir);
  mkdirSync(join(dir, "data/journal"), { recursive: true }); mkdirSync(join(dir, "data/run"), { recursive: true });
  writeFileSync(join(dir, "data/journal/alerts.jsonl"), Array.from({ length: rows }, (_, i) => JSON.stringify({ headline: `old ${i}` }) + "\n").join(""));
  return dir;
}
function envFor(dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ALPHA_JOURNAL_DIR; delete env.ALPHA_NOTIFIER;
  // default API base = a closed local port: nothing can ever reach the real Telegram
  return { ...env, ALPHA_DIR: dir, ALPHA_TELEGRAM_ENV: join(dir, "missing-telegram.env"), ALPHA_TELEGRAM_API_BASE: "http://127.0.0.1:9", ...extra };
}
async function run(script: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  const p = startProc("bash", [script, ...args], env);
  const code = await p.exited;
  return { code, out: p.out() };
}
const cursor = (dir: string) => readJson(join(dir, "data/journal/telegram-push-cursor.json"));
const row = (headline: string) => JSON.stringify({ at: new Date().toISOString(), score: 77, headline, sources: ["a", "b"], topics: ["t"], watch: ["SPY"], links: [] }) + "\n";

test("notifier.sh --stop never kills a pid that is not the notifier (decoy sleep in the state file, no lock)", async () => {
  const dir = alpha();
  const decoy = startProc("sleep", ["300"]);
  writeFileSync(join(dir, "data/run/telegram-notifier.json"), JSON.stringify({ pid: decoy.pid, beat: new Date().toISOString() }));
  const r = await run(NOTIFIER_SH, ["--stop"], envFor(dir));
  assert.match(r.out, new RegExp(`pid ${decoy.pid} is not a telegram notifier`));
  assert.doesNotMatch(r.out, /stopped/);
  assert.ok(alive(decoy.pid), "decoy still alive");
  process.kill(decoy.pid, "SIGKILL"); await decoy.exited;
});

test("notifier.sh --ensure with a missing env file → FAILED (path, no contents), exit 1, nothing started", async () => {
  const dir = alpha();
  const r = await run(NOTIFIER_SH, ["--ensure"], envFor(dir));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, new RegExp(`notifier FAILED: telegram env file missing \\(${join(dir, "missing-telegram.env").replace(/[.]/g, "\\.")}\\)`));
  assert.equal(statePid(dir), undefined);
  assert.ok(lockFree(join(dir, "data/run/telegram-notifier.lock")));
});

test("notifier.sh end to end with a fake Telegram: start at EOF, one alert → one POST, 500s → status ok:false (redacted) → recovery, stop", async () => {
  const dir = alpha(), tg = await fakeTelegram(1); servers.push(tg);
  const env = envFor(dir, { ALPHA_TELEGRAM_ENV: fakeEnvFile(dir), ALPHA_TELEGRAM_API_BASE: tg.base });
  const lock = join(dir, "data/run/telegram-notifier.lock"), status = join(dir, "data/run/telegram-status.json");

  const up = await run(NOTIFIER_SH, ["--ensure"], env);
  const pid = statePid(dir);
  if (pid) started.add(pid);
  assert.equal(up.code, 0, up.out);
  assert.match(up.out, new RegExp(`notifier up \\(pid ${pid}, dir ${dir}\\)`));
  assert.ok(pid && isNotifier(pid), "verified notifier pid");
  await waitFor(() => cursor(dir)?.lineCount === 1, 5_000, "cursor at EOF");
  await sleep(300);
  assert.equal(tg.posts.length, 0, "first run sends nothing");

  const again = await run(NOTIFIER_SH, ["--ensure"], env);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, new RegExp(`notifier already running \\(pid ${pid}\\)`));

  appendFileSync(join(dir, "data/journal/alerts.jsonl"), row("Fed surprise cut"));
  await waitFor(() => tg.posts.length >= 1, 5_000, "sendMessage POST");
  await waitFor(() => cursor(dir)?.lineCount === 2, 2_000, "cursor advanced");
  await sleep(300);
  assert.equal(tg.posts.length, 1, "exactly one message");
  assert.equal(tg.posts[0]!.path, `/bot${FAKE_TOKEN}/sendMessage`);
  assert.equal(tg.posts[0]!.body.chat_id, FAKE_CHAT);
  assert.match(tg.posts[0]!.body.text!, /^🚨 Alpha 警报\n分数 77（规则打分）\nFed surprise cut/);

  tg.failing = true;
  appendFileSync(join(dir, "data/journal/alerts.jsonl"), row("Tariff headline"));
  await waitFor(() => readJson(status)?.ok === false, 8_000, "status ok:false after 3 failures");
  const raw = readFileSync(status, "utf8");
  assert.ok(!raw.includes(FAKE_TOKEN) && !raw.includes(FAKE_CHAT) && !raw.includes("123456789"), raw);
  assert.ok(readJson(status).failures >= 3);
  const failed = await run(NOTIFIER_SH, ["--ensure"], env);
  assert.equal(failed.code, 1, failed.out);
  assert.match(failed.out, /telegram push FAILED: \d+ consecutive failures since \d{4}-\d\d-\d\d \d\d:\d\d:\d\d ET: 500 /);
  assert.ok(!failed.out.includes(FAKE_TOKEN) && !failed.out.includes(FAKE_CHAT), failed.out);
  assert.equal(cursor(dir)?.lineCount, 2, "cursor does not move while failing");

  tg.failing = false;
  await waitFor(() => !existsSync(status) && cursor(dir)?.lineCount === 3, 5_000, "recovery");
  assert.equal(tg.posts.length, 2);
  assert.match(tg.posts[1]!.body.text!, /Tariff headline/);
  const st = await run(NOTIFIER_SH, ["--status"], env);
  assert.match(st.out, new RegExp(`notifier running \\(pid ${pid}, heartbeat \\d+s ago\\) · cursor line 3 · push ok · started at EOF \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d ET \\(line 1\\)`));

  const down = await run(NOTIFIER_SH, ["--stop"], env);
  assert.equal(down.code, 0, down.out);
  assert.match(down.out, new RegExp(`notifier pid ${pid} stopped`));
  assert.equal(alive(pid!), false);
  assert.ok(lockFree(lock), "lock released");
});

test("notifier.sh --status (no daemon): EOF start from the cursor in ET; --test warns about a group/other-readable env file", async () => {
  const dir = alpha(3);
  writeFileSync(join(dir, "data/journal/telegram-push-cursor.json"), JSON.stringify({ byteOffset: 0, lineCount: 5, lastLineSha256: null, updatedAt: "", eofStartAt: "2026-12-04T15:04:05.000Z", eofStartLine: 3 }));
  const st = await run(NOTIFIER_SH, ["--status"], envFor(dir));
  assert.equal(st.code, 1, st.out);
  assert.equal(st.out.trim(), "notifier not running · cursor line 5 · push ok · started at EOF 2026-12-04 10:04:05 ET (line 3)");
  writeFileSync(join(dir, "data/journal/telegram-push-cursor.json"), JSON.stringify({ byteOffset: 0, lineCount: 2, lastLineSha256: null, updatedAt: "" }));
  assert.equal((await run(NOTIFIER_SH, ["--status"], envFor(dir))).out.trim(), "notifier not running · cursor line 2 · push ok", "old cursor without marker");
  const envf = fakeEnvFile(dir); chmodSync(envf, 0o644);
  const tg = await fakeTelegram(); servers.push(tg);
  const w = await run(NOTIFIER_SH, ["--test"], envFor(dir, { ALPHA_TELEGRAM_ENV: envf, ALPHA_TELEGRAM_API_BASE: tg.base }));
  assert.equal(w.code, 0, w.out);
  assert.match(w.out, new RegExp(`warning: telegram env ${envf.replace(/[.]/g, "\\.")} has mode 0644 \\(group/other access\\); chmod 600 recommended`));
  assert.ok(!w.out.includes(FAKE_TOKEN) && !w.out.includes(FAKE_CHAT), w.out);
  assert.equal(tg.posts.length, 1, "never refused");
});

test("restore.sh --telegram-test sends exactly one 'Alpha 测试消息' to the fake server and passes the exit code", async () => {
  const dir = alpha(), tg = await fakeTelegram(); servers.push(tg);
  const r = await run(RESTORE, ["--telegram-test"], envFor(dir, { ALPHA_TELEGRAM_ENV: fakeEnvFile(dir), ALPHA_TELEGRAM_API_BASE: tg.base }));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /telegram test ok \(message_id 1, \d+ ms\)/);
  assert.equal(tg.posts.length, 1);
  assert.match(tg.posts[0]!.body.text!, /^Alpha 测试消息/);
  assert.equal(cursor(dir), undefined, "cursor untouched");
  assert.equal(statePid(dir), undefined, "no daemon");

  tg.failing = true;
  const bad = await run(RESTORE, ["--telegram-test"], envFor(dir, { ALPHA_TELEGRAM_ENV: fakeEnvFile(dir), ALPHA_TELEGRAM_API_BASE: tg.base }));
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /telegram test failed: 500 /);
  assert.ok(!bad.out.includes(FAKE_TOKEN) && !bad.out.includes(FAKE_CHAT), bad.out);
});

test("restore.sh --ensure with ALPHA_NOTIFIER=0 starts the scheduler but never a notifier", async () => {
  const dir = alpha();
  mkdirSync(join(dir, "node_modules")); // present → --ensure skips npm ci / bars rebuild
  const crontab = join(dir, "test.crontab"); writeFileSync(crontab, "CRON_TZ=America/New_York\n0 3 29 2 1 true\n");
  const env = envFor(dir, { ALPHA_TELEGRAM_ENV: fakeEnvFile(dir), ALPHA_CRONTAB: crontab, ALPHA_NOTIFIER: "0" });
  const r = await run(RESTORE, ["--ensure"], env);
  const sched = readJson(join(dir, "data/run/scheduler.json"))?.pid as number | undefined;
  if (sched) started.add(sched);
  try {
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /scheduler up/);
    assert.match(r.out, /notifier skipped \(ALPHA_NOTIFIER=0\)/);
    assert.equal(statePid(dir), undefined);
    assert.ok(lockFree(join(dir, "data/run/telegram-notifier.lock")));
  } finally {
    const s = await run(RESTORE, ["--stop"], env);
    assert.match(s.out, /scheduler pid \d+ stopped/);
  }
});
