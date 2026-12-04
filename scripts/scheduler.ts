/**
 * Alpha scheduler daemon (the box has no cron or systemd). Reads scripts/alpha.crontab, fires jobs on the ET wall clock.
 *   node scripts/scheduler.ts [--crontab scripts/alpha.crontab] [--dir <ALPHA_DIR>]   run (foreground; restore.sh detaches it)
 *   node scripts/scheduler.ts --next [N]                                              print next N fire times per job (ET) and exit
 *   node scripts/scheduler.ts --check                                                 parse the crontab and exit (0 ok)
 * Jobs run as `bash -c <command>` with cwd = ALPHA_DIR, detached; their stdout/stderr append to data/logs/scheduler-jobs.out. The daemon log is data/logs/scheduler-YYYYMMDD.log.
 * Single instance: the daemon holds flock on <ALPHA_DIR>/data/run/scheduler.lock (via a helper child) for its whole life;
 * a second start finds it held, prints "scheduler already running" and exits 0.
 * State: <ALPHA_DIR>/data/run/scheduler.json = {pid, startedAt, beat, crontab, dir}; beat is refreshed every 5 s (the
 * watchdog uses it only to spot a frozen daemon). data/run/scheduler.last = last processed minute (survives restarts).
 * Missed slots (stall, sleep, restart) are caught up within a per-job grace (scripts/lib/schedLoop.ts: 15 min for
 * run-0730/poll/close/bars, 3 min otherwise), coalesced to one run per job; older slots are logged as skipped.
 */
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, openSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nextFire, parseCrontab, wallClock } from "./lib/cron.ts";
import { due, initLast, nextLast, type Slot } from "./lib/schedLoop.ts";
import { pruneLogs } from "./lib/logs.ts";

const here = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values, positionals } = parseArgs({ allowPositionals: true, options: { crontab: { type: "string" }, dir: { type: "string" }, next: { type: "boolean" }, check: { type: "boolean" } } });
const crontabPath = resolve(values.crontab ?? `${here}/scripts/alpha.crontab`);
const dir = resolve(values.dir ?? process.env.ALPHA_DIR ?? here);
const load = () => parseCrontab(readFileSync(crontabPath, "utf8"));
const etStamp = (d: Date, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).format(d);

if (values.check) { const ct = load(); console.log(`ok: ${ct.jobs.length} jobs, tz ${ct.tz}`); process.exit(0); }
if (values.next) {
  const ct = load(), n = Number(positionals[0] ?? 1), now = new Date();
  for (const j of ct.jobs) {
    const out: string[] = []; let t: Date = now;
    for (let i = 0; i < n; i++) { const x = nextFire(j, ct.tz, t); if (!x) break; out.push(etStamp(x, ct.tz)); t = x; }
    console.log(`${j.name.padEnd(14)} ${out.join("  |  ")}`);
  }
  process.exit(0);
}


const run = `${dir}/data/run`, logs = `${dir}/data/logs`;
mkdirSync(run, { recursive: true }); mkdirSync(logs, { recursive: true });
const statePath = `${run}/scheduler.json`, lastPath = `${run}/scheduler.last`, lockPath = `${run}/scheduler.lock`;
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => { const w = wallClock(d, "America/New_York"); return `${w.y}${pad(w.mo)}${pad(w.d)}`; };
const log = (m: string) => {
  const d = new Date();
  try { appendFileSync(`${logs}/scheduler-${ymd(d)}.log`, `${d.toISOString()} ${m}\n`); } catch (e) { console.error(`${d.toISOString()} ${m} (log write failed: ${(e as Error).message})`); }
};
const readOr = (p: string) => { try { return readFileSync(p, "utf8"); } catch { return undefined; } };
const statePid = () => { try { return (JSON.parse(readOr(statePath) ?? "") as { pid?: number }).pid; } catch { return undefined; } };
/** unique tmp name so two processes can never clobber each other's half-written file */
const writeAtomic = (p: string, data: string) => { const t = `${p}.${process.pid}.tmp`; writeFileSync(t, data); renameSync(t, p); };

// Single-instance lock, held for the daemon's whole life. Node has no flock(2), so a helper child owns the lock fd
// (-o: the fd is closed in the bash loop, so killing the flock process releases the lock at once). The helper exits by
// itself within ~1 s of this process dying; jobs never inherit the fd because this process never has it.
const helper = spawn("flock", ["-n", "-o", "-E", "99", lockPath, "bash", "-c", 'echo LOCKED; while kill -0 "$0" 2>/dev/null; do sleep 1; done', String(process.pid)], { stdio: ["ignore", "pipe", "ignore"] });
const lock = await new Promise<"locked" | "busy" | string>((res) => {
  let out = "";
  const timer = setTimeout(() => res("no answer from flock within 3 s"), 3_000);
  helper.stdout.on("data", (b: Buffer) => { out += b.toString(); if (out.includes("LOCKED")) { clearTimeout(timer); res("locked"); } });
  helper.on("exit", () => { clearTimeout(timer); res("busy"); }); // -E 99 = held elsewhere; any exit before LOCKED means we do not own it
  helper.on("error", (e) => { clearTimeout(timer); res(`flock failed: ${e.message}`); });
});
if (lock === "busy") { const p = statePid(); console.error(`scheduler already running${p ? ` (pid ${p})` : ""}; lock ${lockPath} is held`); process.exit(0); }
if (lock !== "locked") { console.error(`scheduler: cannot take ${lockPath}: ${lock}`); helper.kill(); process.exit(1); }
let stopping = false;
helper.on("exit", (code, sig) => { if (stopping) return; log(`lock helper died (${sig ?? code}): lost ${lockPath}, exiting`); process.exit(1); });

// From here on nothing may kill the daemon: log and keep running.
process.on("uncaughtException", (e) => log(`uncaught exception: ${e.stack ?? e.message}`));
process.on("unhandledRejection", (e) => log(`unhandled rejection: ${e instanceof Error ? e.stack ?? e.message : String(e)}`));

const startedAt = new Date().toISOString();
const beat = () => writeAtomic(statePath, JSON.stringify({ pid: process.pid, startedAt, beat: new Date().toISOString(), crontab: crontabPath, dir }));
let ct = load(); let mtime = statSync(crontabPath).mtimeMs;
log(`start pid ${process.pid} crontab ${crontabPath} (${ct.jobs.length} jobs, ${ct.tz}) dir ${dir}`);
const reload = () => {
  let m = -1; try { m = statSync(crontabPath).mtimeMs; } catch { /* missing: logged once below */ }
  if (m === mtime) return;
  mtime = m; // set first: a broken crontab logs one error, not one per tick
  if (m < 0) { log(`crontab ${crontabPath} missing, keeping the old one`); return; }
  try { ct = load(); log(`crontab reloaded (${ct.jobs.length} jobs)`); } catch (e) { log(`crontab reload failed, keeping the old one: ${(e as Error).message}`); }
};
const hhmm = (minute: number) => { const w = wallClock(new Date(minute * 60_000), ct.tz); return `${pad(w.h)}:${pad(w.mi)}`; };
const fire = ({ job, minute, late }: Slot) => {
  log(`fire ${job.name} @ ${hhmm(minute)}${late ? ` (late ${late}m)` : ""}: ${job.command}`);
  const fd = openSync(`${logs}/scheduler-jobs.out`, "a"); // a job that cannot even start (bad path) must leave a trace
  try {
    const child = spawn("bash", ["-c", job.command], { cwd: dir, detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, ...ct.env, ALPHA_DIR: dir, ALPHA_SRC: here } });
    child.on("error", (e) => log(`spawn ${job.name} failed: ${e.message}`));
    child.on("exit", (code) => { if (code) log(`${job.name} exited ${code} (job.sh failures are detailed in data/logs/job-*.log; start failures in data/logs/scheduler-jobs.out)`); });
    child.unref();
  } finally { closeSync(fd); }
};

let last = initLast(readOr(lastPath), Math.floor(Date.now() / 60_000));
let day = "";
const tick = () => {
  try {
    beat();
    const now = new Date();
    if (ymd(now) !== day) { day = ymd(now); for (const x of pruneLogs(logs, now.getTime())) log(`logs: ${x}`); }
    reload();
    const cur = Math.floor(now.getTime() / 60_000);
    const nl = nextLast(last, cur);
    if (nl.backBy) log(`clock went back ${nl.backBy} min`);
    last = nl.last;
    const { fire: toFire, skipped } = due(ct, last, cur);
    last = cur; writeAtomic(lastPath, String(cur)); // advance before spawning: a failure below must never re-fire these minutes
    for (const s of skipped) log(`skip ${s.job.name} @ ${hhmm(s.minute)} (${s.late} min late, past grace)`);
    for (const s of toFire) { try { fire(s); } catch (e) { log(`fire ${s.job.name} failed: ${(e as Error).message}`); } }
  } catch (e) { log(`tick error: ${(e as Error).message}`); }
};
tick();
const iv = setInterval(tick, 5_000);
const stop = (sig: string) => {
  stopping = true; log(`stop on ${sig}`); clearInterval(iv);
  try { if (helper.pid) process.kill(helper.pid, "SIGTERM"); } catch { /* already gone */ }
  try { if (statePid() === process.pid) rmSync(statePath); } catch { /* ignore */ }
  process.exit(0);
};
process.on("SIGTERM", () => stop("SIGTERM")); process.on("SIGINT", () => stop("SIGINT"));
