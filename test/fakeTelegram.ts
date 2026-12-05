// Test helper: a fake Telegram Bot API on 127.0.0.1:<random port> (ALPHA_TELEGRAM_API_BASE). Never talks to Telegram.
import { createServer, type Server } from "node:http";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FAKE_TOKEN = "123456789:AAFakeTokenFakeTokenFakeTokenFake_x";
export const FAKE_CHAT = "987654321";

export interface Post { path: string; body: { chat_id?: string; text?: string; [k: string]: unknown } }
export interface FakeTelegram {
  base: string;
  posts: Post[];
  /** while true every request answers 500 (with retry_after, and a description that leaks the token + chat id to test redaction) */
  failing: boolean;
  failures: number;
  close: () => Promise<void>;
}

export async function fakeTelegram(retryAfterS = 1): Promise<FakeTelegram> {
  const f: FakeTelegram = { base: "", posts: [], failing: false, failures: 0, close: async () => {} };
  let nextId = 1;
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (b: Buffer) => { raw += b.toString(); });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (f.failing) {
        f.failures++;
        res.statusCode = 500;
        res.end(JSON.stringify({ ok: false, error_code: 500, description: `Internal error for bot${FAKE_TOKEN} chat ${FAKE_CHAT}`, parameters: { retry_after: retryAfterS } }));
        return;
      }
      let body: Post["body"] = {};
      try { body = JSON.parse(raw); } catch { /* keep {} */ }
      f.posts.push({ path: req.url ?? "", body });
      res.end(JSON.stringify({ ok: true, result: { message_id: nextId++ } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("fake telegram: no port");
  f.base = `http://127.0.0.1:${addr.port}`;
  f.close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return f;
}

/** env file with the fake credentials (never a real secret) inside `dir` (a test temp dir) */
export function fakeEnvFile(dir: string): string {
  const p = join(dir, "telegram.env");
  writeFileSync(p, `TELEGRAM_BOT_TOKEN=${FAKE_TOKEN}\nTELEGRAM_CHAT_ID=${FAKE_CHAT}\n`, { mode: 0o600 });
  chmodSync(p, 0o600);
  return p;
}
