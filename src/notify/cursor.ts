/**
 * Byte cursor over the append-only data/journal/alerts.jsonl. Only complete ("\n"-terminated) lines are consumed;
 * a half-written tail waits for the next poll. The cursor remembers the sha256 of the line that ends at byteOffset,
 * so a rewritten/truncated file is detected and the cursor resyncs after that same line (or resets to EOF, silently).
 * All offsets are byte offsets (the file is UTF-8 with lots of multibyte text).
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** eofStartAt/eofStartLine: when (ISO) and at which line the notifier last started at EOF (first run / reset); informational */
export interface Cursor { byteOffset: number; lineCount: number; lastLineSha256: string | null; updatedAt: string; eofStartAt?: string; eofStartLine?: number }
export interface Entry { line: string; startOffset: number; endOffset: number; lineNo: number; sha256: string }
export type VerifyStatus = "ok" | "resync" | "reset";

const BLOCK = 1 << 20;
export const VERIFY_WINDOW = 1 << 20;
const NL = 0x0a;
export const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const fileSize = (file: string) => { try { return statSync(file).size; } catch { return 0; } };

/**
 * Walk complete lines starting at byte `from`. cb gets the line bytes (without "\n"), its start offset and the
 * offset just past its "\n"; return false to stop. A trailing partial line is never reported.
 */
export function forEachLine(file: string, from: number, cb: (line: Buffer, start: number, end: number) => boolean | void): void {
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return; }
  try {
    const buf = Buffer.allocUnsafe(BLOCK);
    let pos = from, pending: Buffer[] = [], pendingStart = from;
    for (;;) {
      const n = readSync(fd, buf, 0, BLOCK, pos);
      if (n <= 0) return;
      let s = 0;
      for (let i = buf.indexOf(NL, 0); i !== -1 && i < n; i = buf.indexOf(NL, i + 1)) {
        const part = buf.subarray(s, i);
        const line = pending.length ? Buffer.concat([...pending, part]) : Buffer.from(part);
        const end = pos + i + 1;
        if (cb(line, pendingStart, end) === false) return;
        pending = []; pendingStart = end; s = i + 1;
      }
      if (s < n) pending.push(Buffer.from(buf.subarray(s, n)));
      pos += n;
    }
  } finally { closeSync(fd); }
}

/** cursor just past the last complete line (empty / missing file → offset 0, sha null) */
export function initAtEof(file: string, now: Date = new Date()): Cursor {
  let last: { sha: string; end: number } | null = null, count = 0;
  forEachLine(file, 0, (line, _s, end) => { count++; last = { sha: sha256(line), end }; });
  const l = last as { sha: string; end: number } | null;
  return { byteOffset: l ? l.end : 0, lineCount: count, lastLineSha256: l ? l.sha : null, updatedAt: now.toISOString() };
}

/** sha of the complete line ending exactly at `off` (reads at most VERIFY_WINDOW bytes); null if not determinable */
function lineShaEndingAt(file: string, off: number): string | null {
  const start = Math.max(0, off - VERIFY_WINDOW), len = off - start;
  const buf = Buffer.alloc(len);
  const fd = openSync(file, "r");
  try { let got = 0; while (got < len) { const n = readSync(fd, buf, got, len - got, start + got); if (n <= 0) break; got += n; } if (got < len) return null; }
  finally { closeSync(fd); }
  if (buf[len - 1] !== NL) return null;
  const prev = len >= 2 ? buf.lastIndexOf(NL, len - 2) : -1;
  if (prev === -1 && start > 0) return null; // line longer than the window: let resync decide
  return sha256(buf.subarray(prev + 1, len - 1));
}

/** last line whose sha equals `sha` → cursor after it, or null */
export function findLastLine(file: string, sha: string, now: Date = new Date()): Cursor | null {
  let found: Cursor | null = null, count = 0;
  forEachLine(file, 0, (line, _s, end) => { count++; if (sha256(line) === sha) found = { byteOffset: end, lineCount: count, lastLineSha256: sha, updatedAt: now.toISOString() }; });
  return found;
}

/** Check that the line ending at byteOffset is still the one we consumed; otherwise resync after it, or reset to EOF. */
export function verify(file: string, c: Cursor, now: Date = new Date()): { cursor: Cursor; status: VerifyStatus; reason?: string } {
  const size = fileSize(file);
  let reason: string;
  if (c.byteOffset === 0 && c.lastLineSha256 === null) return { cursor: c, status: "ok" };
  if (size < c.byteOffset) reason = `file shrank (${size} < ${c.byteOffset} bytes)`;
  else if (c.byteOffset > 0 && c.lastLineSha256 && lineShaEndingAt(file, c.byteOffset) === c.lastLineSha256) return { cursor: c, status: "ok" };
  else reason = "line at cursor changed (file rewritten)";
  const found = c.lastLineSha256 ? findLastLine(file, c.lastLineSha256, now) : null;
  if (found) return { cursor: found, status: "resync", reason: `${reason}; resynced after line ${found.lineCount}` };
  return { cursor: initAtEof(file, now), status: "reset", reason: `${reason}; last sent line not found → reset to EOF` };
}

/** up to maxLines complete lines after the cursor */
export function readNew(file: string, c: Cursor, maxLines = 100): Entry[] {
  const out: Entry[] = [];
  if (maxLines <= 0) return out;
  forEachLine(file, c.byteOffset, (line, start, end) => {
    out.push({ line: line.toString("utf8"), startOffset: start, endOffset: end, lineNo: c.lineCount + out.length + 1, sha256: sha256(line) });
    return out.length < maxLines;
  });
  return out;
}

/** the EOF-start marker of c (if any), to carry into a derived cursor */
export const eofStart = (c: Cursor): Pick<Cursor, "eofStartAt" | "eofStartLine"> =>
  typeof c.eofStartAt === "string" && Number.isSafeInteger(c.eofStartLine) ? { eofStartAt: c.eofStartAt, eofStartLine: c.eofStartLine } : {};

export function advance(c: Cursor, e: Entry, now: Date = new Date()): Cursor {
  return { byteOffset: e.endOffset, lineCount: e.lineNo, lastLineSha256: e.sha256, updatedAt: now.toISOString(), ...eofStart(c) };
}

const isCursor = (x: unknown): x is Cursor => {
  const c = x as Cursor;
  return !!c && typeof c === "object" && Number.isSafeInteger(c.byteOffset) && c.byteOffset >= 0 && Number.isSafeInteger(c.lineCount) && c.lineCount >= 0
    && (c.lastLineSha256 === null || (typeof c.lastLineSha256 === "string" && /^[0-9a-f]{64}$/.test(c.lastLineSha256)));
};
/** missing → {cursor:null}; corrupt → {cursor:null, error} (caller logs it and starts at EOF, silent) */
export function loadCursor(path: string): { cursor: Cursor | null; error?: string } {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return { cursor: null }; }
  try {
    const c = JSON.parse(raw) as unknown;
    if (!isCursor(c)) return { cursor: null, error: `cursor ${path} is invalid` };
    return { cursor: { byteOffset: c.byteOffset, lineCount: c.lineCount, lastLineSha256: c.lastLineSha256, updatedAt: String(c.updatedAt ?? ""), ...eofStart(c) } };
  } catch { return { cursor: null, error: `cursor ${path} is not JSON` }; }
}

/** atomic: unique tmp name + rename */
export function saveCursor(path: string, c: Cursor): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(c) + "\n");
  renameSync(tmp, path);
}
