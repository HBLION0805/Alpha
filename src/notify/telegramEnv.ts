/**
 * Telegram credentials for the notifier. The env file (default /workspace/alpha-secrets/telegram.env, override
 * ALPHA_TELEGRAM_ENV) holds TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID. Values never appear in errors or logs:
 * every string that could contain the API URL or a response goes through redact().
 */
import { readFileSync, statSync } from "node:fs";

export const DEFAULT_TELEGRAM_ENV = "/workspace/alpha-secrets/telegram.env";
/** warning: set when the env file is readable/writable by group or other (never refused, contents never shown) */
export interface TelegramEnv { token: string; chatId: string; warning?: string }

/** KEY=VALUE lines; optional `export `, surrounding quotes, # comments and blank lines. Values are never echoed. */
export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    let l = raw.trim();
    if (!l || l.startsWith("#")) continue;
    if (l.startsWith("export ")) l = l.slice(7).trim();
    const eq = l.indexOf("=");
    if (eq <= 0) continue;
    const key = l.slice(0, eq).trim();
    let v = l.slice(eq + 1).trim();
    const q = v[0];
    if ((q === '"' || q === "'") && v.length >= 2 && v.endsWith(q)) v = v.slice(1, -1);
    else { const h = v.search(/\s#/); if (h >= 0) v = v.slice(0, h).trim(); } // unquoted trailing comment
    out[key] = v;
  }
  return out;
}

export function loadTelegramEnv(path = process.env.ALPHA_TELEGRAM_ENV ?? DEFAULT_TELEGRAM_ENV): TelegramEnv {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (e) { throw new Error(`telegram env ${path}: cannot read (${(e as NodeJS.ErrnoException).code ?? "error"}); missing TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID`); }
  const kv = parseEnvText(text);
  const missing = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"].filter((k) => !kv[k]);
  if (missing.length) throw new Error(`telegram env ${path}: missing ${missing.join(", ")}`);
  let mode = 0;
  try { mode = statSync(path).mode & 0o777; } catch { /* read succeeded; mode unknown */ }
  const warning = mode & 0o077 ? `telegram env ${path} has mode ${mode.toString(8).padStart(4, "0")} (group/other access); chmod 600 recommended` : undefined;
  return { token: kv.TELEGRAM_BOT_TOKEN!, chatId: kv.TELEGRAM_CHAT_ID!, ...(warning ? { warning } : {}) };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Remove secrets and anything that looks like a bot token / API URL path. Apply to EVERY error string or log line. */
export function redact(text: string, secrets: string[] = []): string {
  let s = String(text);
  for (const x of secrets) if (x) s = s.replace(new RegExp(escapeRe(x), "g"), "<redacted>");
  s = s.replace(/api\.telegram\.org\/bot[^/\s]*/g, "api.telegram.org/bot<redacted>");
  s = s.replace(/\/bot\d+:[^/\s]*/g, "/bot<redacted>"); // any API base (ALPHA_TELEGRAM_API_BASE)
  s = s.replace(/bot\d+:[A-Za-z0-9_-]{20,}/g, "bot<redacted>");
  s = s.replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}/g, "<redacted>"); // bare token shape (no "bot" prefix)
  return s;
}
