/**
 * File side of the Robinhood GEX snapshot (data/in/rh-gex/<YYYY-MM-DD>/<SYM>.json) + the optional READ-ONLY refresh through an
 * injected ChainSource. Pure maths lives in gexRobinhood.ts. Only the 4 ChainSource read methods are ever called.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expirationsFromChain, spotsFromEquityQuotes, type ChainSource } from "./chainRefresh.ts";
import { QUOTE_BATCH, chunk, instrumentPage, type OptionInstrument } from "./chainWindow.ts";
import {
  RH_GEX_MAX_AGE_H, RH_GEX_WINDOW_PCT, assembleRhSnapshot, loadRhSnapshot, parseRhSnapshot, parseRhText, planRhGex, rhGexSets,
  renderGexCompare, snapshotFreshness, type RhCompareInput, type RhSnapshot,
} from "./gexRobinhood.ts";
import type { GexOut } from "./gex.ts";

const NY = "America/New_York";
export const etDay = (iso: string | Date) => new Date(iso).toLocaleDateString("en-CA", { timeZone: NY });
const DATE_DIR = /^\d{4}-\d\d-\d\d$/;

export interface RhGexConfig { symbols: string[]; maxAgeH: number; windowPct: number; windowBySymbol: Record<string, number> }
/** Strike window for one symbol: rhWindowPctBySymbol[SYM] if set, else rhWindowPct. */
export const rhWindowFor = (cfg: RhGexConfig, sym: string): number => cfg.windowBySymbol[sym.toUpperCase()] ?? cfg.windowPct;
/** config/gex.json rhSymbols / rhMaxAgeH / rhWindowPct; ALPHA_RH_GEX_SYMBOLS=SPY,QQQ overrides the symbols. Defaults SPY,QQQ,NVDA · 18h · 5%. */
export function rhGexConfig(path = "config/gex.json", env: NodeJS.ProcessEnv = process.env): RhGexConfig {
  let c: { rhSymbols?: string[]; rhMaxAgeH?: number; rhWindowPct?: number; rhWindowPctBySymbol?: Record<string, unknown> } = {};
  try { if (existsSync(path)) c = JSON.parse(readFileSync(path, "utf8")); } catch { /* bad config → defaults */ }
  const envSyms = env.ALPHA_RH_GEX_SYMBOLS?.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  return {
    symbols: envSyms?.length ? envSyms : Array.isArray(c.rhSymbols) && c.rhSymbols.length ? c.rhSymbols : ["SPY", "QQQ", "NVDA"],
    maxAgeH: Number(c.rhMaxAgeH) > 0 ? Number(c.rhMaxAgeH) : RH_GEX_MAX_AGE_H,
    windowPct: Number(c.rhWindowPct) > 0 ? Number(c.rhWindowPct) : RH_GEX_WINDOW_PCT,
    windowBySymbol: Object.fromEntries(Object.entries(c.rhWindowPctBySymbol ?? {}).filter(([, v]) => Number(v) > 0 && Number(v) < 1).map(([k, v]) => [k.toUpperCase(), Number(v)])),
  };
}

/** Path-safe inputs: ticker-like symbol (after toUpperCase) and a real calendar date YYYY-MM-DD. */
export const validRhSymbol = (sym: string) => /^[A-Z][A-Z0-9.]{0,9}$/.test(sym.toUpperCase());
export const validRhDate = (d: string) => DATE_DIR.test(d) && Number.isFinite(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
export function rhSnapshotPath(inDir: string, date: string, sym: string): string {
  if (!validRhSymbol(sym)) throw new Error(`Robinhood snapshot: invalid symbol ${JSON.stringify(sym)}`);
  if (!validRhDate(date)) throw new Error(`Robinhood snapshot: invalid date ${JSON.stringify(date)}`);
  return join(inDir, "rh-gex", date, `${sym.toUpperCase()}.json`);
}

/** Atomic write (tmp + rename). Date dir defaults to the ET date of fetchedAt. */
export function writeRhSnapshot(inDir: string, snap: RhSnapshot, date = etDay(snap.fetchedAt)): string {
  const path = rhSnapshotPath(inDir, date, snap.symbol);
  mkdirSync(join(inDir, "rh-gex", date), { recursive: true });
  writeFileSync(path + ".tmp", JSON.stringify(snap, null, 1) + "\n");
  renameSync(path + ".tmp", path);
  return path;
}

/** Every *.json / *.txt in `dir` (sorted by name), MCP text wrappers tolerated. A file holding a JSON array contributes each element. */
export function readRawPages(dir: string): { pages: unknown[]; files: number; bad: string[] } {
  const pages: unknown[] = [], bad: string[] = [];
  const files = readdirSync(dir).filter((f) => /\.(json|txt)$/i.test(f)).sort();
  for (const f of files) {
    try { const j = parseRhText(readFileSync(join(dir, f), "utf8")); if (Array.isArray(j)) pages.push(...j); else pages.push(j); } catch { bad.push(f); }
  }
  return { pages, files: files.length, bad };
}

/** Newest <inDir>/rh-gex/<date>/<SYM>.json by date dir name that loads; null when none. */
export function latestRhSnapshot(inDir: string, sym: string): { path: string; date: string; snap: unknown } | null {
  const root = join(inDir, "rh-gex");
  if (!existsSync(root)) return null;
  const dates = readdirSync(root).filter((d) => DATE_DIR.test(d)).sort().reverse();
  for (const date of dates) {
    const path = rhSnapshotPath(inDir, date, sym), snap = loadRhSnapshot(path);
    if (snap) return { path, date, snap };
  }
  return null;
}

export type RhLoaded = RhCompareInput & { ageH: number | null };
/** Newest snapshot per symbol → missing / stale (no numbers) / ok (sets computed). Never throws: a bad file → 不可用 with the error. */
export function loadRhForSymbols(inDir: string, syms: string[], now: Date | number, maxAgeH = RH_GEX_MAX_AGE_H): RhLoaded[] {
  return syms.map((symbol): RhLoaded => {
    try {
      const l = latestRhSnapshot(inDir, symbol);
      if (!l) return { symbol, status: "missing", ageH: null };
      const fetchedAt = (l.snap as { fetchedAt?: string }).fetchedAt, fr = snapshotFreshness(fetchedAt, now, maxAgeH);
      if (fr.status !== "ok") return { symbol, status: fr.status, fetchedAt, path: l.path, ageH: fr.ageH };
      try {
        const p = parseRhSnapshot(l.snap, now);
        return { symbol, status: "ok", fetchedAt, path: l.path, ageH: fr.ageH, coverage: p.coverage, sets: rhGexSets(p, now) };
      } catch (e) {
        return { symbol, status: "ok", fetchedAt, path: l.path, ageH: fr.ageH, sets: [{ label: "合计", expiries: [], result: { symbol, ok: false, error: (e as Error).message } }] };
      }
    } catch { return { symbol, status: "missing", ageH: null }; }
  });
}

/** brief §5.1b: CBOE results (empty = offline) filtered to cfg.symbols + newest snapshots. Never throws — any error becomes one line. */
export function rhCompareSection(inDir: string, cfg: RhGexConfig, gex: GexOut[], now: Date | number): string[] {
  try {
    const cboe: GexOut[] = gex.length ? gex.filter((g) => cfg.symbols.includes(g.symbol)) : cfg.symbols.map((symbol) => ({ symbol, ok: false, error: "离线" }));
    return renderGexCompare(cboe, loadRhForSymbols(inDir, cfg.symbols, now, cfg.maxAgeH), cfg.maxAgeH);
  } catch (e) { return [`- Robinhood GEX 对照不可用：${(e as Error).message}`, ""]; }
}

export interface RhRefreshOpts { today: string; now?: () => Date; windowPct?: number; delayMs?: number; maxPages?: number; pause?: (ms: number) => Promise<void>; clock?: () => number }
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const norm = (x: unknown) => (typeof x === "string" ? parseRhText(x) : x);

/**
 * READ-ONLY refresh of one symbol: spot (get_equity_quotes) → expirations (get_option_chains) → planRhGex → instrument pages for those
 * dates (follow `next` until ascending strikes pass spot×(1+window)) → quotes (≤ QUOTE_BATCH ids per call) for active instruments inside
 * the window and the planned expiries. Serial, `delayMs` (200) between calls. Throws on no spot / no expirations / no quotes.
 */
export async function refreshRhGex(client: ChainSource, symbol: string, o: RhRefreshOpts): Promise<{ snap: RhSnapshot; calls: number }> {
  const sym = symbol.toUpperCase(), w = o.windowPct ?? RH_GEX_WINDOW_PCT, delay = o.delayMs ?? 200, pause = o.pause ?? wait, clock = o.clock ?? Date.now;
  let last = -Infinity, calls = 0;
  const call = async (f: () => Promise<unknown>) => {
    const gap = last + delay - clock();
    if (gap > 0) await pause(gap);
    try { calls++; return norm(await f()); } finally { last = clock(); }
  };
  const eq = await call(() => client.equityQuotes([sym]));
  const spot = spotsFromEquityQuotes(eq)[sym];
  if (!(spot && spot > 0)) throw new Error(`${sym}: no spot from get_equity_quotes`);
  const ch = await call(() => client.optionChain(sym));
  const plan = planRhGex(expirationsFromChain(ch), o.today);
  if (!plan.expiries.length) throw new Error(`${sym}: no expirations on/after ${o.today}`);
  const lo = spot * (1 - w), hi = spot * (1 + w), exps = new Set(plan.expiries);
  const all: OptionInstrument[] = [], instPages: unknown[] = [];
  let cursor: string | undefined, pagingTruncated = false;
  const maxPages = o.maxPages ?? 30;
  for (let n = 0; n < maxPages; n++) {
    const page = await call(() => client.optionInstruments({ symbol: sym, expirationDates: plan.expiries, cursor, spot }));
    instPages.push(page);
    const { instruments, next } = instrumentPage(page);
    all.push(...instruments);
    const ks = all.map((i) => Number(i.strike_price)), ascending = ks.every((k, j) => j === 0 || k >= ks[j - 1]!);
    if (!next || (ascending && ks.length && ks.at(-1)! > hi)) break;
    cursor = next;
    if (n === maxPages - 1) pagingTruncated = true; // still a `next` and strikes have not passed hi
  }
  const seen = new Set<string>();
  const want = all.filter((i) => {
    const K = Number(i.strike_price);
    if (!i?.id || seen.has(i.id) || !exps.has(i.expiration_date) || (i.state != null && i.state !== "active") || !(K >= lo && K <= hi)) return false;
    seen.add(i.id); return true;
  });
  const quotePages: unknown[] = [];
  for (const ids of chunk(want.map((i) => i.id), QUOTE_BATCH)) quotePages.push(await call(() => client.optionQuotes(ids)));
  const snap = assembleRhSnapshot({ symbol: sym, pages: [eq, ch, ...instPages, ...quotePages], expiries: plan.expiries, monthly: plan.monthly, windowPct: w, now: (o.now ?? (() => new Date()))(), pagingTruncated });
  return { snap, calls };
}
