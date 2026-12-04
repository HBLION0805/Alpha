// Poison-400 skip and backlog digest/pacing in processPending. Offline: the sender is an in-memory fake.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKLOG_AGE_MS, BACKLOG_MAX_LINES, PACE_MS, POISON_TRIES, newState, processPending } from "../src/notify/notifier.ts";
import type { SendResult } from "../src/notify/telegram.ts";

const TOKEN = "123456789:AAH_fake-TOKEN_abcdefghijklmnopqrstu", CHAT = "987654321";
const T0 = Date.parse("2026-12-04T15:00:00Z"); // 10:00 ET
const temps: string[] = [];
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
const clean = (s: string) => { assert.ok(!s.includes(TOKEN) && !s.includes(CHAT) && !s.includes("AAH_fake"), `secret leaked: ${s}`); };

type Answer = (text: string, n: number) => SendResult | Promise<SendResult>;
const OK: SendResult = { ok: true, messageId: 1, ms: 1 };

async function rig(answer: Answer = () => OK, extra: { paceMs?: number } = { paceMs: 0 }) {
  const d = mkdtempSync(join(tmpdir(), "alpha-tgpo-")); temps.push(d);
  mkdirSync(join(d, "journal")); mkdirSync(join(d, "run"));
  const jsonl = join(d, "journal/alerts.jsonl"), cursorPath = join(d, "journal/telegram-push-cursor.json"), statusPath = join(d, "run/telegram-status.json");
  writeFileSync(jsonl, "");
  const texts: string[] = [], accepted: string[] = [], logs: string[] = [], sleeps: { ms: number; at: number }[] = [], sendAt: number[] = [];
  const st = newState();
  let t = T0, answerFn = answer;
  const send = async (text: string): Promise<SendResult> => {
    texts.push(text); sendAt.push(t);
    const r = await answerFn(text, texts.length);
    if (r.ok) accepted.push(text);
    return r;
  };
  const sleep = async (ms: number) => { sleeps.push({ ms, at: t }); t += ms; };
  const run = () => processPending({ jsonl, cursorPath, statusPath, send, now: () => new Date(t), log: (m) => logs.push(m), state: st, secrets: [TOKEN, CHAT], delay: sleep, ...extra });
  assert.equal((await run()).note, "init");
  return {
    jsonl, statusPath, texts, accepted, logs, sleeps, sendAt, st, run,
    tick: (ms: number) => { t += ms; },
    now: () => t,
    setAnswer: (a: Answer) => { answerFn = a; },
    add: (...rows: unknown[]) => appendFileSync(jsonl, rows.map((r) => JSON.stringify(r) + "\n").join("")),
    cursor: () => JSON.parse(readFileSync(cursorPath, "utf8")),
    status: () => JSON.parse(readFileSync(statusPath, "utf8")),
  };
}
const row = (headline: string, at = new Date(T0).toISOString()) => ({ at, score: 70, headline, links: [] });
const headlineOf = (text: string) => text.split("\n")[2];
const bad400: SendResult = { ok: false, status: 400, permanent: true, description: `Bad Request: message text is empty bot${TOKEN} chat ${CHAT}`, ms: 1 };

test("poison 400 line + 2 good lines: retried POISON_TRIES times with backoff, then skipped; good lines delivered; cursor at EOF; status flagged and redacted", async () => {
  const r = await rig((text) => (headlineOf(text) === "POISON headline" ? bad400 : OK));
  r.add(row("POISON headline"), row("good1"), row("good2"));
  assert.equal((await r.run()).note, "send failed");
  r.tick(2000); assert.equal((await r.run()).note, "send failed");
  assert.equal(r.cursor().lineCount, 0, "not skipped before the third 400");
  r.tick(4000);
  const res = await r.run();
  assert.equal(res.sent, 2); assert.equal(res.skipped, 1);
  assert.equal(r.texts.filter((t) => headlineOf(t) === "POISON headline").length, POISON_TRIES);
  assert.deepEqual(r.accepted.map((t) => headlineOf(t) ?? t), ["⚠ Alpha：一条警报被 Telegram 拒绝（400）已跳过：12-04 10:00 ET POISON headline，见 alerts.jsonl 第 1 行", "good1", "good2"]);
  assert.equal(r.cursor().lineCount, 3);
  const s = r.status();
  assert.equal(s.ok, true, "a later successful send turns the status ok:true but keeps the evidence");
  assert.equal(s.skipped, 1); assert.deepEqual(s.lastSkipped, { lineNo: 1, at: new Date(T0).toISOString(), headline: "POISON headline" });
  assert.ok(r.logs.some((l) => /^skip line 1 after 3× 400 at=\S+ headline="POISON headline": Bad Request/.test(l)), r.logs.join("\n"));
  for (const x of [...r.logs, JSON.stringify(s)]) clean(x);
  assert.equal(r.st.poison.size, 0); assert.equal(r.st.progress.size, 0); assert.equal(r.st.detected.size, 0);
});

test("poison line as the last line: status ok:false with the redacted 400 description; a failed notice is only logged", async () => {
  const r = await rig((text) => (text.startsWith("⚠") ? { ok: false, status: "error", permanent: false, description: "net down", ms: 1 } : bad400));
  r.add(row("only poison"));
  for (let i = 0; i < POISON_TRIES; i++) { await r.run(); r.tick(300_000); }
  const s = r.status();
  assert.equal(s.ok, false); assert.equal(s.skipped, 1); assert.equal(s.failures, 3);
  assert.equal(s.lastError, "line 1 skipped after 3× 400: Bad Request: message text is empty bot<redacted> chat <redacted>");
  assert.deepEqual(Object.keys(s).sort(), ["failures", "lastError", "lastSkipped", "ok", "since", "skipped", "updatedAt"]);
  assert.equal(r.texts.filter((t) => t.startsWith("⚠")).length, 1, "notice is not retried");
  assert.ok(r.logs.some((l) => /skip notice for line 1 not sent: error net down \(not retried\)/.test(l)));
  assert.equal(r.cursor().lineCount, 1);
  await r.run(); assert.equal(r.texts.length, POISON_TRIES + 1, "nothing more to send");
  clean(JSON.stringify(s));
});

test("403 / 401 / 404 and network errors are never skipped: cursor stays, retried many times, global failure status", async () => {
  for (const fail of [
    { ok: false, status: 403, permanent: true, description: `Forbidden: bot was blocked chat ${CHAT}`, ms: 1 },
    { ok: false, status: 401, permanent: true, description: "Unauthorized", ms: 1 },
    { ok: false, status: 404, permanent: true, description: "Not Found", ms: 1 },
    { ok: false, status: "error", permanent: false, description: "fetch failed", ms: 1 },
    { ok: false, status: "timeout", permanent: false, description: "timeout", ms: 1 },
  ] as SendResult[]) {
    const r = await rig(() => fail);
    const later = ET(T0 + 2 * 3600_000); // stays fresh over the hour of retries (no backlog digest here)
    r.add(row("blocked", later), row("next", later));
    for (let i = 0; i < 12; i++) { await r.run(); r.tick(300_000); }
    assert.equal(r.texts.length, 12, `${JSON.stringify(fail)} retried every pass`);
    assert.ok(r.texts.every((t) => headlineOf(t) === "blocked"));
    assert.equal(r.cursor().lineCount, 0);
    assert.equal(r.st.skipped, 0);
    const s = r.status(); assert.equal(s.ok, false); assert.equal(s.skipped, undefined); assert.equal(s.failures, 12);
    clean(JSON.stringify(s));
    r.setAnswer(() => OK); await r.run();
    assert.equal(existsSync(r.statusPath), false, "recovery without skips removes the status");
    assert.equal(r.cursor().lineCount, 2);
  }
});

test("a 400 that succeeds on the next try is not skipped; the counter resets on an accepted chunk", async () => {
  let n400 = 1;
  const r = await rig((text) => (headlineOf(text) === "flaky" && n400-- > 0 ? bad400 : OK));
  r.add(row("flaky"), row("after"));
  await r.run(); r.tick(2000); await r.run();
  assert.deepEqual(r.accepted.map(headlineOf), ["flaky", "after"]);
  assert.equal(r.st.skipped, 0); assert.equal(r.st.poison.size, 0);
  assert.equal(existsSync(r.statusPath), false);
});

const ET = (iso: number) => new Date(iso).toISOString();

test("backlog: 280 stale + 20 fresh → exactly one digest, then the newest 10 rows, paced PACE_MS apart; cursor at EOF; idempotent", async () => {
  const r = await rig(() => OK, {});
  const stale = Array.from({ length: 280 }, (_, i) => row(`s${i}`, ET(T0 - 3 * 3600_000 + i * 10_000)));
  const fresh = Array.from({ length: 20 }, (_, j) => row(`f${j}`, ET(T0 - 20 * 60_000 + j * 30_000)));
  r.add(...stale, ...fresh);
  const res = await r.run();
  assert.equal(res.collapsed, 290); assert.equal(res.sent, BACKLOG_MAX_LINES);
  assert.equal(r.texts.length, 11);
  assert.equal(r.texts[0], "跳过 290 条较早警报（12-04 07:00 ET–12-04 09:44 ET），见 alerts.jsonl");
  assert.deepEqual(r.texts.slice(1).map(headlineOf), Array.from({ length: 10 }, (_, j) => `f${j + 10}`));
  assert.equal(r.sleeps.length, 10); assert.ok(r.sleeps.every((s) => s.ms === PACE_MS));
  for (let i = 1; i < r.sendAt.length; i++) assert.ok(r.sendAt[i]! - r.sendAt[i - 1]! >= PACE_MS, "sends are paced");
  assert.equal(r.cursor().lineCount, 300);
  assert.ok(r.logs.some((l) => /^backlog: collapsed 290 line\(s\) 1-290 /.test(l)));
  await r.run(); assert.equal(r.texts.length, 11, "no second digest");
});

test("backlog: a failed digest leaves the cursor; the retry sends exactly one digest", async () => {
  let failDigest = true;
  const r = await rig((text) => (text.startsWith("跳过") && failDigest ? { ok: false, status: 502, permanent: false, description: "Bad Gateway", ms: 1 } : OK));
  r.add(...Array.from({ length: 3 }, (_, i) => row(`old${i}`, ET(T0 - BACKLOG_AGE_MS - 60_000))));
  assert.equal((await r.run()).note, "send failed");
  assert.equal(r.cursor().lineCount, 0);
  failDigest = false; r.tick(2000);
  await r.run(); await r.run();
  assert.equal(r.accepted.length, 1);
  assert.equal(r.accepted[0], "跳过 3 条较早警报（12-04 09:29 ET–12-04 09:29 ET），见 alerts.jsonl", "only-stale rows → digest only");
  assert.equal(r.cursor().lineCount, 3);
});

test("backlog: ≤10 fresh rows (unparseable at counts as fresh) → no digest; 11 rows without at → digest with 数据缺失", async () => {
  const r = await rig();
  r.add(...Array.from({ length: 9 }, (_, i) => row(`n${i}`)), { headline: "no-at", links: [] });
  const res = await r.run();
  assert.equal(res.collapsed, undefined); assert.equal(r.texts.length, 10);
  assert.ok(!r.texts.some((t) => t.startsWith("跳过")));
  const r2 = await rig();
  r2.add(...Array.from({ length: 11 }, (_, i) => ({ headline: `x${i}`, at: i === 5 ? "garbage" : undefined, links: [] })));
  await r2.run();
  assert.equal(r2.texts[0], "跳过 1 条较早警报（数据缺失–数据缺失），见 alerts.jsonl");
  assert.deepEqual(r2.texts.slice(1).map(headlineOf), Array.from({ length: 10 }, (_, i) => `x${i + 1}`));
  assert.equal(r2.cursor().lineCount, 11);
});
