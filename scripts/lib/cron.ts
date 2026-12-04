/**
 * Minimal cron engine for the box (no cron/systemd available there). Pure functions: parse a crontab, test a wall-clock
 * minute, find the next fire. All wall-clock fields are evaluated in the crontab's CRON_TZ (default America/New_York),
 * so DST is handled by Intl, not by us. Supported: `m h dom mon dow command`, `*`, lists, ranges, steps (star-slash-n and a-b/n),
 * dow 0–7 (0 and 7 = Sunday), `KEY=value` lines (CRON_TZ / TZ select the zone; other keys become job env), `#` comments.
 * Not supported (rejected loudly): @reboot/@daily macros, month/day names.
 */
export interface CronJob { name: string; line: number; minute: Set<number>; hour: Set<number>; dom: Set<number>; mon: Set<number>; dow: Set<number>; domStar: boolean; dowStar: boolean; command: string }
export interface Crontab { tz: string; env: Record<string, string>; jobs: CronJob[] }
export interface WallClock { y: number; mo: number; d: number; h: number; mi: number; dow: number }

function field(src: string, lo: number, hi: number, what: string): { set: Set<number>; star: boolean } {
  const out = new Set<number>();
  for (const part of src.split(",")) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`bad ${what} field "${src}"`);
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (!(step >= 1)) throw new Error(`bad step in ${what} field "${src}"`);
    let a = lo, b = hi;
    if (m[1] !== "*") { const [x, y] = m[1]!.split("-"); a = Number(x); b = y === undefined ? (m[2] === undefined ? a : hi) : Number(y); }
    if (a < lo || b > hi || a > b) throw new Error(`${what} field "${src}" out of range ${lo}-${hi}`);
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return { set: out, star: src === "*" || src.startsWith("*/") };
}

export function parseCrontab(text: string): Crontab {
  const ct: Crontab = { tz: "America/New_York", env: {}, jobs: [] };
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (kv) {
      const v = kv[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
      if (kv[1] === "CRON_TZ" || kv[1] === "TZ") ct.tz = v; else ct.env[kv[1]!] = v;
      return;
    }
    const p = line.split(/\s+/);
    if (p.length < 6 || p[0]!.startsWith("@")) throw new Error(`crontab line ${i + 1}: expected "m h dom mon dow command": ${line}`);
    const [mi, h, dom, mon, dow] = p as [string, string, string, string, string];
    const command = line.replace(/^(\S+\s+){5}/, "");
    const dw = field(dow, 0, 7, "dow"); const dws = new Set([...dw.set].map((x) => x % 7));
    ct.jobs.push({
      // `job.sh <name>` → name; else `scripts/<name>.sh` → name (e.g. "fast"); else line<N>
      name: (/job\.sh\s+(\S+)/.exec(command)?.[1]) ?? (/scripts\/([\w-]+)\.sh\b/.exec(command)?.[1]) ?? `line${i + 1}`, line: i + 1,
      minute: field(mi, 0, 59, "minute").set, hour: field(h, 0, 23, "hour").set,
      dom: field(dom, 1, 31, "dom").set, mon: field(mon, 1, 12, "month").set, dow: dws,
      domStar: field(dom, 1, 31, "dom").star, dowStar: dw.star, command,
    });
  });
  return ct;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
export function wallClock(at: Date, tz: string): WallClock {
  let f = fmtCache.get(tz);
  if (!f) { f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" }); fmtCache.set(tz, f); }
  const o: Record<string, string> = {}; for (const x of f.formatToParts(at)) o[x.type] = x.value;
  return { y: Number(o.year), mo: Number(o.month), d: Number(o.day), h: Number(o.hour), mi: Number(o.minute), dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(o.weekday!) };
}

/** cron day semantics: if both dom and dow are restricted, either may match; otherwise both must */
export function matches(j: CronJob, w: WallClock): boolean {
  if (!j.minute.has(w.mi) || !j.hour.has(w.h) || !j.mon.has(w.mo)) return false;
  const dm = j.dom.has(w.d), dw = j.dow.has(w.dow);
  return j.domStar || j.dowStar ? dm && dw : dm || dw;
}

/** next fire strictly after `after` (minute resolution), scanning up to `maxDays` ahead; null if none */
export function nextFire(j: CronJob, tz: string, after: Date, maxDays = 14): Date | null {
  const start = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  for (let t = start; t < start + maxDays * 86_400_000; t += 60_000) if (matches(j, wallClock(new Date(t), tz))) return new Date(t);
  return null;
}
