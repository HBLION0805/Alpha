import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { telegramStatusLine, withStatusLine, STATUS_ERROR_MAX } from "../src/notify/statusLine.ts";

const dir = mkdtempSync(join(tmpdir(), "alpha-status-"));
let n = 0;
const file = (body: string) => { const p = join(dir, `s${n++}.json`); writeFileSync(p, body); return p; };
// fake token shape, assembled so no token-looking literal sits in the source
const FAKE = "1234567890" + ":" + "A".repeat(35);
const TOKENISH = /\d{6,}:[A-Za-z0-9_-]{20,}/;

test("statusLine: ok:false → line with since (ET), failures, redacted error", () => {
  const p = file(JSON.stringify({ ok: false, lastError: `network error https://api.telegram.org/bot${FAKE}/sendMessage ${FAKE}`, since: "2026-12-04T14:05:00Z", failures: 7, updatedAt: "x" }));
  const l = telegramStatusLine(p)!;
  assert.match(l, /^⚠ Telegram 推送失败：12-04 09:05 ET 起，7 次，network error /);
  assert.doesNotMatch(l, TOKENISH);
  assert.doesNotMatch(l, /已跳过/);
});

test("statusLine: skipped → adds skip count and last skipped (ET + headline)", () => {
  const p = file(JSON.stringify({ ok: false, lastError: "line 9 skipped after 3× 400: Bad Request", since: "2026-12-04T14:05:00Z", failures: 3, skipped: 2, lastSkipped: { lineNo: 9, at: "2026-12-04T15:00:00Z", headline: "Fed holds rates" } }));
  assert.equal(telegramStatusLine(p), "⚠ Telegram 推送失败：12-04 09:05 ET 起，3 次，line 9 skipped after 3× 400: Bad Request，已跳过 2 条（最近：12-04 10:00 ET Fed holds rates）");
});

test("statusLine: missing fields → 数据缺失; long error truncated", () => {
  assert.equal(telegramStatusLine(file('{"ok":false}')), "⚠ Telegram 推送失败：数据缺失 起，数据缺失 次，数据缺失");
  assert.equal(telegramStatusLine(file('{"ok":false,"skipped":1}')), "⚠ Telegram 推送失败：数据缺失 起，数据缺失 次，数据缺失，已跳过 1 条（最近：数据缺失 数据缺失）");
  const l = telegramStatusLine(file(JSON.stringify({ ok: false, lastError: "x".repeat(500), since: "2026-12-04T14:05:00Z", failures: 3 })))!;
  const err = l.split("，").at(-1)!;
  assert.equal(err.length, STATUS_ERROR_MAX);
  assert.ok(err.endsWith("…"));
});

test("statusLine: absent for ok:true (even with skipped), missing, corrupt, non-object", () => {
  assert.equal(telegramStatusLine(file('{"ok":true,"skipped":1,"lastSkipped":{"lineNo":1,"at":null,"headline":"h"}}')), null);
  assert.equal(telegramStatusLine(join(dir, "nope.json")), null);
  assert.equal(telegramStatusLine(file("{not json")), null);
  assert.equal(telegramStatusLine(file("[false]")), null);
  assert.equal(telegramStatusLine(file('{"ok":"false"}')), null);
});

test("statusLine: ALPHA_TELEGRAM_STATUS env is the default path", () => {
  const p = file('{"ok":false,"failures":4}');
  const prev = process.env.ALPHA_TELEGRAM_STATUS;
  process.env.ALPHA_TELEGRAM_STATUS = p;
  try { assert.match(telegramStatusLine() ?? "", /4 次/); } finally { if (prev === undefined) delete process.env.ALPHA_TELEGRAM_STATUS; else process.env.ALPHA_TELEGRAM_STATUS = prev; }
});

test("withStatusLine: prefix + blank line, no-op on null (the brief.ts / alerts.ts wiring)", () => {
  assert.equal(withStatusLine("# brief\n", "⚠ x"), "⚠ x\n\n# brief\n");
  assert.equal(withStatusLine("", "⚠ x"), "⚠ x\n\n");
  assert.equal(withStatusLine("# brief\n", null), "# brief\n");
});

test("statusLine: ok:true + a skip < 24 h old → skip line (ET); ≥ 24 h or no skippedAt → null; ok:false unchanged", () => {
  const now = new Date("2026-12-04T17:00:00Z");
  const body = (skippedAt: string | undefined, ok = true) => file(JSON.stringify({ ok, skipped: 2, lastSkipped: { lineNo: 9, at: "2026-12-04T14:00:00Z", headline: `Fed holds ${FAKE}`, ...(skippedAt ? { skippedAt } : {}) }, updatedAt: "x" }));
  const l = telegramStatusLine(body("2026-12-04T15:00:00Z"), now);
  assert.equal(l, "⚠ Telegram 推送：24 小时内跳过 2 条（最近：12-04 09:00 ET Fed holds <redacted>，12-04 10:00 ET 跳过）");
  assert.equal(telegramStatusLine(body("2026-12-03T16:00:00Z"), now), null, "25 h ago");
  assert.equal(telegramStatusLine(body(undefined), now), null);
  assert.equal(telegramStatusLine(body("garbage"), now), null);
  assert.match(telegramStatusLine(body("2026-12-04T15:00:00Z", false), now) ?? "", /^⚠ Telegram 推送失败：数据缺失 起，数据缺失 次，数据缺失，已跳过 2 条（最近：12-04 09:00 ET Fed holds <redacted>）$/);
});
