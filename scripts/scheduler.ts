/**
 * Alpha scheduler daemon (the box has no cron or systemd). Reads scripts/alpha.crontab, fires jobs on the ET wall clock.
 *   node scripts/scheduler.ts [--crontab scripts/alpha.crontab] [--dir <ALPHA_DIR>]   run (foreground; restore.sh detaches it)
 *   node scripts/scheduler.ts --next [N]                                              print next N fire times per job (ET) and exit
 *   node scripts/scheduler.ts --check                                                 parse the crontab and exit (0 ok)
 * Jobs run as `bash -c <command>` with cwd = ALPHA_DIR, each detached with output appended to data/logs/scheduler-YYYYMMDD.log.
 * State: <ALPHA_DIR>/data/run/scheduler.json = {pid, startedAt, beat, crontab, dir}; beat is refreshed every 5 s (watchdog reads it).
 * A stall of ≤3 min replays the minutes it missed; a longer gap (box asleep / frozen) is logged and NOT replayed (no stale-slot runs).
 */
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { matches, nextFire, parseCrontab, wallClock } from "./lib/cron.ts";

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

mkdirSync(`${dir}/data/run`, { recursive: true }); mkdirSync(`${dir}/data/logs`, { recursive: true });
const statePath = `${dir}/data/run/scheduler.json`;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
if (existsSync(statePath)) {
  try {
    const s = JSON.parse(readFileSync(statePath, "utf8")) as { pid: number; beat: string };
    if (s.pid !== process.pid && alive(s.pid) && Date.now() - Date.parse(s.beat) < 60_000) { console.error(`scheduler already running (pid ${s.pid}, beat ${s.beat})`); process.exit(0); }
  } catch { /* unreadable state → take over */ }
}
const startedAt = new Date().toISOString();
const log = (m: string) => { const d = new Date(); appendFileSync(`${dir}/data/logs/scheduler-${wallClock(d, "America/New_York").y}${String(wallClock(d, "America/New_York").mo).padStart(2, "0")}${String(wallClock(d, "America/New_York").d).padStart(2, "0")}.log`, `${d.toISOString()} ${m}\n`); };
const beat = () => { const t = `${statePath}.tmp`; writeFileSync(t, JSON.stringify({ pid: process.pid, startedAt, beat: new Date().toISOString(), crontab: crontabPath, dir })); renameSync(t, statePath); };
let ct = load(); let mtime = 0;
log(`start pid ${process.pid} crontab ${crontabPath} (${ct.jobs.length} jobs, ${ct.tz}) dir ${dir}`);
const fire = (minuteEpoch: number) => {
  const w = wallClock(new Date(minuteEpoch), ct.tz);
  for (const j of ct.jobs) {
    if (!matches(j, w)) continue;
    log(`fire ${j.name} @ ${String(w.h).padStart(2, "0")}:${String(w.mi).padStart(2, "0")} ${ct.tz}: ${j.command}`);
    const fd = openSync(`${dir}/data/logs/scheduler-jobs.out`, "a"); // a job that cannot even start (bad path) must leave a trace
    const child = spawn("bash", ["-c", j.command], { cwd: dir, detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, ...ct.env, ALPHA_DIR: dir, ALPHA_SRC: here } });
    closeSync(fd);
    child.on("error", (e) => log(`spawn ${j.name} failed: ${e.message}`));
    child.on("exit", (code) => { if (code) log(`${j.name} exited ${code} (job.sh failures are detailed in data/logs/job-*.log; start failures in data/logs/scheduler-jobs.out)`); });
    child.unref();
  }
};
let last = Math.floor(Date.now() / 60_000);
beat();
const tick = () => {
  beat();
  try { const m = statSync(crontabPath).mtimeMs; if (m !== mtime) { if (mtime) { ct = load(); log(`crontab reloaded (${ct.jobs.length} jobs)`); } mtime = m; } } catch (e) { log(`crontab reload failed, keeping the old one: ${(e as Error).message}`); }
  const cur = Math.floor(Date.now() / 60_000);
  if (cur - last > 3) { log(`gap ${cur - last} min (stall/sleep) → not replaying missed slots`); last = cur - 1; }
  while (last < cur) { last++; fire(last * 60_000); }
};
mtime = statSync(crontabPath).mtimeMs;
const iv = setInterval(tick, 5_000);
const stop = (sig: string) => { log(`stop on ${sig}`); clearInterval(iv); try { rmSync(statePath); } catch { /* ignore */ } process.exit(0); };
process.on("SIGTERM", () => stop("SIGTERM")); process.on("SIGINT", () => stop("SIGINT"));
