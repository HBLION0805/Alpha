// Poison-400 skip and backlog digest/pacing in processPending. Offline: the sender is an in-memory fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { BACKLOG_AGE_MS, BACKLOG_MAX_LINES, PACE_MS, POISON_TRIES } from "../src/notify/notifier.ts";
import type { SendResult } from "../src/notify/telegram.ts";
import { CHAT, ET, OK, T0, bad400, clean, headlineOf, rig, row } from "./notifierRig.ts";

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
  assert.equal(s.skipped, 1); assert.deepEqual(s.lastSkipped, { lineNo: 1, at: new Date(T0).toISOString(), headline: "POISON headline", skippedAt: new Date(T0 + 6000).toISOString() });
  assert.ok(r.logs.some((l) => /^skip line 1 after 3× 400 at=\S+ headline="POISON headline": Bad Request/.test(l)), r.logs.join("\n"));
  for (const x of [...r.logs, JSON.stringify(s)]) clean(x);
  assert.equal(r.st.poison.size, 0); assert.equal(r.st.progress.size, 0); assert.equal(r.st.detected.size, 0);
});

test("poison line: notice rejected (400 or network) → not skipped, cursor unchanged, ok:false; notice accepted on a later pass → skipped", async () => {
  const netDown: SendResult = { ok: false, status: "error", permanent: false, description: "net down", ms: 1 };
  for (const noticeFail of [bad400, netDown]) {
    let noticeOk = false;
    const r = await rig((text) => (text.startsWith("⚠") ? (noticeOk ? OK : noticeFail) : headlineOf(text) === "only poison" ? bad400 : OK));
    const later = ET(T0 + 2 * 3600_000);
    r.add(row("only poison", later), row("next", later));
    for (let i = 0; i < 5; i++) { await r.run(); r.tick(300_000); }
    assert.equal(r.cursor().lineCount, 0, "cursor unchanged"); assert.equal(r.st.skipped, 0); assert.equal(r.st.poison.size, 1);
    assert.equal(r.texts.filter((t) => headlineOf(t) === "only poison").length, 5, "the line is retried normally on every pass");
    // a 400 on the headline notice is followed at once by the fixed-text fallback (also rejected here)
    assert.equal(r.texts.filter((t) => t.startsWith("⚠")).length, noticeFail === bad400 ? 6 : 3, "notice only after the 3rd, 4th, 5th 400");
    assert.ok(r.texts.every((t, i) => !t.startsWith("⚠") || headlineOf(r.texts[i - 1]!) === "only poison" || r.texts[i - 1]!.startsWith("⚠ Alpha：一条")), "line first, then notice (then fallback)");
    assert.ok(!r.texts.some((t) => headlineOf(t) === "next"), "next line never overtakes");
    const s = r.status();
    assert.equal(s.ok, false); assert.equal(s.skipped, undefined); assert.equal(s.failures, 5);
    assert.ok(r.logs.some((l) => /send failed skip notice for line 1 \(line kept, not skipped\)/.test(l)));
    for (const x of [...r.logs, JSON.stringify(s)]) clean(x);
    noticeOk = true;
    const res = await r.run();
    assert.equal(res.skipped, 1); assert.equal(res.sent, 1);
    assert.deepEqual(r.accepted.map((t) => headlineOf(t) ?? t), [`⚠ Alpha：一条警报被 Telegram 拒绝（400）已跳过：12-04 12:00 ET only poison，见 alerts.jsonl 第 1 行`, "next"]);
    assert.equal(r.cursor().lineCount, 2);
    const s2 = r.status();
    assert.equal(s2.ok, true); assert.equal(s2.skipped, 1); assert.equal(s2.lastSkipped.skippedAt, new Date(r.now()).toISOString());
  }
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

test("headline notice 400 → fixed-text fallback accepted → line skipped, later lines delivered", async () => {
  const r = await rig((text) => (text.startsWith("⚠ Alpha：一条") ? bad400 : headlineOf(text) === "bad \uD800 headline" ? bad400 : OK));
  const later = ET(T0 + 2 * 3600_000);
  r.add(row("bad \uD800 headline", later), row("NEXT", later));
  for (let i = 0; i < 3; i++) { await r.run(); r.tick(10_000); }
  assert.equal(r.cursor().lineCount, 2);
  assert.deepEqual(r.accepted.map((t) => headlineOf(t) ?? t), ["⚠ Alpha：alerts.jsonl 第 1 行的警报被 Telegram 拒绝（400）已跳过（12-04 12:00 ET）", "NEXT"]);
  assert.ok(!r.accepted[0]!.includes("headline"), "fallback has no headline text");
  assert.equal(r.st.skipped, 1);
  assert.ok(!/[\uD800-\uDFFF]/.test(r.status().lastSkipped.headline), "stored headline sanitized");
});

test("headline notice 400 and fallback 400 → nothing skipped, backed off (no tight loop)", async () => {
  const r = await rig((text) => (text.startsWith("⚠") ? bad400 : headlineOf(text) === "poison" ? bad400 : OK));
  const later = ET(T0 + 2 * 3600_000);
  r.add(row("poison", later), row("NEXT", later));
  await r.run(); r.tick(10_000); await r.run(); r.tick(10_000); await r.run();
  assert.equal(r.texts.filter((t) => t.startsWith("⚠")).length, 2, "notice then fallback, once");
  assert.ok(r.st.nextTryAt > r.now(), "backing off");
  const n = r.texts.length;
  for (let i = 0; i < 20; i++) await r.run(); // no clock advance: must be held by backoff
  assert.equal(r.texts.length, n, "no sends while backing off");
  assert.equal(r.cursor().lineCount, 0); assert.equal(r.st.skipped, 0);
  assert.ok(!r.texts.some((t) => headlineOf(t) === "NEXT"));
  assert.equal(r.status().ok, false);
});

test("sanitizeText drops lone surrogates and control chars, keeps pairs", async () => {
  const { sanitizeText } = await import("../src/notify/notifier.ts");
  assert.equal(sanitizeText("a\uD800b\uDC00c"), "abc");
  assert.equal(sanitizeText("x\u0007y\nz"), "x y z");
  assert.equal(sanitizeText("ok 😀"), "ok 😀");
});
