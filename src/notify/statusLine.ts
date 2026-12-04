/**
 * One-line surface of a failing Telegram push for alerts-latest.md / run.sh stdout / the brief. Reads the notifier's
 * status file (data/run/telegram-status.json, written already redacted by scripts/telegram-notifier.ts) and returns
 * null unless it says ok:false. redact() is applied again as belt and braces; missing fields → 数据缺失, never guessed.
 */
import { readFileSync } from "node:fs";
import { etShort, MISSING } from "./format.ts";
import { redact } from "./telegramEnv.ts";

export const DEFAULT_TELEGRAM_STATUS = "data/run/telegram-status.json";
export const STATUS_ERROR_MAX = 160;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const text = (v: unknown, n: number): string => (typeof v === "string" && v.trim() ? clip(redact(v.trim().replace(/\s+/g, " ")), n) : MISSING);
const count = (v: unknown): string | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? String(v) : null);

/** "⚠ Telegram 推送失败：…" when the status file says ok:false; null when missing, unparseable or not failing */
export function telegramStatusLine(statusPath = process.env.ALPHA_TELEGRAM_STATUS ?? DEFAULT_TELEGRAM_STATUS, _now: Date = new Date()): string | null {
  let s: Record<string, unknown>;
  try {
    const v = JSON.parse(readFileSync(statusPath, "utf8")) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    s = v as Record<string, unknown>;
  } catch { return null; }
  if (s.ok !== false) return null;
  let line = `⚠ Telegram 推送失败：${etShort(s.since)} 起，${count(s.failures) ?? MISSING} 次，${text(s.lastError, STATUS_ERROR_MAX)}`;
  if (s.skipped !== undefined) {
    const ls = (s.lastSkipped && typeof s.lastSkipped === "object" ? s.lastSkipped : {}) as Record<string, unknown>;
    line += `，已跳过 ${count(s.skipped) ?? MISSING} 条（最近：${etShort(ls.at)} ${text(ls.headline, 80)}）`;
  }
  return line;
}

/** prefix a markdown body with the status line + a blank line (no-op when line is null) */
export const withStatusLine = (body: string, line: string | null): string => (line ? `${line}\n\n${body}` : body);
