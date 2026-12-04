/**
 * Telegram push for new alerts (data/journal/alerts.jsonl → the owner's phone). Long-running daemon.
 *   node scripts/telegram-notifier.ts [--dir <ALPHA_DIR>] [--jsonl <path>]   run (foreground)
 *   node scripts/telegram-notifier.ts --once                                  deliver what is pending, then exit
 *   node scripts/telegram-notifier.ts --test                                  send one test message, print the result, exit
 * Credentials: ALPHA_TELEGRAM_ENV (default /workspace/alpha-secrets/telegram.env) with TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID;
 * never logged (every log line is redacted). ALPHA_TELEGRAM_API_BASE overrides https://api.telegram.org (tests: local fake server). Missing/invalid env → data/run/telegram-status.json {ok:false} and a
 * retry every 60 s. Cursor: <journal>/telegram-push-cursor.json (first run starts at EOF and sends nothing).
 * Single instance: flock on <dir>/data/run/telegram-notifier.lock via a helper child (same pattern as scheduler.ts).
 * Heartbeat: <dir>/data/run/telegram-notifier.json {pid, startedAt, beat, jsonl} every 5 s.
 * Failures: after 3 consecutive failed sends <dir>/data/run/telegram-status.json {ok:false,…}; removed on success unless a
 * line was skipped < 24 h ago. A line answered a line-specific 400 three times is skipped once the skip notice is accepted
 * (status keeps {skipped, lastSkipped:{…, skippedAt}} for 24 h; ok:true after the next success); chat-wide 400s (GLOBAL_400)
 * are global failures and never skip anything; a backlog
 * (rows older than 30 min / beyond the newest 10) is collapsed into one digest line; sends are paced 1.1 s apart.
 * Log: <dir>/data/logs/telegram-YYYYMMDD.log (ET date), incl. per-alert lag (at→ok, detected→ok, firstSeen→ok).
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, watch, type FSWatcher } from "node:fs";
import { parseArgs } from "node:util";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTelegramEnv, redact, type TelegramEnv } from "../src/notify/telegramEnv.ts";
import { sendMessage } from "../src/notify/telegram.ts";
import { formatTest } from "../src/notify/format.ts";
import { carrySkips, ensureCursor, newState, processPending, writeJsonAtomic } from "../src/notify/notifier.ts";
import { ALERTS_JSONL } from "../src/storage/paths.ts";

export { processPending } from "../src/notify/notifier.ts";

const POLL_MS = 2_000, BEAT_MS = 5_000, ENV_RETRY_MS = 60_000;

/** ET calendar day for log file names */
export const etYmd = (d: Date) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d).map((x) => [x.type, x.value])); return `${p.year}${p.month}${p.day}`; };

/** paths the daemon uses; ALPHA_JOURNAL_DIR is respected (relative → under dir) like src/storage/paths.ts */
export function notifierPaths(dir: string, jsonlArg?: string, env: NodeJS.ProcessEnv = process.env) {
  const jd = env.ALPHA_JOURNAL_DIR || "data/journal";
  const jsonl = resolve(dir, jsonlArg ?? join(isAbsolute(jd) ? jd : join(dir, jd), ALERTS_JSONL));
  const run = join(dir, "data/run"), logs = join(dir, "data/logs");
  return { jsonl, run, logs, cursorPath: join(dirname(jsonl), "telegram-push-cursor.json"), statusPath: join(run, "telegram-status.json"), statePath: join(run, "telegram-notifier.json"), lockPath: join(run, "telegram-notifier.lock") };
}

async function main(): Promise<void> {
  const here = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { values } = parseArgs({ options: { dir: { type: "string" }, jsonl: { type: "string" }, once: { type: "boolean" }, test: { type: "boolean" } } });
  const dir = resolve(values.dir ?? process.env.ALPHA_DIR ?? here);
  const P = notifierPaths(dir, values.jsonl);
  let secrets: string[] = [];

  if (values.test) { // no lock, no daemon, never touches the cursor
    try {
      const env = loadTelegramEnv(); secrets = [env.token, env.chatId];
      if (env.warning) console.error(`warning: ${env.warning}`);
      const r = await sendMessage({ token: env.token, chatId: env.chatId, text: formatTest(new Date()) });
      if (r.ok) { console.log(`telegram test ok (message_id ${r.messageId ?? "?"}, ${r.ms} ms)`); process.exit(0); }
      console.error(redact(`telegram test failed: ${r.status} ${r.description}`, secrets)); process.exit(1);
    } catch (e) { console.error(redact(`telegram test failed: ${(e as Error).message}`, secrets)); process.exit(1); }
  }

  mkdirSync(P.run, { recursive: true }); mkdirSync(P.logs, { recursive: true });
  const log = (m: string) => {
    const d = new Date(), line = `${d.toISOString()} ${redact(m, secrets)}`;
    try { appendFileSync(join(P.logs, `telegram-${etYmd(d)}.log`), line + "\n"); } catch (e) { console.error(`${line} (log write failed: ${redact((e as Error).message, secrets)})`); }
    if (values.once) console.error(line);
  };

  // Single instance (see scheduler.ts): a helper child owns the flock fd for this process's whole life.
  const helper = spawn("flock", ["-n", "-o", "-E", "99", P.lockPath, "bash", "-c", 'echo LOCKED; while kill -0 "$0" 2>/dev/null; do sleep 1; done', String(process.pid)], { stdio: ["ignore", "pipe", "ignore"] });
  const lock = await new Promise<string>((res) => {
    let out = "";
    const timer = setTimeout(() => res("no answer from flock within 3 s"), 3_000);
    helper.stdout.on("data", (b: Buffer) => { out += b.toString(); if (out.includes("LOCKED")) { clearTimeout(timer); res("locked"); } });
    helper.on("exit", () => { clearTimeout(timer); res("busy"); });
    helper.on("error", (e) => { clearTimeout(timer); res(`flock failed: ${e.message}`); });
  });
  const statePid = () => { try { return (JSON.parse(readFileSync(P.statePath, "utf8")) as { pid?: number }).pid; } catch { return undefined; } };
  if (lock === "busy") { const p = statePid(); console.error(`notifier already running${p ? ` (pid ${p})` : ""}; lock ${P.lockPath} is held`); process.exit(0); }
  if (lock !== "locked") { console.error(`notifier: cannot take ${P.lockPath}: ${lock}`); helper.kill(); process.exit(1); }
  let stopping = false;
  helper.on("exit", (code, sig) => { if (stopping) return; log(`lock helper died (${sig ?? code}): lost ${P.lockPath}, exiting`); process.exit(1); });

  process.on("uncaughtException", (e) => log(`uncaught exception: ${e.stack ?? e.message}`));
  process.on("unhandledRejection", (e) => log(`unhandled rejection: ${e instanceof Error ? e.stack ?? e.message : String(e)}`));

  // failure counts live in this process: a status file left by a previous daemon would report a stale FAILED forever;
  // only a skip < 24 h old survives (as ok:true evidence, carried into this process's state)
  const st = newState();
  carrySkips(P.statusPath, st);
  const startedAt = new Date().toISOString();
  const beat = () => { try { writeJsonAtomic(P.statePath, { pid: process.pid, startedAt, beat: new Date().toISOString(), jsonl: P.jsonl }); } catch (e) { log(`heartbeat write failed: ${(e as Error).message}`); } };
  beat();
  const beatIv = setInterval(beat, BEAT_MS);
  log(`start pid ${process.pid} jsonl ${P.jsonl} cursor ${P.cursorPath}${values.once ? " (--once)" : ""}`);

  try { ensureCursor({ jsonl: P.jsonl, cursorPath: P.cursorPath, log }, st); } catch (e) { log(`cursor init failed: ${(e as Error).message}`); }

  let env: TelegramEnv | null = null, envFailSince: string | null = null, envWarned = false;
  const tryEnv = (): boolean => {
    try {
      env = loadTelegramEnv(); secrets = [env.token, env.chatId];
      if (env.warning && !envWarned) { envWarned = true; log(`warning: ${env.warning}`); }
      if (envFailSince) { carrySkips(P.statusPath, st); log("telegram env loaded"); }
      envFailSince = null; return true;
    } catch (e) {
      const msg = redact((e as Error).message, secrets);
      if (!envFailSince) { envFailSince = new Date().toISOString(); log(`telegram env unavailable: ${msg}; retrying every ${ENV_RETRY_MS / 1000} s`); }
      try { writeJsonAtomic(P.statusPath, { ok: false, lastError: `env: ${msg}`, since: envFailSince, failures: 0, updatedAt: new Date().toISOString() }); } catch { /* logged above */ }
      return false;
    }
  };
  const send = (text: string) => sendMessage({ token: env!.token, chatId: env!.chatId, text });
  const runOnce = () => processPending({ jsonl: P.jsonl, cursorPath: P.cursorPath, statusPath: P.statusPath, send, log, state: st, secrets });

  let timer: NodeJS.Timeout | undefined, busy = false, again = false, watcher: FSWatcher | undefined;
  const stop = (sig: string, code = 0) => {
    stopping = true; log(`stop on ${sig}`); clearInterval(beatIv); if (timer) clearTimeout(timer); watcher?.close();
    try { if (helper.pid) process.kill(helper.pid, "SIGTERM"); } catch { /* gone */ }
    try { if (statePid() === process.pid) rmSync(P.statePath); } catch { /* ignore */ }
    process.exit(code);
  };
  process.on("SIGTERM", () => stop("SIGTERM")); process.on("SIGINT", () => stop("SIGINT"));

  if (values.once) {
    if (!tryEnv()) stop("--once (env unavailable)", 1);
    const r = await runOnce(); // a failed send is not retried here: the cursor stays put, exit 1
    stop(`--once done (sent ${r.sent}, skipped ${r.skipped}${r.pending ? ", send failed" : ""})`, r.pending ? 1 : 0);
  }

  const schedule = (ms: number) => { if (timer) clearTimeout(timer); timer = setTimeout(loop, ms); };
  async function loop(): Promise<void> {
    if (stopping) return;
    if (busy) { again = true; return; }
    busy = true;
    try {
      if (!env && !tryEnv()) { schedule(ENV_RETRY_MS); return; }
      await runOnce();
    } catch (e) { log(`tick error: ${(e as Error).message}`); }
    finally { busy = false; }
    // retry a failed send at its backoff time (retry_after / doubling), not only on the next 2 s poll
    const wait = st.nextTryAt - Date.now();
    if (again) { again = false; schedule(0); } else if (env) schedule(wait > 0 ? Math.max(50, Math.min(POLL_MS, wait)) : POLL_MS);
  }
  try { // fast path only; the 2 s poll is the guarantee
    watcher = watch(dirname(P.jsonl), (_ev, f) => { if (env && f === basename(P.jsonl)) schedule(50); });
    watcher.on("error", () => { watcher?.close(); watcher = undefined; });
  } catch { /* directory missing: poll only */ }
  void loop();
}

if (import.meta.main) await main();
