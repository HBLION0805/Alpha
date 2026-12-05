// Helpers for the scheduler process tests: temp ALPHA_DIRs, spawning scripts/scheduler.ts, waiting, pid-only cleanup.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");
export const SCHED = join(ROOT, "scripts/scheduler.ts");
export const RESTORE = join(ROOT, "scripts/restore.sh");
/** parseable, never fires in practice (Feb 29 on a Monday is rare, and the command is harmless anyway) */
export const HARMLESS_CRONTAB = "CRON_TZ=America/New_York\n0 3 29 2 1 true\n";

export function tempAlpha(): { dir: string; crontab: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "alpha-sched-"));
  mkdirSync(join(dir, "data/run"), { recursive: true }); mkdirSync(join(dir, "data/logs"), { recursive: true });
  const crontab = join(dir, "test.crontab"); writeFileSync(crontab, HARMLESS_CRONTAB);
  return { dir, crontab, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** a zombie (exited, not yet reaped; common when the CI container has no init) counts as dead */
export const alive = (pid: number) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^\d+ \([^)]*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return true; }
};
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(cond: () => boolean, ms = 5_000, what = "condition"): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (cond()) return;
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
}

/** every pid a test started; `killAll` sends SIGCONT+SIGKILL to each one that is still alive (never by name) */
export const started = new Set<number>();
export function killAll(): void {
  for (const pid of started) if (alive(pid)) { try { process.kill(pid, "SIGCONT"); process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  started.clear();
}

export interface Proc { child: ChildProcess; pid: number; out: () => string; exited: Promise<number | null> }
export function startProc(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Proc {
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env });
  let out = "";
  child.stdout!.on("data", (b: Buffer) => { out += b.toString(); }); child.stderr!.on("data", (b: Buffer) => { out += b.toString(); });
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  if (child.pid === undefined) throw new Error(`could not spawn ${cmd}`);
  started.add(child.pid);
  return { child, pid: child.pid, out: () => out, exited };
}
export const startSched = (a: { dir: string; crontab: string }) => startProc(process.execPath, [SCHED, "--crontab", a.crontab, "--dir", a.dir]);

export function statePid(dir: string): number | undefined {
  try { return (JSON.parse(readFileSync(join(dir, "data/run/scheduler.json"), "utf8")) as { pid: number }).pid; } catch { return undefined; }
}
export const lockFree = (dir: string) => spawnSync("flock", ["-n", join(dir, "data/run/scheduler.lock"), "true"]).status === 0;

/** live scheduler.ts processes whose command line names this ALPHA_DIR */
export function schedulersFor(dir: string): number[] {
  const out: number[] = [];
  for (const e of readdirSync("/proc")) {
    if (!/^\d+$/.test(e)) continue;
    let cmd = ""; try { cmd = readFileSync(`/proc/${e}/cmdline`, "utf8").split("\0").join(" "); } catch { continue; }
    if (cmd.includes("scheduler.ts") && cmd.includes(dir)) out.push(Number(e));
  }
  return out;
}
