// Shared offline rig for processPending tests (in-memory sender, fake clock). Never talks to Telegram.
import { after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newState, processPending } from "../src/notify/notifier.ts";
import type { SendResult } from "../src/notify/telegram.ts";

export const TOKEN = "123456789:AAH_fake-TOKEN_abcdefghijklmnopqrstu", CHAT = "987654321";
export const T0 = Date.parse("2026-12-04T15:00:00Z"); // 10:00 ET
const temps: string[] = [];
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
export const clean = (s: string) => { assert.ok(!s.includes(TOKEN) && !s.includes(CHAT) && !s.includes("AAH_fake"), `secret leaked: ${s}`); };

export type Answer = (text: string, n: number) => SendResult | Promise<SendResult>;
export const OK: SendResult = { ok: true, messageId: 1, ms: 1 };

export async function rig(answer: Answer = () => OK, extra: { paceMs?: number } = { paceMs: 0 }) {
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
export const row = (headline: string, at = new Date(T0).toISOString()) => ({ at, score: 70, headline, links: [] });
export const headlineOf = (text: string) => text.split("\n")[2];
export const bad400: SendResult = { ok: false, status: 400, permanent: true, description: `Bad Request: message text is empty bot${TOKEN} chat ${CHAT}`, ms: 1 };

export const ET = (iso: number) => new Date(iso).toISOString();
