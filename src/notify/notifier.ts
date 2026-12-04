/**
 * Core of scripts/telegram-notifier.ts: deliver new complete lines of alerts.jsonl to Telegram, in order, AT LEAST ONCE.
 * Crash window: if the process dies after Telegram accepted the last chunk of a line but before the cursor file was
 * renamed into place (milliseconds), that one alert is sent again after the restart. Lines are never silently dropped,
 * except poison-400 lines (skipped and flagged, only once the skip notice was accepted) and backlog digests (collapsed into one "skipped N" line).
 * The cursor only advances (and is saved) after ALL chunks of a line were accepted; a failed chunk
 * is retried later (backoffMs, honoring retry_after) and chunks already accepted are never resent within the process.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { advance, eofStart, initAtEof, loadCursor, readNew, saveCursor, verify, type Cursor } from "./cursor.ts";
import { etShort, formatAlert } from "./format.ts";
import { backoffMs, type SendResult } from "./telegram.ts";
import { redact } from "./telegramEnv.ts";
import { SKIP_VISIBLE_MS } from "./statusLine.ts"; // a skip stays visible (status file + status line) this long

export { SKIP_VISIBLE_MS };

export const FAIL_STATUS_AFTER = 3;
/** a line answered a line-specific 400 (see isLine400) this many times is skipped and flagged, once the skip notice is accepted */
export const POISON_TRIES = 3;
/** 400 descriptions that hit EVERY message (wrong/upgraded chat, no rights): global failures, never poison */
export const GLOBAL_400 = /chat not found|upgraded|migrate_to_chat_id|not enough rights|PEER_ID|CHAT_WRITE_FORBIDDEN/i;
/** true only for a 400 about this message itself (a poison candidate); chat-wide 400s and every other failure are global */
export const isLine400 = (r: Extract<SendResult, { ok: false }>): boolean => r.status === 400 && !r.migrateToChatId && !GLOBAL_400.test(r.description);
/** backlog: rows whose `at` is older than this are collapsed into one digest line */
export const BACKLOG_AGE_MS = 30 * 60_000;
/** backlog: at most this many fresh rows are sent individually per pass; older ones are collapsed */
export const BACKLOG_MAX_LINES = 10;
/** pause between consecutive Telegram sends within one pass */
export const PACE_MS = 1100;
/** pending lines scanned per pass for the backlog decision */
export const BACKLOG_SCAN = 5000;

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
  /** per line (startOffset:sha) → 400 answers so far */
  poison: Map<string, number>;
  /** lines skipped after POISON_TRIES × 400 within the last SKIP_VISIBLE_MS (= skipTimes.length) */
  skipped: number;
  /** when each of those skips happened (ms) */
  skipTimes: number[];
  /** most recent skip (headline redacted); null once older than SKIP_VISIBLE_MS */
  lastSkipped: { lineNo: number; at: string | null; headline: string; skippedAt: string } | null;
}
export const newState = (): NotifierState => ({ cursor: null, verified: false, lastStat: "", progress: new Map(), detected: new Map(), failures: 0, failSince: null, attempt: 0, nextTryAt: 0, jsonlMissingLogged: false, poison: new Map(), skipped: 0, skipTimes: [], lastSkipped: null });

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
  /** overrides for tests (defaults: the exported constants; delay = setTimeout) */
  backlogAgeMs?: number;
  backlogMaxLines?: number;
  backlogScan?: number;
  paceMs?: number;
  delay?: (ms: number) => Promise<void>;
}
export interface ProcessResult { sent: number; skipped: number; pending: boolean; note?: string; collapsed?: number }

export function writeJsonAtomic(p: string, body: unknown): void {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(body) + "\n"); renameSync(tmp, p);
}
export const removeStatus = (p: string) => { try { rmSync(p, { force: true }); } catch { /* ignore */ } };

/** drop skips older than SKIP_VISIBLE_MS */
const pruneSkips = (st: NotifierState, nowMs: number) => {
  st.skipTimes = st.skipTimes.filter((x) => nowMs - x < SKIP_VISIBLE_MS); st.skipped = st.skipTimes.length;
  if (!st.skipped) st.lastSkipped = null;
};
/** status after a success: {ok:true, skipped, lastSkipped} while a skip is < 24 h old (evidence), else no file */
function writeOkStatus(statusPath: string, st: NotifierState, now: Date): void {
  pruneSkips(st, now.getTime());
  if (st.skipped > 0) writeJsonAtomic(statusPath, { ok: true, skipped: st.skipped, lastSkipped: st.lastSkipped, updatedAt: now.toISOString() });
  else removeStatus(statusPath);
}
/**
 * Daemon start / env recovery: a failure in a status file left behind is stale (failure counts live in the process),
 * but a skip < 24 h old is kept as {ok:true, skipped, lastSkipped} and carried into `st`; otherwise the file is removed.
 */
export function carrySkips(statusPath: string, st: NotifierState, now: Date = new Date()): void {
  try {
    const s = JSON.parse(readFileSync(statusPath, "utf8")) as { skipped?: unknown; lastSkipped?: Record<string, unknown> | null };
    const ls = s?.lastSkipped, t = typeof ls?.skippedAt === "string" ? Date.parse(ls.skippedAt) : NaN;
    const n = typeof s.skipped === "number" && Number.isInteger(s.skipped) && s.skipped > 0 ? s.skipped : 1;
    if (ls && Number.isFinite(t) && t <= now.getTime() && !st.lastSkipped) {
      st.lastSkipped = { lineNo: Number(ls.lineNo) || 0, at: typeof ls.at === "string" ? ls.at : null, headline: redact(String(ls.headline ?? "")), skippedAt: String(ls.skippedAt) };
      st.skipTimes = Array.from({ length: n }, () => t);
    }
  } catch { /* missing / corrupt: nothing to carry */ }
  writeOkStatus(statusPath, st, now);
}

const statKey = (f: string) => { try { const s = statSync(f); return `${s.size}:${s.mtimeMs}`; } catch { return "missing"; } };
const lag = (from: unknown, to: Date) => { const t = typeof from === "string" ? Date.parse(from) : NaN; return Number.isFinite(t) ? ((to.getTime() - t) / 1000).toFixed(1) : "na"; };
/** drop lone UTF-16 surrogates (Telegram 400s on them) and turn control chars into spaces */
export const sanitizeText = (s: string): string =>
  s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "").replace(/[\u0000-\u001F\u007F-\u009F]/g, " ");
const short = (s: unknown, n = 80) => { const t = typeof s === "string" ? s.replace(/\s+/g, " ") : "数据缺失"; return t.length > n ? `${t.slice(0, n)}…` : t; };

/** load the cursor, or (first run / corrupt cursor) start at EOF without sending anything; returns false when it just initialized */
export function ensureCursor(o: Pick<ProcessOpts, "jsonl" | "cursorPath" | "log" | "now">, st: NotifierState): boolean {
  if (st.cursor) return true;
  const now = o.now?.() ?? new Date();
  const l = loadCursor(o.cursorPath);
  if (l.cursor) { st.cursor = l.cursor; st.verified = false; return true; }
  const c = initAtEof(o.jsonl, now);
  st.cursor = { ...c, eofStartAt: now.toISOString(), eofStartLine: c.lineCount }; st.verified = true; st.lastStat = statKey(o.jsonl);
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
      st.cursor = v.status === "reset" ? { ...v.cursor, eofStartAt: now().toISOString(), eofStartLine: v.cursor.lineCount } : { ...v.cursor, ...eofStart(st.cursor!) }; saveCursor(o.cursorPath, st.cursor); st.progress.clear(); st.detected.clear();
      log(`cursor ${v.status}: ${v.reason}`);
      if (v.status === "reset") return { sent: 0, skipped: 0, pending: false, note: "reset" };
    }
  }
  if (now().getTime() < st.nextTryAt) return { sent: 0, skipped: 0, pending: true, note: "backoff" };
  let sent = 0, skipped = 0, sends = 0, collapsed = 0;
  const pace = o.paceMs ?? PACE_MS, delay = o.delay ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** every Telegram call of this pass goes through here: paced, never throws */
  const send = async (text: string): Promise<SendResult> => {
    if (sends++ > 0 && pace > 0) await delay(pace);
    try { return await o.send(text); }
    catch (err) { return { ok: false, status: "error", permanent: false, description: (err as Error)?.message ?? String(err), ms: 0 }; }
  };
  const fail = (r: Extract<SendResult, { ok: false }>, what: string) => {
    const t = now(), desc = redact(r.description, secrets);
    st.failures++; st.attempt++; st.failSince ??= t.toISOString();
    const wait = backoffMs(st.attempt, r.retryAfterS);
    st.nextTryAt = t.getTime() + wait;
    log(`send failed ${what}: ${r.status}${r.permanent ? " (permanent)" : ""} ${desc}; retry in ${(wait / 1000).toFixed(1)} s (failure ${st.failures})`);
    if (st.failures >= FAIL_STATUS_AFTER) writeJsonAtomic(o.statusPath, { ok: false, lastError: `${r.status} ${desc}`, since: st.failSince, failures: st.failures, updatedAt: t.toISOString() });
  };
  const succeeded = () => {
    if (st.failures) log(`send recovered after ${st.failures} failure(s)`);
    st.failures = 0; st.failSince = null; st.attempt = 0; st.nextTryAt = 0;
    writeOkStatus(o.statusPath, st, now());
  };
  const forget = (key: string) => { st.progress.delete(key); st.detected.delete(key); st.poison.delete(key); };

  // backlog: everything before the newest `maxKeep` fresh rows is collapsed into one digest line (a contiguous prefix)
  const scanCap = o.backlogScan ?? BACKLOG_SCAN, maxKeep = o.backlogMaxLines ?? BACKLOG_MAX_LINES, ageMs = o.backlogAgeMs ?? BACKLOG_AGE_MS;
  let pending = readNew(o.jsonl, st.cursor!, scanCap);
  const ats = pending.map((e) => rowOf(e.line)?.at);
  const nowMs = now().getTime();
  const fresh: number[] = [];
  ats.forEach((at, i) => { const t = typeof at === "string" ? Date.parse(at) : NaN; if (!(Number.isFinite(t) && nowMs - t > ageMs)) fresh.push(i); });
  // a full scan means newer lines exist beyond it: collapse the whole scanned batch, the rest is decided next pass
  const cut = pending.length >= scanCap ? pending.length : fresh.length > maxKeep ? fresh[fresh.length - maxKeep]! : fresh.length ? fresh[0]! : pending.length;
  if (cut > 0) {
    const first = pending[0]!, last = pending[cut - 1]!;
    const text = `跳过 ${cut} 条较早警报（${etShort(ats[0])}–${etShort(ats[cut - 1])}），见 alerts.jsonl`;
    const r = await send(text);
    // any failure of the digest — a 400 included — never skips anything: the digest is retried/backed off like a global failure
    if (!r.ok) { fail(r, `digest of lines ${first.lineNo}-${last.lineNo}`); return { sent, skipped, pending: true, note: "send failed" }; }
    succeeded();
    st.cursor = advance(st.cursor!, last, now()); saveCursor(o.cursorPath, st.cursor);
    for (const e of pending.slice(0, cut)) forget(`${e.startOffset}:${e.sha256}`);
    collapsed = cut;
    log(`backlog: collapsed ${cut} line(s) ${first.lineNo}-${last.lineNo} (at ${String(ats[0] ?? "na")} … ${String(ats[cut - 1] ?? "na")}) into one digest`);
    pending = pending.slice(cut);
  }

  for (const e of pending.slice(0, o.maxLines ?? 50)) {
    const key = `${e.startOffset}:${e.sha256}`;
    if (!st.detected.has(key)) st.detected.set(key, now().toISOString());
    const row = rowOf(e.line);
    if (!row) {
      log(`skip malformed line ${e.lineNo}`);
      st.cursor = advance(st.cursor!, e, now()); saveCursor(o.cursorPath, st.cursor); forget(key); skipped++;
      continue;
    }
    const chunks = formatAlert(row);
    let poisoned = false;
    for (let i = st.progress.get(key) ?? 0; i < chunks.length; i++) {
      const r = await send(chunks[i]!);
      if (r.ok) { st.progress.set(key, i + 1); st.poison.delete(key); succeeded(); continue; }
      const where = `line ${e.lineNo} chunk ${i + 1}/${chunks.length}`;
      // chat-wide 400s (chat not found, upgraded group, no rights, …) and every non-400 are global: never counted, never skipped
      if (!isLine400(r)) { fail(r, where); return { sent, skipped, pending: true, note: "send failed" }; }
      const tries = (st.poison.get(key) ?? 0) + 1;
      st.poison.set(key, tries);
      if (tries < POISON_TRIES) { fail(r, where); return { sent, skipped, pending: true, note: "send failed" }; }
      // poison line: Telegram keeps rejecting this message (400). Tell the user FIRST; only an accepted notice lets us skip.
      const headline = sanitizeText(short(sanitizeText(redact(typeof row.headline === "string" ? row.headline : "数据缺失", secrets))));
      let n = await send(`⚠ Alpha：一条警报被 Telegram 拒绝（400）已跳过：${etShort(row.at)} ${sanitizeText(short(headline, 60))}，见 alerts.jsonl 第 ${e.lineNo} 行`);
      if (!n.ok && n.status === 400) {
        // the headline itself may be what Telegram rejects: fall back at once to a notice built only from fixed text, the
        // line number and the ET time. A 400 on THIS one cannot be about our content → chat-wide (handled below: kept, backed off)
        log(`skip notice for line ${e.lineNo} got 400 (${redact(n.description, secrets)}); sending the fixed-text fallback`);
        n = await send(`⚠ Alpha：alerts.jsonl 第 ${e.lineNo} 行的警报被 Telegram 拒绝（400）已跳过（${etShort(row.at)}）`);
      }
      if (!n.ok) {
        // the notice failing (any status, 400 included) means we cannot tell the user: global failure, the line stays at the head;
        // the poison count is kept, so the next pass retries the line normally first and only then the notice
        fail(n, `skip notice for line ${e.lineNo} (line kept, not skipped)`);
        return { sent, skipped, pending: true, note: "send failed" };
      }
      const t = now(), desc = redact(r.description, secrets);
      st.failures++; st.failSince ??= t.toISOString(); st.attempt = 0; st.nextTryAt = 0;
      st.skipTimes.push(t.getTime()); pruneSkips(st, t.getTime());
      st.lastSkipped = { lineNo: e.lineNo, at: typeof row.at === "string" ? row.at : null, headline, skippedAt: t.toISOString() };
      log(`skip line ${e.lineNo} after ${tries}× 400 at=${String(row.at ?? "na")} headline="${headline}": ${desc} (notice sent)`);
      st.cursor = advance(st.cursor!, e, t); saveCursor(o.cursorPath, st.cursor); forget(key); skipped++;
      writeJsonAtomic(o.statusPath, { ok: false, lastError: `line ${e.lineNo} skipped after ${tries}× 400: ${desc}`, since: st.failSince, failures: st.failures, skipped: st.skipped, lastSkipped: st.lastSkipped, updatedAt: t.toISOString() });
      poisoned = true;
      break;
    }
    if (poisoned) continue;
    const okAt = now(), detectedAt = st.detected.get(key)!, a = row;
    log(`sent line ${e.lineNo} chunks=${chunks.length} at=${String(a.at ?? "na")} firstSeen=${String(a.firstSeen ?? "na")} detectedAt=${detectedAt} okAt=${okAt.toISOString()} lag_at_ok=${lag(a.at, okAt)}s lag_detected_ok=${lag(detectedAt, okAt)}s lag_firstSeen_ok=${lag(a.firstSeen, okAt)}s score=${typeof a.score === "number" ? a.score : "na"} headline="${short(a.headline)}"`);
    st.cursor = advance(st.cursor!, e, okAt); saveCursor(o.cursorPath, st.cursor);
    forget(key); sent++;
  }
  return { sent, skipped, pending: false, ...(collapsed ? { collapsed } : {}) };
}

/** a JSON object row, or undefined (malformed / not an object) */
function rowOf(line: string): Record<string, unknown> | undefined {
  try { const r = JSON.parse(line) as unknown; return r && typeof r === "object" && !Array.isArray(r) ? r as Record<string, unknown> : undefined; } catch { return undefined; }
}
