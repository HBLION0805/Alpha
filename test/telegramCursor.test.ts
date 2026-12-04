import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance, initAtEof, loadCursor, readNew, saveCursor, verify } from "../src/notify/cursor.ts";
import { newState, processPending, type NotifierState } from "../src/notify/notifier.ts";
import { appendJsonl } from "../src/storage/paths.ts";
import type { SendResult } from "../src/notify/telegram.ts";
import { formatAlert } from "../src/notify/format.ts";

const temps: string[] = [];
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

/** temp journal + a fake sender that records headlines of the (single-chunk) messages it accepted */
function rig() {
  const d = mkdtempSync(join(tmpdir(), "alpha-tgcur-")); temps.push(d);
  mkdirSync(join(d, "journal")); mkdirSync(join(d, "run"));
  const jsonl = join(d, "journal/alerts.jsonl"), cursorPath = join(d, "journal/telegram-push-cursor.json"), statusPath = join(d, "run/telegram-status.json");
  const got: string[] = [], logs: string[] = [];
  let failNext = 0;
  const send = async (text: string): Promise<SendResult> => {
    if (failNext > 0) { failNext--; return { ok: false, status: 502, permanent: false, description: "Bad Gateway", ms: 1 }; }
    got.push(text.split("\n")[2]!); return { ok: true, messageId: got.length, ms: 1 };
  };
  let t = Date.parse("2026-12-04T15:00:00Z");
  let st: NotifierState = newState();
  const o = {
    d, jsonl, cursorPath, statusPath, got, logs,
    failNext: (n: number) => { failNext = n; },
    tick: (ms = 0) => { t += ms; },
    restart: () => { st = newState(); }, // a new process: in-memory state gone, cursor file kept
    run: () => processPending({ jsonl, cursorPath, statusPath, send, now: () => new Date(t), log: (m) => logs.push(m), state: st, paceMs: 0 }),
    cursor: () => JSON.parse(readFileSync(cursorPath, "utf8")),
  };
  return o;
}
const row = (h: string) => JSON.stringify({ at: "2026-12-04T15:00:00Z", score: 70, headline: h, links: [] });
const add = (f: string, ...hs: string[]) => appendFileSync(f, hs.map((h) => row(h) + "\n").join(""));

test("first run starts at EOF and sends nothing; appends are delivered in order exactly once", async () => {
  const r = rig();
  add(r.jsonl, "old1", "old2");
  assert.equal((await r.run()).note, "init");
  assert.deepEqual(r.got, []);
  assert.equal(r.cursor().lineCount, 2);
  add(r.jsonl, "a"); add(r.jsonl, "b", "c");
  await r.run(); await r.run();
  assert.deepEqual(r.got, ["a", "b", "c"]);
  r.restart(); await r.run();
  assert.deepEqual(r.got, ["a", "b", "c"], "a restarted process resends nothing");
  add(r.jsonl, "d"); await r.run();
  assert.deepEqual(r.got, ["a", "b", "c", "d"]);
  assert.equal(r.cursor().lineCount, 6);
  assert.deepEqual(readdirSync(join(r.d, "journal")).filter((f) => f.includes(".tmp")), [], "atomic cursor writes leave no tmp");
});

test("multi-row single append (appendJsonl) and malformed lines", async () => {
  const r = rig(); writeFileSync(r.jsonl, ""); await r.run();
  appendJsonl(r.jsonl, [{ headline: "x1", links: [] }, { headline: "x2", links: [] }, { headline: "x3", links: [] }]);
  appendFileSync(r.jsonl, "{not json\n[1,2]\n");
  add(r.jsonl, "x4");
  const res = await r.run();
  assert.deepEqual(r.got, ["x1", "x2", "x3", "x4"]);
  assert.equal(res.skipped, 2);
  assert.ok(r.logs.includes("skip malformed line 4") && r.logs.includes("skip malformed line 5"), r.logs.join("\n"));
});

test("a partial line (no newline yet) is not consumed until completed", async () => {
  const r = rig(); writeFileSync(r.jsonl, ""); await r.run();
  const full = row("partial") + "\n";
  appendFileSync(r.jsonl, full.slice(0, 20));
  await r.run();
  assert.deepEqual(r.got, []); assert.equal(r.cursor().byteOffset, 0);
  appendFileSync(r.jsonl, full.slice(20));
  await r.run();
  assert.deepEqual(r.got, ["partial"]);
});

test("send failure → cursor not advanced; the line is resent later (after backoff), then delivery continues in order", async () => {
  const r = rig(); writeFileSync(r.jsonl, ""); await r.run();
  add(r.jsonl, "p", "q");
  r.failNext(1);
  const res = await r.run();
  assert.equal(res.pending, true); assert.deepEqual(r.got, []); assert.equal(r.cursor().byteOffset, 0);
  await r.run(); assert.deepEqual(r.got, [], "still in backoff");
  r.tick(2000); await r.run();
  assert.deepEqual(r.got, ["p", "q"]);
});

test("multi-chunk line: chunks already accepted are not resent after a failure mid-line", async () => {
  const r = rig(); writeFileSync(r.jsonl, ""); await r.run();
  const texts: string[] = []; let calls = 0;
  const st = newState();
  const send = async (text: string): Promise<SendResult> => { calls++; if (calls === 2) return { ok: false, status: "timeout", permanent: false, description: "timeout", ms: 1 }; texts.push(text.slice(0, 6)); return { ok: true, messageId: calls, ms: 1 }; };
  let t = Date.now();
  const run = () => processPending({ jsonl: r.jsonl, cursorPath: r.cursorPath, statusPath: r.statusPath, send, now: () => new Date(t), log: () => {}, state: st, paceMs: 0 });
  await run(); // load cursor
  const big = { headline: "long", quote: "x".repeat(9000), links: [] }, n = formatAlert(big).length;
  assert.ok(n >= 3);
  appendFileSync(r.jsonl, JSON.stringify(big) + "\n");
  await run(); assert.deepEqual(texts, [`(1/${n}) `]); assert.equal(r.cursor().lineCount, 0);
  t += 2000; await run();
  assert.deepEqual(texts, Array.from({ length: n }, (_, i) => `(${i + 1}/${n}) `));
  assert.equal(calls, n + 1);
  assert.equal(r.cursor().lineCount, 1);
});

test("file rewritten with the last sent line still present → resync after it; without it → reset to EOF, silent", async () => {
  const r = rig(); add(r.jsonl, "a", "b", "c"); await r.run(); // init at EOF after c
  writeFileSync(r.jsonl, [row("c"), row("new1")].join("\n") + "\n"); // truncated rewrite, c kept
  await r.run();
  assert.deepEqual(r.got, ["new1"]);
  assert.ok(r.logs.some((l) => /cursor resync: file shrank .* resynced after line 1/.test(l)), r.logs.join("\n"));
  assert.equal(r.cursor().lineCount, 2);
  writeFileSync(r.jsonl, [row("x"), row("c"), row("new1"), row("y"), row("z")].join("\n") + "\n"); // longer rewrite, new1 kept
  r.restart(); await r.run();
  assert.deepEqual(r.got, ["new1", "y", "z"]);
  assert.ok(r.logs.some((l) => /cursor resync: line at cursor changed .* resynced after line 3/.test(l)), r.logs.join("\n"));
  // same-length rewrite that changes the last line → hash mismatch
  const before = readFileSync(r.jsonl, "utf8");
  writeFileSync(r.jsonl, before.replace('"z"', '"Z"'));
  r.restart(); await r.run();
  assert.deepEqual(r.got, ["new1", "y", "z"], "reset sends nothing");
  assert.ok(r.logs.some((l) => /cursor reset: line at cursor changed .* reset to EOF/.test(l)));
  add(r.jsonl, "after-reset"); await r.run();
  assert.deepEqual(r.got, ["new1", "y", "z", "after-reset"]);
});

test("corrupt cursor file → EOF, nothing sent, logged", async () => {
  const r = rig(); add(r.jsonl, "a", "b");
  writeFileSync(r.cursorPath, "{garbage");
  await r.run();
  assert.deepEqual(r.got, []);
  assert.ok(r.logs.some((l) => /not JSON → start at EOF \(line 2/.test(l)), r.logs.join("\n"));
  writeFileSync(r.cursorPath, JSON.stringify({ byteOffset: -1, lineCount: 0, lastLineSha256: null }));
  assert.match(loadCursor(r.cursorPath).error ?? "", /invalid/);
  add(r.jsonl, "c"); await r.run();
  assert.deepEqual(r.got, ["c"]);
});

test("UTF-8 multibyte content: byte offsets, sha verify, readNew", () => {
  const d = mkdtempSync(join(tmpdir(), "alpha-tgutf-")); temps.push(d);
  const f = join(d, "a.jsonl");
  const l1 = JSON.stringify({ headline: "美联储 😀 暂停加息" }), l2 = JSON.stringify({ headline: "中东 🚢 油价" });
  writeFileSync(f, l1 + "\n");
  const c0 = initAtEof(f);
  assert.equal(c0.byteOffset, Buffer.byteLength(l1) + 1); assert.notEqual(c0.byteOffset, l1.length + 1);
  appendFileSync(f, l2 + "\n" + "半行");
  assert.equal(verify(f, c0).status, "ok");
  const es = readNew(f, c0, 10);
  assert.equal(es.length, 1); assert.equal(es[0]!.line, l2); assert.equal(es[0]!.lineNo, 2);
  assert.equal(es[0]!.startOffset, c0.byteOffset); assert.equal(es[0]!.endOffset, Buffer.byteLength(l1 + "\n" + l2 + "\n"));
  const c1 = advance(c0, es[0]!);
  assert.equal(verify(f, c1).status, "ok");
  assert.deepEqual(readNew(f, c1, 10), []);
  saveCursor(join(d, "c.json"), c1);
  assert.deepEqual(loadCursor(join(d, "c.json")).cursor, c1);
  assert.deepEqual(readdirSync(d).filter((x) => x.endsWith(".tmp")), []);
  const empty = join(d, "e.jsonl"); writeFileSync(empty, "");
  assert.deepEqual({ ...initAtEof(empty), updatedAt: "" }, { byteOffset: 0, lineCount: 0, lastLineSha256: null, updatedAt: "" });
});

test("missing jsonl with an existing cursor: wait, never reset", async () => {
  const r = rig(); add(r.jsonl, "a"); await r.run();
  rmSync(r.jsonl);
  assert.equal((await r.run()).note, "jsonl missing");
  assert.equal(r.cursor().lineCount, 1);
});
