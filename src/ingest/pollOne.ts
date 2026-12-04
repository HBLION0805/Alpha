/** Per-source poll (shared by src/cli/poll.ts and src/cli/fastPoll.ts): fetch → store.insert → saveFeedState. */
import type { Store } from "../store.ts";
import type { Source } from "../types.ts";
import { fetchFeed, type FetchResult } from "./rss.ts";
import { readXFile } from "./xTrump.ts";
import { fetchTruthApi } from "./truthApi.ts";
import { readTruthFile } from "./truthTrump.ts";
import { alpacaEnabled, backfillAlpacaNews } from "./alpacaNewsWs.ts";

export interface PollRow { id: string; status: FetchResult["status"] | "304" | "skipped"; items: number; inserted: number; ms: number; error: string }
export interface PollOpts { timeoutMs?: number; fetchImpl?: typeof fetch }

export async function pollOne(s: Source, store: Store, opts: PollOpts = {}): Promise<PollRow> {
  let r: FetchResult;
  if (s.kind === "alpaca") {
    if (!alpacaEnabled()) return { id: s.id, status: "skipped", items: 0, inserted: 0, ms: 0, error: "ALPACA_KEY/SECRET not set" };
    try {
      const b = await backfillAlpacaNews(new Date(Date.now() - 24 * 3600_000).toISOString());
      r = { sourceId: s.id, status: b.status, notModified: false, items: b.items, ms: b.ms };
      if (b.status !== 200) r.error = `HTTP ${b.status}`;
    } catch (e) {
      r = { sourceId: s.id, status: "error", notModified: false, items: [], ms: 0, error: (e as Error).message };
    }
  } else if (s.kind === "xfile") {
    const t = Date.now(), x = readXFile(s.url, s.id);
    r = { sourceId: s.id, status: x.error ? "error" : 200, notModified: false, items: x.items, ms: Date.now() - t };
    if (x.error) r.error = x.error; else if ((x.ageMin ?? 0) > 90) r.error = `stale: file is ${x.ageMin} min old`;
  } else if (s.kind === "truthfile") { // data/in/truth-trump.json, written by src/cli/trump.ts (official API → mirror)
    const t = Date.now(), x = readTruthFile(s.url, s.id);
    r = { sourceId: s.id, status: x.error ? "error" : 200, notModified: false, items: x.items, ms: Date.now() - t };
    if (x.error) r.error = x.error; else if ((x.ageMin ?? 0) > 90) r.error = `stale: file is ${x.ageMin} min old`;
  } else if (s.kind === "truthapi") { r = opts.timeoutMs === undefined ? await fetchTruthApi(s.id, s.url) : await fetchTruthApi(s.id, s.url, opts.timeoutMs);
  } else r = await fetchFeed(s, store.feedState(s.id), opts.timeoutMs, opts.fetchImpl);
  const inserted = r.items.length ? store.insert(r.items, s) : 0;
  const st: Parameters<Store["saveFeedState"]>[1] = { etag: r.etag ?? null, lastModified: r.lastModified ?? null, status: r.notModified ? "304" : String(r.status), count: r.items.length, ms: r.ms };
  if (r.error) st.error = r.error;
  store.saveFeedState(s.id, st);
  return { id: s.id, status: r.notModified ? "304" : r.status, items: r.items.length, inserted, ms: r.ms, error: r.error ?? "" };
}
