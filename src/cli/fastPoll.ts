/**
 * Fast tick (scheduler, every 2 min on trading days 07:01–19:59 ET): [--truth] Truth fetch → poll the enabled free
 * sources that are due (src/ingest/fastPolicy.ts: per-source min interval + backoff; alpaca excluded) → then the
 * scheduler runs `node src/cli/alerts.ts --jsonl`. Prints ONE summary line and exits 0 even when sources fail.
 *   node src/cli/fastPoll.ts [--truth] [--state data/run/fast-poll-state.json]
 * The Truth step runs first so the truthfile source reads the fresh file. Official Truth API 403 → official skipped
 * for 30 min (mirror only); mirror failures back off like any source.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { randomBytes } from "node:crypto";
import type { Source } from "../types.ts";
import { TRUTH_FILE, type TrumpPost, type TruthFile, type TruthHttpCache, type Validators } from "../ingest/truthTrump.ts";
import { DUE_SLACK_MS, dueSources, fastEligible, isOkStatus, minIntervalS, nextState, type FastPollState, type SourcePollState } from "../ingest/fastPolicy.ts";
import type { PollRow } from "../ingest/pollOne.ts";

export const FAST_STATE = "data/run/fast-poll-state.json";
export const TRUTH_HTTP_CACHE = "data/run/truth-http-cache.json";
export const TRUTH_MIN_S = 120, OFFICIAL_SKIP_MS = 30 * 60_000, FAST_TIMEOUT_MS = 10_000;
export interface FastState { sources: FastPollState; truth?: SourcePollState; officialSkipUntil?: number }

export function loadFastState(p: string): FastState {
  try {
    const s = JSON.parse(readFileSync(p, "utf8")) as FastState;
    if (s && typeof s === "object" && s.sources && typeof s.sources === "object") return s;
  } catch { /* missing or corrupt → fresh */ }
  return { sources: {} };
}
/** atomic JSON write: unique tmp name + rename */
export function writeJsonAtomic(p: string, body: unknown): void {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(body) + "\n"); renameSync(tmp, p);
}
export const saveFastState = (p: string, s: FastState): void => writeJsonAtomic(p, s);

/**
 * ETag/Last-Modified per Truth URL (atomic writes) for the fast tick's conditional requests; a 304 reuses the posts
 * already in truth-trump.json. Corrupt/missing files → unconditional request. run.sh's trump.ts stays unconditional.
 * set() is called by runTrumpFetch only after truth-trump.json was written (fetchTruth only returns the validators).
 */
export function truthHttpCache(cachePath = TRUTH_HTTP_CACHE, truthPath = TRUTH_FILE): TruthHttpCache {
  const load = (): Record<string, Validators> => {
    try { const j = JSON.parse(readFileSync(cachePath, "utf8")) as unknown; return j && typeof j === "object" && !Array.isArray(j) ? j as Record<string, Validators> : {}; } catch { return {}; }
  };
  return {
    get: (url) => { const v = load()[url]; return v && typeof v === "object" ? { ...(typeof v.etag === "string" ? { etag: v.etag } : {}), ...(typeof v.lastModified === "string" ? { lastModified: v.lastModified } : {}) } : undefined; },
    set: (url, v) => { try { writeJsonAtomic(cachePath, { ...load(), [url]: v }); } catch { /* cache is best effort */ } },
    previous: () => { try { const d = (JSON.parse(readFileSync(truthPath, "utf8")) as Partial<TruthFile>).data; return Array.isArray(d) ? d as TrumpPost[] : []; } catch { return []; } },
  };
}

/** Truth step bookkeeping (pure): status of the mirror/official result, 30-min official skip after a 403 */
export function truthOutcome(st: FastState, t: Pick<TruthFile, "via" | "errors">, now: number, skippedOfficial: boolean): { state: FastState; status: string } {
  const out: FastState = { ...st };
  if (!skippedOfficial && t.errors.some((e) => /^official: HTTP 403\b/.test(e))) out.officialSkipUntil = now + OFFICIAL_SKIP_MS;
  const status = t.via !== "none" ? "200" : (t.errors.map((e) => e.match(/^mirror: HTTP (\d+)/)?.[1]).find(Boolean) ?? "error");
  out.truth = nextState(st.truth, TRUTH_MIN_S, status, now);
  return { state: out, status };
}

export interface FastDeps {
  sources: Source[];
  poll: (s: Source) => Promise<PollRow>;
  truthFetch?: (o: { skipOfficial: boolean }) => Promise<{ truth: Pick<TruthFile, "via" | "errors" | "data"> }>;
  statePath: string;
  now?: () => number;
}

/** one fast tick; returns the summary line (never throws for source failures) */
export async function runFastPoll(d: FastDeps): Promise<string> {
  const now = d.now ?? Date.now, t0 = now();
  let st = loadFastState(d.statePath);
  let truthNote = "";
  if (d.truthFetch) {
    if ((st.truth?.nextAt ?? 0) <= t0 + DUE_SLACK_MS) {
      const skip = (st.officialSkipUntil ?? 0) > t0;
      try {
        const r = await d.truthFetch({ skipOfficial: skip });
        const o = truthOutcome(st, r.truth, now(), skip); st = o.state;
        truthNote = ` · truth ${r.truth.via === "none" ? `fail ${o.status}` : `${r.truth.via} ${r.truth.data.length}`}${skip ? " (official skipped)" : ""}`;
      } catch (e) {
        st = { ...st, truth: nextState(st.truth, TRUTH_MIN_S, "error", now()) };
        truthNote = ` · truth error ${(e as Error).message.split("\n")[0]}`;
      }
    } else truthNote = " · truth not due";
  }
  const eligible = d.sources.filter((s) => s.enabled && fastEligible(s));
  const due = dueSources(eligible, st.sources, t0);
  const rows = await Promise.all(due.map(async (s): Promise<PollRow> => {
    try { return await d.poll(s); } catch (e) { return { id: s.id, status: "error", items: 0, inserted: 0, ms: 0, error: (e as Error).message }; }
  }));
  const sources = { ...st.sources };
  const tEnd = now();
  for (const [i, r] of rows.entries()) sources[r.id] = nextState(sources[r.id], minIntervalS(due[i]!), r.status, tEnd);
  st = { ...st, sources };
  try { saveFastState(d.statePath, st); } catch (e) { truthNote += ` · state write failed: ${(e as Error).message}`; }
  const errs = rows.filter((r) => !isOkStatus(r.status));
  const inserted = rows.reduce((n, r) => n + r.inserted, 0), n304 = rows.filter((r) => r.status === "304").length;
  return `[fast] polled ${rows.length}/${eligible.length} due · inserted ${inserted} · 304 ${n304} · err ${errs.length}${errs.length ? ` (${errs.map((r) => `${r.id}:${r.status}`).join(", ")})` : ""} · ${now() - t0} ms${truthNote}`;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { truth: { type: "boolean" }, state: { type: "string", default: FAST_STATE }, all: { type: "boolean" } } });
  try {
    const [{ loadSources }, { Store }, { pollOne }, { runTrumpFetch }] = await Promise.all([import("../sources.ts"), import("../store.ts"), import("../ingest/pollOne.ts"), import("./trump.ts")]);
    const store = new Store(process.env.ALPHA_DB ?? "data/alpha-news.sqlite");
    try {
      const line = await runFastPoll({
        sources: loadSources().map((s) => (values.all ? { ...s, enabled: true } : s)),
        poll: (s) => pollOne(s, store, { timeoutMs: FAST_TIMEOUT_MS }),
        truthFetch: values.truth ? (o) => runTrumpFetch({ skipOfficial: o.skipOfficial, timeoutMs: FAST_TIMEOUT_MS, cache: truthHttpCache() }) /* ≤ 2×10 s, keeps fast.sh under its 45 s cap */ : undefined,
        statePath: values.state!,
      });
      console.log(line);
    } finally { store.close(); }
  } catch (e) { console.log(`[fast] error: ${(e as Error).message.split("\n")[0]}`); }
  process.exit(0);
}
