/**
 * Yahoo v8 chart adapter (read-only quotes/bars for the monitoring cycle). Plain fetch, no yahoo-finance2.
 * Never throws: any HTTP / parse / Yahoo error becomes a ChartMiss with a short error string, so briefs print 数据缺失.
 * prevClose = close of the last completed daily bar dated before the exchange-tz date of regularMarketTime
 * (NOT meta.chartPreviousClose, which is the close before the range start).
 */

export const YAHOO_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface ChartBar { t: string; o: number; h: number; l: number; c: number; v: number }
export interface ChartSeries {
  symbol: string; ok: true; source: string; price: number; at: string;
  tz: string; prevClose: number | null; daily: ChartBar[]; intraday: ChartBar[];
}
export interface ChartMiss { symbol: string; ok: false; source: string; error: string }
export type ChartResult = ChartSeries | ChartMiss;

export interface FetchOpts {
  range?: string;
  intraday?: { range: string; interval: "5m" | "15m" | "1h"; prePost?: boolean };
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const sourceOf = (symbol: string) => `Yahoo chart ${symbol}`;
const miss = (symbol: string, error: string): ChartMiss => ({ symbol, ok: false, source: sourceOf(symbol), error });
const obj = (x: unknown): Record<string, unknown> | undefined => (x && typeof x === "object" ? (x as Record<string, unknown>) : undefined);
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const tzDate = (d: Date, timeZone: string) => d.toLocaleDateString("en-CA", { timeZone });

/** a daily bar stamped within 2 min of regularMarketTime and not on a whole minute is Yahoo's appended live bar */
const isLiveBar = (barSec: number | null, mktSec: number) => barSec != null && Math.abs(barSec - mktSec) <= 120 && barSec % 60 !== 0;

/** pure: v8 chart JSON → result. Bars with a null close are skipped. Granularity 1d/1wk/1mo → daily, else intraday. */
export function parseChart(symbol: string, json: unknown): ChartResult {
  const chart = obj(obj(json)?.chart);
  if (!chart) return miss(symbol, "无效 JSON");
  const err = obj(chart.error);
  if (err) return miss(symbol, `Yahoo 错误：${String(err.code ?? "")} ${String(err.description ?? "")}`.trim());
  const r0 = Array.isArray(chart.result) ? obj(chart.result[0]) : undefined;
  const meta = obj(r0?.meta);
  if (!r0 || !meta) return miss(symbol, "空结果");
  const price = num(meta.regularMarketPrice), t = num(meta.regularMarketTime);
  if (price == null || t == null) return miss(symbol, "缺少 regularMarketPrice");
  const tz = typeof meta.exchangeTimezoneName === "string" && meta.exchangeTimezoneName ? meta.exchangeTimezoneName : "America/New_York";
  const at = new Date(t * 1000);
  const gran = typeof meta.dataGranularity === "string" ? meta.dataGranularity : "1d";
  const isDaily = /^\d+(d|wk|mo)$/.test(gran);

  const ts = Array.isArray(r0.timestamp) ? (r0.timestamp as unknown[]) : [];
  const ind = obj(r0.indicators);
  const q = Array.isArray(ind?.quote) ? obj(ind.quote[0]) : undefined;
  const col = (k: string): unknown[] => (Array.isArray(q?.[k]) ? (q[k] as unknown[]) : []);
  const [O, H, L, C, V] = ["open", "high", "low", "close", "volume"].map(col) as [unknown[], unknown[], unknown[], unknown[], unknown[]];
  const bars: ChartBar[] = [];
  ts.forEach((s, i) => {
    const sec = num(s), c = num(C[i]);
    if (sec == null || c == null) return;
    const d = new Date(sec * 1000);
    bars.push({ t: isDaily ? tzDate(d, tz) : d.toISOString(), o: num(O[i]) ?? c, h: num(H[i]) ?? c, l: num(L[i]) ?? c, c, v: num(V[i]) ?? 0 });
  });

  let prevClose: number | null = null;
  if (isDaily) {
    // Futures (ES=F …) after 18:00 ET: Yahoo appends a live bar stamped at regularMarketTime that shares its NY date with the
    // just-settled session bar. Then the previous raw bar IS the last settlement. Otherwise: last bar dated before today.
    const lastSec = num(ts[ts.length - 1]), live = isLiveBar(lastSec, t) && bars.length >= 2;
    if (live) prevClose = bars[bars.length - 2]!.c;
    else { const today = tzDate(at, tz); for (const b of bars) if (b.t < today) prevClose = b.c; }
  }
  return {
    symbol, ok: true, source: sourceOf(symbol), price, at: at.toISOString(), tz, prevClose,
    daily: isDaily ? bars : [], intraday: isDaily ? [] : bars,
  };
}

async function getJson(url: string, timeoutMs: number, fetchImpl: typeof fetch): Promise<{ json?: unknown; error?: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { headers: { "User-Agent": YAHOO_UA, Accept: "application/json" }, signal: ac.signal });
    const text = await res.text();
    let json: unknown;
    try { json = JSON.parse(text); } catch { json = undefined; }
    // Yahoo returns chart.error with a 404 for unknown symbols — prefer its description when present
    if (!res.ok && !obj(obj(json)?.chart)?.error) return { error: `HTTP ${res.status}` };
    if (json === undefined) return { error: "无效 JSON" };
    return { json };
  } catch (e) {
    return { error: ac.signal.aborted ? `超时 ${timeoutMs}ms` : String((e as Error)?.message ?? e).slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

const chartUrl = (symbol: string, range: string, interval: string, prePost = false) =>
  `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${encodeURIComponent(range)}&interval=${interval}${prePost ? "&includePrePost=true" : ""}`;

/** daily (interval=1d) + optional intraday request. Never throws; an intraday failure leaves intraday = []. */
export async function fetchChart(symbol: string, o: FetchOpts = {}): Promise<ChartResult> {
  try {
    const timeoutMs = o.timeoutMs ?? 10_000, f = o.fetchImpl ?? fetch;
    const d = await getJson(chartUrl(symbol, o.range ?? "3mo", "1d"), timeoutMs, f);
    if (d.error) return miss(symbol, d.error);
    const r = parseChart(symbol, d.json);
    if (!r.ok || !o.intraday) return r;
    const i = await getJson(chartUrl(symbol, o.intraday.range, o.intraday.interval, o.intraday.prePost), timeoutMs, f);
    if (i.error) return r;
    const ri = parseChart(symbol, i.json);
    return ri.ok ? { ...r, intraday: ri.intraday } : r;
  } catch (e) {
    return miss(symbol, String((e as Error)?.message ?? e).slice(0, 120));
  }
}

/** simple worker pool; result keyed by symbol */
export async function fetchMany(symbols: string[], o: FetchOpts = {}, concurrency = 4): Promise<Record<string, ChartResult>> {
  const out: Record<string, ChartResult> = {};
  const queue = [...new Set(symbols)];
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const s = queue[next++]!;
      out[s] = await fetchChart(s, o);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, worker));
  return out;
}
