// Chat-wide (global) 400s vs poison lines, digest 400, headline redaction, 24 h skip evidence. Offline: in-memory sender / fake fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { GLOBAL_400, carrySkips, isLine400, newState } from "../src/notify/notifier.ts";
import { sendMessage, type SendResult } from "../src/notify/telegram.ts";
import { CHAT, ET, OK, T0, bad400, clean, headlineOf, rig, row } from "./notifierRig.ts";

const g400 = (description: string, extra: { migrateToChatId?: true } = {}): SendResult => ({ ok: false, status: 400, permanent: true, description, ms: 1, ...extra });
const later = ET(T0 + 2 * 3600_000); // stays fresh over the passes below (no backlog digest)

test("'chat not found' 400 on every send over many passes → nothing skipped, cursor never moves, ok:false; recovery delivers G1–G3 once, in order, no notice", async () => {
  const r = await rig(() => g400(`Bad Request: chat not found ${CHAT}`));
  r.add(row("G1", later), row("G2", later), row("G3", later));
  for (let i = 0; i < 20; i++) { await r.run(); r.tick(300_000); }
  assert.equal(r.texts.length, 20); assert.ok(r.texts.every((t) => headlineOf(t) === "G1"));
  assert.equal(r.cursor().lineCount, 0); assert.equal(r.st.skipped, 0); assert.equal(r.st.poison.size, 0);
  const s = r.status();
  assert.equal(s.ok, false); assert.equal(s.failures, 20); assert.equal(s.skipped, undefined);
  assert.equal(s.lastError, "400 Bad Request: chat not found <redacted>");
  clean(JSON.stringify(s)); for (const l of r.logs) clean(l);
  r.setAnswer(() => OK);
  const res = await r.run();
  assert.equal(res.sent, 3); assert.equal(res.skipped, 0);
  assert.deepEqual(r.accepted.map(headlineOf), ["G1", "G2", "G3"]);
  assert.ok(!r.texts.some((t) => t.startsWith("⚠")), "no skip notice");
  assert.equal(r.cursor().lineCount, 3); assert.equal(existsSync(r.statusPath), false);
  await r.run(); assert.equal(r.accepted.length, 3, "each delivered once");
});

test("every GLOBAL_400 variant (incl. migrate_to_chat_id in parameters) skips nothing", async () => {
  const variants = [
    g400("Bad Request: chat not found"),
    g400("Bad Request: group chat was upgraded to a supergroup chat"),
    g400("Bad Request: something odd", { migrateToChatId: true }),
    g400("Bad Request: something odd (migrate_to_chat_id)"),
    g400("Bad Request: not enough rights to send text messages to the chat"),
    g400("Bad Request: PEER_ID_INVALID"),
    g400("Forbidden-ish: CHAT_WRITE_FORBIDDEN"),
  ];
  for (const v of variants) {
    assert.equal(isLine400(v as Extract<SendResult, { ok: false }>), false, v.ok ? "" : v.description);
    const r = await rig(() => v);
    r.add(row("A", later), row("B", later));
    for (let i = 0; i < 8; i++) { await r.run(); r.tick(300_000); }
    assert.equal(r.texts.length, 8); assert.ok(r.texts.every((t) => headlineOf(t) === "A"));
    assert.equal(r.cursor().lineCount, 0); assert.equal(r.st.skipped, 0); assert.equal(r.status().ok, false);
  }
  assert.equal(isLine400(bad400 as Extract<SendResult, { ok: false }>), true);
  assert.ok(!GLOBAL_400.test("Bad Request: message text is empty"));
});

test("sendMessage keeps migrate_to_chat_id as a flag + description marker, never the new chat id", async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: something odd", parameters: { migrate_to_chat_id: -1009998887776 } }), { status: 400 })) as typeof fetch;
  const r = await sendMessage({ token: "1:x", chatId: CHAT, text: "t", fetchImpl, apiBase: "http://127.0.0.1:9" });
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.migrateToChatId, true); assert.equal(r.description, "Bad Request: something odd (migrate_to_chat_id)");
  assert.ok(!JSON.stringify(r).includes("9998887776"));
  assert.equal(isLine400(r), false);
});

test("a 400 on the backlog digest never skips anything: retried like a global failure, then exactly one digest", async () => {
  let fail = true;
  const r = await rig((text) => (text.startsWith("跳过") && fail ? bad400 : OK));
  r.add(...Array.from({ length: 3 }, (_, i) => row(`old${i}`, ET(T0 - 3 * 3600_000 + i))));
  for (let i = 0; i < 6; i++) { await r.run(); r.tick(300_000); }
  assert.equal(r.texts.length, 6); assert.ok(r.texts.every((t) => t.startsWith("跳过 3 条")));
  assert.equal(r.cursor().lineCount, 0); assert.equal(r.st.skipped, 0); assert.equal(r.st.poison.size, 0);
  assert.equal(r.status().ok, false);
  fail = false; await r.run(); await r.run();
  assert.equal(r.accepted.length, 1); assert.equal(r.cursor().lineCount, 3); assert.equal(existsSync(r.statusPath), false);
});

test("skipped headline with a token-shaped string is redacted in status, log and notice; evidence kept 24 h, then dropped", async () => {
  const LEAK = "5550001234" + ":" + "B".repeat(35);
  const r = await rig((text) => (text.includes("leaky") && !text.startsWith("⚠") ? bad400 : OK));
  r.add(row(`leaky ${LEAK} end`, later), row("after", later));
  for (let i = 0; i < 3; i++) { await r.run(); r.tick(300_000); }
  assert.equal(r.st.skipped, 1); assert.equal(r.cursor().lineCount, 2);
  const s = r.status();
  assert.equal(s.ok, true); assert.equal(s.lastSkipped.headline, "leaky <redacted> end");
  for (const x of [JSON.stringify(s), ...r.logs, ...r.accepted]) assert.ok(!x.includes(LEAK) && !x.includes("BBBBBBBBBB"), x);
  r.tick(20 * 3600_000); r.add(row("still within 24 h", ET(r.now()))); await r.run();
  assert.equal(r.status().ok, true); assert.equal(r.status().skipped, 1, "skip < 24 h old: evidence kept");
  r.tick(5 * 3600_000); r.add(row("next day", ET(r.now()))); await r.run();
  assert.equal(existsSync(r.statusPath), false, "skip > 24 h old: status removed on success");
  assert.equal(r.st.skipped, 0); assert.equal(r.st.lastSkipped, null);
});

test("carrySkips (daemon start / env recovery): a skip < 24 h old survives as ok:true; older, missing or corrupt → file removed", async () => {
  const r = await rig();
  const now = new Date(T0), ls = (h: number) => ({ lineNo: 4, at: ET(T0 - 30 * 3600_000), headline: "h", skippedAt: ET(T0 - h * 3600_000) });
  writeFileSync(r.statusPath, JSON.stringify({ ok: false, lastError: "stale", failures: 9, skipped: 2, lastSkipped: ls(2) }));
  const st = newState(); carrySkips(r.statusPath, st, now);
  const s = JSON.parse(readFileSync(r.statusPath, "utf8"));
  assert.equal(s.ok, true); assert.equal(s.skipped, 2); assert.deepEqual(s.lastSkipped, ls(2)); assert.equal(s.lastError, undefined);
  assert.equal(st.skipped, 2);
  for (const body of [JSON.stringify({ ok: true, skipped: 1, lastSkipped: ls(25) }), JSON.stringify({ ok: false, failures: 3 }), "{bad"]) {
    writeFileSync(r.statusPath, body);
    const st2 = newState(); carrySkips(r.statusPath, st2, now);
    assert.equal(existsSync(r.statusPath), false, body); assert.equal(st2.skipped, 0);
  }
});
