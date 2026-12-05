/**
 * Fast-tick polling policy (pure). The scheduler runs src/cli/fastPoll.ts every 2 min on trading days 07:01–19:59 ET;
 * each source is fetched at most once per minIntervalS, with exponential backoff on failure (cap 30 min).
 * alpaca is excluded (its 24 h REST backfill is heavy; the 30-min run.sh keeps it).
 */
import type { Source } from "../types.ts";

export const FAST_TICK_S = 120;
export const BACKOFF_CAP_S = 1800;
/** a source is due slightly early: the 2-min tick jitters, and nextAt = last + 120 s must not slip to every 4 min */
export const DUE_SLACK_MS = 15_000;
/** slow official / low-tier sources: polled at most every 5 min */
export const SLOW_SOURCES = ["bea", "sec_press", "xinhua_world", "xinhua_china", "xinhua_business", "globaltimes", "welt_wirtschaft", "epochtimes", "breitbart_econ", "barchart", "investing_econ"] as const;
const SLOW = new Set<string>(SLOW_SOURCES);

export interface SourcePollState { nextAt: number; failStreak: number; lastStatus: string }
export type FastPollState = Record<string, SourcePollState>;

/** alpaca (REST backfill) never runs in the fast tick */
export const fastEligible = (s: Pick<Source, "kind">) => s.kind !== "alpaca";
export const minIntervalS = (s: Pick<Source, "id" | "kind">): number => (SLOW.has(s.id) ? 300 : 120);

/** 200/304 (and local-file success) count as ok; everything else (403/429/5xx/timeout/error) backs off */
export const isOkStatus = (status: number | string) => status === 200 || status === "200" || status === 304 || status === "304";

/** next state after one poll; `now` in ms */
export function nextState(prev: SourcePollState | undefined, minS: number, status: number | string, now: number): SourcePollState {
  if (isOkStatus(status)) return { nextAt: now + minS * 1000, failStreak: 0, lastStatus: String(status) };
  const failStreak = (prev?.failStreak ?? 0) + 1;
  return { nextAt: now + Math.min(minS * 2 ** failStreak, BACKOFF_CAP_S) * 1000, failStreak, lastStatus: String(status) };
}

export function dueSources<S extends Pick<Source, "id" | "kind">>(sources: S[], state: FastPollState, now: number): S[] {
  return sources.filter((s) => fastEligible(s) && (state[s.id]?.nextAt ?? 0) <= now + DUE_SLACK_MS);
}

/** upper bound on fetches per hour for docs: the fast tick only fires every FAST_TICK_S, so the interval rounds up to it */
export function effectiveRatePerHour(s: Pick<Source, "id" | "kind">): number {
  if (!fastEligible(s)) return 0;
  const every = Math.ceil(minIntervalS(s) / FAST_TICK_S) * FAST_TICK_S;
  return 3600 / every;
}

export interface HostRate { host: string; perHour: number; ids: string[] }
/**
 * Per-host upper bound on fast-tick fetches per hour (docs/RUNTIME.md §11, test/hostRate.test.ts). Enabled, fast-eligible
 * sources with an http(s) URL, grouped by URL hostname as is (no www. merging). Local files (no URL) cost nothing.
 * `ratePerHour` overrides effectiveRatePerHour (e.g. the Truth official API, ≈2/h while it answers 403). Sorted by rate desc.
 */
export function hostRates(sources: Array<Pick<Source, "id" | "kind" | "url"> & { enabled?: boolean; ratePerHour?: number }>): HostRate[] {
  const by = new Map<string, HostRate>();
  for (const s of sources) {
    if (s.enabled === false || !fastEligible(s)) continue;
    let host: string;
    try { const u = new URL(s.url); if (!/^https?:$/.test(u.protocol)) continue; host = u.hostname; } catch { continue; }
    const r = by.get(host) ?? { host, perHour: 0, ids: [] };
    r.perHour += s.ratePerHour ?? effectiveRatePerHour(s);
    r.ids.push(s.id);
    by.set(host, r);
  }
  return [...by.values()].sort((a, b) => b.perHour - a.perHour || a.host.localeCompare(b.host));
}
