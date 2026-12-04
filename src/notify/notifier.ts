/**
 * Core of scripts/telegram-notifier.ts: deliver new complete lines of alerts.jsonl to Telegram, in order, AT LEAST ONCE.
 * Crash window: if the process dies after Telegram accepted the last chunk of a line but before the cursor file was
 * renamed into place (milliseconds), that one alert is sent again after the restart. Lines are never silently dropped,
 * except poison-400 lines (skipped and flagged) and backlog digests (collapsed into one "skipped N" line).
 * The cursor only advances (and is saved) after ALL chunks of a line were accepted; a failed chunk
 * is retried later (backoffMs, honoring retry_after) and chunks already accepted are never resent within the process.
 */
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { advance, initAtEof, loadCursor, readNew, saveCursor, verify, type Cursor } from "./cursor.ts";
import { formatAlert } from "./format.ts";
import { backoffMs, type SendResult } from "./telegram.ts";
import { redact } from "./telegramEnv.ts";

export const FAIL_STATUS_AFTER = 3;

export interface NotifierState {
  cursor: Cursor | null;
  verified: boolean;
  lastStat: string; // "size:mtimeMs" at the last verify
  /** per line (startOffset:sha) → chunks already accepted by Telegram */
  progress: Map<string, number>;
  /** per line → when the notifier first read it */
  detected: Map<string, string>;
  failures: number;
  failSince: string | null;
  attempt: number;
  nextTryAt: number;
  jsonlMissingLogged: boolean;
}
export const newState = (): NotifierState => ({ cursor: null, verified: false, lastStat: "", progress: new Map(), detected: new Map(), failures: 0, failSince: null, attempt: 0, nextTryAt: 0, jsonlMissingLogged: false });

export interface ProcessOpts {
  jsonl: string;
  cursorPath: string;
  statusPath: string;
  send: (text: string) => Promise<SendResult>;
  now?: () => Date;
  log: (m: string) => void;
  state?: NotifierState;
  /** extra values to redact (token, chat id) in status/log text */
  secrets?: string[];
  maxLines?: number;
}
export interface ProcessResult { sent: number; skipped: number; pending: boolean; note?: string }

export function writeJsonAtomic(p: string, body: unknown): void {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(body) + "\n"); renameSync(tmp, p);
}
export const removeStatus = (p: string) => { try { rmSync(p, { force: true }); } catch { /* ignore */ } };

const statKey = (f: string) => { try { const s = statSync(f); return `${s.size}:${s.mtimeMs}`; } catch { return "missing"; } };
const lag = (from: unknown, to: Date) => { const t = typeof from === "string" ? Date.parse(from) : NaN; return Number.isFinite(t) ? ((to.getTime() - t) / 1000).toFixed(1) : "na"; };
const short = (s: unknown, n = 80) => { const t = typeof s === "string" ? s.replace(/\s+/g, " ") : "数据缺失"; return t.length > n ? `${t.slice(0, n)}…` : t; };

/** load the cursor, or (first run / corrupt cursor) start at EOF without sending anything; returns false when it just initialized */
export function ensureCursor(o: Pick<ProcessOpts, "jsonl" | "cursorPath" | "log" | "now">, st: NotifierState): boolean {
  if (st.cursor) return true;
  const now = o.now?.() ?? new Date();
  const l = loadCursor(o.cursorPath);
  if (l.cursor) { st.cursor = l.cursor; st.verified = false; return true; }
  st.cursor = initAtEof(o.jsonl, now); st.verified = true; st.lastStat = statKey(o.jsonl);
  saveCursor(o.cursorPath, st.cursor);
  o.log(`${l.error ? `${l.error} → ` : "no cursor → "}start at EOF (line ${st.cursor.lineCount}, byte ${st.cursor.byteOffset}); nothing sent`);
  return false;
}

export async function processPending(o: ProcessOpts): Promise<ProcessResult> {
  const st = o.state ?? newState(), now = () => o.now?.() ?? new Date(), secrets = o.secrets ?? [];
  const log = (m: string) => o.log(redact(m, secrets));
  if (!existsSync(o.jsonl) && existsSync(o.cursorPath)) {
    if (!st.jsonlMissingLogged) { log(`jsonl ${o.jsonl} missing; waiting`); st.jsonlMissingLogged = true; }
    return { sent: 0, skipped: 0, pending: false, note: "jsonl missing" };
  }
  st.jsonlMissingLogged = false;
  if (!ensureCursor({ ...o, log }, st)) return { sent: 0, skipped: 0, pending: false, note: "init" };
  const sk = statKey(o.jsonl);
  if (!st.verified || sk !== st.lastStat) {
    const v = verify(o.jsonl, st.cursor!, now());
    st.lastStat = sk; st.verified = true;
    if (v.status !== "ok") {
      st.cursor = v.cursor; saveCursor(o.cursorPath, v.cursor); st.progress.clear(); st.detected.clear();
      log(`cursor ${v.status}: ${v.reason}`);
      if (v.status === "reset") return { sent: 0, skipped: 0, pending: false, note: "reset" };
    }
  }
  if (now().getTime() < st.nextTryAt) return { sent: 0, skipped: 0, pending: true, note: "backoff" };
  let sent = 0, skipped = 0;
  for (const e of readNew(o.jsonl, st.cursor!, o.maxLines ?? 50)) {
    const key = `${e.startOffset}:${e.sha256}`;
    if (!st.detected.has(key)) st.detected.set(key, now().toISOString());
    let row: unknown;
    try { row = JSON.parse(e.line); } catch { row = undefined; }
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      log(`skip malformed line ${e.lineNo}`);
      st.cursor = advance(st.cursor!, e, now()); saveCursor(o.cursorPath, st.cursor); st.detected.delete(key); skipped++;
      continue;
    }
    const chunks = formatAlert(row);
    for (let i = st.progress.get(key) ?? 0; i < chunks.length; i++) {
      let r: SendResult;
      try { r = await o.send(chunks[i]!); }
      catch (err) { r = { ok: false, status: "error", permanent: false, description: (err as Error)?.message ?? String(err), ms: 0 }; }
      if (r.ok) {
        st.progress.set(key, i + 1);
        if (st.failures) log(`send recovered after ${st.failures} failure(s)`);
        st.failures = 0; st.failSince = null; st.attempt = 0; st.nextTryAt = 0;
        removeStatus(o.statusPath);
        continue;
      }
      const t = now(), desc = redact(r.description, secrets);
      st.failures++; st.attempt++; st.failSince ??= t.toISOString();
      const wait = backoffMs(st.attempt, r.retryAfterS);
      st.nextTryAt = t.getTime() + wait;
      log(`send failed line ${e.lineNo} chunk ${i + 1}/${chunks.length}: ${r.status}${r.permanent ? " (permanent)" : ""} ${desc}; retry in ${(wait / 1000).toFixed(1)} s (failure ${st.failures})`);
      if (st.failures >= FAIL_STATUS_AFTER) writeJsonAtomic(o.statusPath, { ok: false, lastError: `${r.status} ${desc}`, since: st.failSince, failures: st.failures, updatedAt: t.toISOString() });
      return { sent, skipped, pending: true, note: "send failed" };
    }
    const okAt = now(), detectedAt = st.detected.get(key)!, a = row as Record<string, unknown>;
    log(`sent line ${e.lineNo} chunks=${chunks.length} at=${String(a.at ?? "na")} firstSeen=${String(a.firstSeen ?? "na")} detectedAt=${detectedAt} okAt=${okAt.toISOString()} lag_at_ok=${lag(a.at, okAt)}s lag_detected_ok=${lag(detectedAt, okAt)}s lag_firstSeen_ok=${lag(a.firstSeen, okAt)}s score=${typeof a.score === "number" ? a.score : "na"} headline="${short(a.headline)}"`);
    st.cursor = advance(st.cursor!, e, okAt); saveCursor(o.cursorPath, st.cursor);
    st.progress.delete(key); st.detected.delete(key); sent++;
  }
  return { sent, skipped, pending: false };
}
