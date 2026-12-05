/**
 * Telegram Bot API sendMessage (plain text, no parse_mode, link previews off). Never throws for HTTP/network
 * failures; every description that leaves this module is redacted (token, chat id, API URL).
 */
import { redact } from "./telegramEnv.ts";

export type SendResult =
  | { ok: true; messageId: number | null; ms: number }
  | { ok: false; status: number | "error" | "timeout"; retryAfterS?: number; description: string; permanent: boolean; ms: number;
      /** Telegram sent parameters.migrate_to_chat_id (group upgraded to a supergroup): a chat-wide error; the new id itself is never kept */
      migrateToChatId?: true };

export interface SendOpts { token: string; chatId: string; text: string; fetchImpl?: typeof fetch; timeoutMs?: number; apiBase?: string }

export const DEFAULT_API_BASE = "https://api.telegram.org";
/** API base URL: ALPHA_TELEGRAM_API_BASE (tests point it at a local fake server), default https://api.telegram.org; no trailing "/" */
export const apiBase = (env: NodeJS.ProcessEnv = process.env): string => (env.ALPHA_TELEGRAM_API_BASE?.trim() || DEFAULT_API_BASE).replace(/\/+$/, "");

const PERMANENT = new Set([400, 401, 403, 404]);

export async function sendMessage({ token, chatId, text, fetchImpl = fetch, timeoutMs = 10_000, apiBase: base = apiBase() }: SendOpts): Promise<SendResult> {
  const t0 = Date.now(), secrets = [token, chatId];
  try {
    const res = await fetchImpl(`${base}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body: { ok?: boolean; description?: string; result?: { message_id?: number }; parameters?: { retry_after?: number; migrate_to_chat_id?: unknown } } = {};
    let raw = "";
    try { raw = await res.text(); body = JSON.parse(raw); } catch { /* non-JSON body */ }
    if (res.ok && body.ok) return { ok: true, messageId: typeof body.result?.message_id === "number" ? body.result.message_id : null, ms: Date.now() - t0 };
    const out: SendResult = {
      ok: false, status: res.status, permanent: PERMANENT.has(res.status),
      description: redact(body.description ?? (raw.slice(0, 200) || `HTTP ${res.status}`), secrets), ms: Date.now() - t0,
    };
    const ra = body.parameters?.retry_after;
    if (typeof ra === "number" && Number.isFinite(ra) && ra >= 0) out.retryAfterS = ra;
    if (body.parameters?.migrate_to_chat_id !== undefined) { out.migrateToChatId = true; out.description += " (migrate_to_chat_id)"; }
    return out;
  } catch (e) {
    const err = e as Error;
    const timeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    const cause = (err as { cause?: { message?: string } })?.cause?.message;
    const msg = `${err?.message ?? String(e)}${cause ? ` (${cause})` : ""}`;
    return { ok: false, status: timeout ? "timeout" : "error", permanent: false, description: redact(msg, secrets), ms: Date.now() - t0 };
  }
}

/** retry delay for attempt n (1-based): Telegram retry_after wins (+250 ms), else 2 s doubling, capped at 5 min */
export function backoffMs(attempt: number, retryAfterS?: number): number {
  if (typeof retryAfterS === "number" && Number.isFinite(retryAfterS) && retryAfterS >= 0) return retryAfterS * 1000 + 250;
  return Math.min(2000 * 2 ** (Math.max(1, attempt) - 1), 300_000);
}
