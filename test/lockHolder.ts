// Test helper: hold a flock on a file from a separate process (offline, temp dirs only). The holder is `bash` that
// takes the lock on fd 8 and then exec's `sleep`, so the pid that holds the lock is the pid we know; killing it
// (pid-only, never by name) releases the lock at once.
import { spawn, spawnSync } from "node:child_process";
import { started } from "./schedProc.ts";

export interface Holder { pid: number; release: () => Promise<void>; exited: Promise<void> }

export async function holdLock(file: string, seconds: number): Promise<Holder> {
  const child = spawn("bash", ["-c", 'exec 8>"$0"; flock 8 || exit 9; echo LOCKED; exec sleep "$1"', file, String(seconds)], { stdio: ["ignore", "pipe", "ignore"] });
  if (child.pid === undefined) throw new Error("cannot spawn lock holder");
  started.add(child.pid);
  const exited = new Promise<void>((r) => child.on("exit", () => r()));
  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error(`lock holder for ${file} did not report LOCKED`)), 5_000);
    child.stdout!.on("data", (b: Buffer) => { if (b.toString().includes("LOCKED")) { clearTimeout(t); res(); } });
    child.on("exit", (c) => { clearTimeout(t); rej(new Error(`lock holder exited ${c}`)); });
  });
  return {
    pid: child.pid, exited,
    release: async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } },
  };
}

/** true when nobody holds the flock on `file` */
export const lockFree = (file: string) => spawnSync("flock", ["-n", file, "true"]).status === 0;
