import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTelegramEnv, parseEnvText, redact } from "../src/notify/telegramEnv.ts";
import { backoffMs, sendMessage, type SendResult } from "../src/notify/telegram.ts";
import { etShort, formatAlert, formatTest, hardSplit, MISSING } from "../src/notify/format.ts";
import { newState, processPending } from "../src/notify/notifier.ts";

const TOKEN = "123456789:AAH_fake-TOKEN_abcdefghijklmnopqrstu", CHAT = "987654321";
const temps: string[] = [];
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "alpha-tg-")); temps.push(d); return d; };
const clean = (s: string) => { assert.ok(!s.includes(TOKEN), `token leaked: ${s}`); assert.ok(!s.includes(CHAT), `chat id leaked: ${s}`); assert.ok(!s.includes("AAH_fake"), `token part leaked: ${s}`); };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("redact: secrets, bot<token> paths, API URLs, bare token shape; empty secrets ignored", () => {
  assert.equal(redact(`x ${TOKEN} y ${CHAT}`, [TOKEN, CHAT, ""]), "x <redacted> y <redacted>");
  assert.equal(redact(`GET https://api.telegram.org/bot${TOKEN}/sendMessage failed`), "GET https://api.telegram.org/bot<redacted>/sendMessage failed");
  assert.equal(redact(`path /bot${TOKEN}/x`), "path /bot<redacted>/x");
  assert.equal(redact(`api.telegram.org/botWHATEVER-else rest`), "api.telegram.org/bot<redacted> rest");
  assert.equal(redact(`tok ${TOKEN}`), "tok <redacted>");
  assert.equal(redact("nothing secret here", []), "nothing secret here");
  assert.equal(redact("a.b*c", ["a.b*c"]), "<redacted>"); // regex metachars escaped
});

test("loadTelegramEnv: export, quotes, comments, blank lines; missing key error names the key, never values", () => {
  const d = tmp(), p = join(d, "telegram.env");
  writeFileSync(p, `# telegram\n\nexport TELEGRAM_BOT_TOKEN="${TOKEN}"\nTELEGRAM_CHAT_ID='${CHAT}'\nOTHER=x # note\n`);
  chmodSync(p, 0o600);
  assert.deepEqual(loadTelegramEnv(p), { token: TOKEN, chatId: CHAT }, "mode 600 → no warning");
  chmodSync(p, 0o640);
  const w = loadTelegramEnv(p);
  assert.equal(w.token, TOKEN, "never refused");
  assert.equal(w.warning, `telegram env ${p} has mode 0640 (group/other access); chmod 600 recommended`);
  assert.ok(!w.warning!.includes(TOKEN) && !w.warning!.includes(CHAT));
  assert.equal(parseEnvText("A=1 # c\nB = 2\n").A, "1");
  writeFileSync(p, `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
  assert.throws(() => loadTelegramEnv(p), (e: Error) => { assert.match(e.message, /TELEGRAM_CHAT_ID/); assert.match(e.message, new RegExp(p)); assert.ok(!e.message.includes("TELEGRAM_BOT_TOKEN")); clean(e.message); return true; });
  writeFileSync(p, `TELEGRAM_CHAT_ID=${CHAT}\n`);
  assert.throws(() => loadTelegramEnv(p), (e: Error) => { assert.match(e.message, /missing TELEGRAM_BOT_TOKEN$/); clean(e.message); return true; });
  assert.throws(() => loadTelegramEnv(join(d, "nope.env")), /nope\.env.*TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID/);
});

test("sendMessage: POST shape (plain text, previews off), ok result", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const r = await sendMessage({ token: TOKEN, chatId: CHAT, text: "hi", fetchImpl: (async (url: string, init: RequestInit) => { seen = { url, init }; return json(200, { ok: true, result: { message_id: 42 } }); }) as typeof fetch });
  assert.equal(r.ok, true); assert.equal(r.ok && r.messageId, 42);
  assert.equal(seen!.url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  assert.equal(seen!.init.method, "POST");
  assert.deepEqual(JSON.parse(String(seen!.init.body)), { chat_id: CHAT, text: "hi", link_preview_options: { is_disabled: true } });
  clean(JSON.stringify(r));
});

test("sendMessage: network error with full URL, 400 and 429 descriptions are redacted; permanent / retry_after", async () => {
  const url = `https://api.telegram.org/bot${TOKEN}/sendMessage`;
  const net = await sendMessage({ token: TOKEN, chatId: CHAT, text: "x", fetchImpl: (async () => { throw new TypeError(`fetch failed for ${url} chat ${CHAT}`, { cause: new Error(`connect ECONNREFUSED ${url}`) }); }) as typeof fetch });
  const bad = await sendMessage({ token: TOKEN, chatId: CHAT, text: "x", fetchImpl: (async () => json(400, { ok: false, error_code: 400, description: `Bad Request: chat ${CHAT} not found (bot${TOKEN})` })) as typeof fetch });
  const lim = await sendMessage({ token: TOKEN, chatId: CHAT, text: "x", fetchImpl: (async () => json(429, { ok: false, description: `Too Many Requests: retry after 7 ${url}`, parameters: { retry_after: 7 } })) as typeof fetch });
  const srv = await sendMessage({ token: TOKEN, chatId: CHAT, text: "x", fetchImpl: (async () => new Response(`oops ${TOKEN}`, { status: 502 })) as typeof fetch });
  for (const r of [net, bad, lim, srv]) { assert.equal(r.ok, false); clean(JSON.stringify(r)); }
  assert.ok(!net.ok && net.status === "error" && !net.permanent && /<redacted>/.test(net.description));
  assert.ok(!bad.ok && bad.status === 400 && bad.permanent);
  assert.ok(!lim.ok && lim.status === 429 && !lim.permanent && lim.retryAfterS === 7);
  assert.ok(!srv.ok && srv.status === 502 && !srv.permanent);
  const u = await sendMessage({ token: TOKEN, chatId: CHAT, text: "x", fetchImpl: (async () => json(401, { ok: false, description: "Unauthorized" })) as typeof fetch });
  assert.ok(!u.ok && u.permanent);
});

test("backoffMs: retry_after wins (+250 ms); else 2 s doubling capped at 5 min", () => {
  assert.equal(backoffMs(1), 2000); assert.equal(backoffMs(2), 4000); assert.equal(backoffMs(3), 8000);
  assert.equal(backoffMs(20), 300_000);
  assert.equal(backoffMs(5, 7), 7250); assert.equal(backoffMs(1, 0), 250);
});

const ROW = { at: "2026-12-04T15:05:00.000Z", score: 77, headline: "Fed signals pause", topics: ["fed", "rates"], watch: ["TLT", "SPY"], sources: ["Reuters", "CNBC"], stances: ["center"], firstSeen: "2026-07-04T16:30:00Z", lastSeen: "2026-12-04T15:00:00Z", escalation: true, links: [{ source: "Reuters", title: "Fed signals pause", url: "https://r.example/1" }, { source: "CNBC", title: "Powell: wait and see", url: "https://c.example/2" }], quote: "We will wait.", note: "原文照录" };

test("formatAlert: Chinese labels, ET times (EDT + EST), 推断, escalation, quote/note, all links", () => {
  const [m, ...rest] = formatAlert(ROW);
  assert.equal(rest.length, 0);
  assert.deepEqual(m!.split("\n"), [
    "🚨 Alpha 警报（⬆️ 升级）", "分数 77（规则打分）", "Fed signals pause", "主题（推断）：fed、rates", "关注（推断）：TLT、SPY", "来源（2）：Reuters、CNBC",
    "首见 07-04 12:30 ET · 最近 12-04 10:00 ET · 写入 12-04 10:05 ET", "原文：“We will wait.”", "注：原文照录", "链接：", "- Reuters: https://r.example/1", "- CNBC｜Powell: wait and see: https://c.example/2",
  ]);
  assert.equal(etShort("2026-03-08T07:30:00Z"), "03-08 03:30 ET"); // DST starts 2026-03-08 02:00 EST
  assert.equal(etShort("2026-03-08T06:30:00Z"), "03-08 01:30 ET");
  assert.ok(!formatAlert({ ...ROW, escalation: false })[0]!.includes("升级"));
});

test("formatAlert: missing / malformed fields → 数据缺失, nothing invented", () => {
  const m = formatAlert({ score: "high", topics: "x", firstSeen: "not a date", links: [{ url: 5 }] })[0]!;
  assert.match(m, /^🚨 Alpha 警报\n分数 数据缺失（规则打分）\n数据缺失\n主题（推断）：数据缺失\n关注（推断）：数据缺失\n来源（数据缺失）：数据缺失\n首见 数据缺失 · 最近 数据缺失 · 写入 数据缺失\n链接：\n- 数据缺失: 数据缺失$/);
  assert.ok(!m.includes("原文") && !m.includes("注："));
  const e = formatAlert({})[0]!;
  assert.ok(e.includes(`链接：${MISSING}`));
  assert.ok(formatAlert(null)[0]!.includes(MISSING));
  assert.ok(formatAlert({ ...ROW, watch: [], links: [] })[0]!.includes("关注（推断）：无"));
});

test("formatAlert: 10,000-char quote → chunks ≤ 4000 with (i/n) prefixes, no lost text, no broken surrogate pair", () => {
  const quote = "😀a".repeat(3333) + "b"; // 10,000 UTF-16 units, pairs straddle every boundary parity
  const chunks = formatAlert({ ...ROW, quote });
  assert.ok(chunks.length >= 3);
  const n = chunks.length;
  chunks.forEach((c, i) => {
    assert.ok(c.length <= 4000, `chunk ${i} is ${c.length}`);
    assert.ok(c.startsWith(`(${i + 1}/${n}) `));
    const body = c.slice(`(${i + 1}/${n}) `.length);
    assert.ok(!/[\ud800-\udbff]$/.test(body) && !/^[\udc00-\udfff]/.test(body), `chunk ${i} splits a surrogate pair`);
  });
  const joined = chunks.map((c, i) => c.slice(`(${i + 1}/${n}) `.length)).join("\n").replace(/\n/g, "");
  assert.ok(joined.includes(quote), "quote survives intact");
  assert.equal(joined, formatAlert({ ...ROW, quote }, { max: 100_000 })[0]!.replace(/\n/g, ""));
  for (const p of hardSplit("😀".repeat(5), 3)) assert.ok(!/[\ud800-\udbff]$/.test(p));
});

test("formatTest: ET timestamp, not an alert", () => {
  assert.equal(formatTest(new Date("2026-12-04T15:05:09Z")), "Alpha 测试消息 · 2026-12-04 10:05:09 ET · box 通知器连通性测试（不是警报）");
});

test("status file: 3 consecutive failures → telegram-status.json (redacted, failures 3, since = first failure); success removes it", async () => {
  const d = tmp(), jsonl = join(d, "journal/alerts.jsonl"), cursorPath = join(d, "journal/telegram-push-cursor.json"), statusPath = join(d, "run/telegram-status.json");
  mkdirSync(join(d, "journal")); writeFileSync(jsonl, "");
  const logs: string[] = [], st = newState();
  let t = Date.parse("2026-12-04T15:00:00Z"), fail = true;
  const sends: string[] = [];
  const send = async (text: string): Promise<SendResult> => {
    sends.push(text);
    return fail ? { ok: false, status: 429, retryAfterS: 3, permanent: false, description: `Too Many Requests bot${TOKEN} chat ${CHAT} https://api.telegram.org/bot${TOKEN}/sendMessage`, ms: 1 } : { ok: true, messageId: 1, ms: 1 };
  };
  const run = () => processPending({ jsonl, cursorPath, statusPath, send, now: () => new Date(t), log: (m) => logs.push(m), state: st, secrets: [TOKEN, CHAT] });
  await run(); // init at EOF
  writeFileSync(jsonl, JSON.stringify(ROW) + "\n", { flag: "a" });
  const first = new Date(t).toISOString();
  for (let i = 1; i <= 3; i++) {
    const r = await run(); assert.equal(r.pending, true);
    assert.equal(st.nextTryAt - t, 3250, "retry_after honored");
    const early = await run(); assert.equal(early.note, "backoff"); // not retried before the backoff elapses
    assert.equal(existsSync(statusPath), i >= 3);
    t += 3250;
  }
  const status = JSON.parse(readFileSync(statusPath, "utf8"));
  assert.equal(status.ok, false); assert.equal(status.failures, 3); assert.equal(status.since, first);
  assert.match(status.lastError, /^429 Too Many Requests/);
  fail = false;
  const r = await run();
  assert.equal(r.sent, 1); assert.equal(existsSync(statusPath), false);
  assert.equal(sends.length, 4);
  for (const s of [...logs, readFileSync(cursorPath, "utf8"), JSON.stringify(status)]) clean(s);
  assert.ok(logs.some((l) => /sent line 1 chunks=1 at=2026-12-04T15:05:00.000Z firstSeen=2026-07-04T16:30:00Z detectedAt=\S+ okAt=\S+ lag_at_ok=\S+s lag_detected_ok=\d+\.\ds lag_firstSeen_ok=\S+s/.test(l)), logs.join("\n"));
  assert.ok(!logs.some((l) => l.includes("We will wait")), "message text never logged");
  assert.deepEqual(readdirSync(join(d, "journal")).filter((f) => f.endsWith(".tmp")), []);
});
