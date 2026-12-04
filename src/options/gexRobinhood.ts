/**
 * Second, OPTIONAL GEX source: a saved Robinhood MCP snapshot (data/in/rh-gex/<YYYY-MM-DD>/<SYM>.json).
 * Alpha never calls the MCP at runtime — an agent saves the raw pages and this module parses them. Pure, no network.
 * Same naive convention as gex.ts: call GEX = +Γ·OI·100·S²·1%, put GEX = −Γ·OI·100·S²·1% ($ per 1% move).
 * Robinhood `gamma` is already per $1 move per share (checked against Black-Scholes, ratio 0.92–1.02) → NO unit conversion.
 */
import { existsSync, readFileSync } from "node:fs";
import { normPdf } from "./bs.ts";
import { fmtB, px, type GexOut } from "./gex.ts";
import { expirationsFromChain } from "./chainRefresh.ts";

export const RH_GEX_MAX_AGE_H = 18;
const NY = "America/New_York";
const etDate = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: NY });
/** Expiry still live at `now`: after today (ET), or today before 16:15 ET (same rule as gex.ts parseCboe). */
const liveAt = (now: Date | number | string) => {
  const d = new Date(now), today = d.toLocaleDateString("en-CA", { timeZone: NY });
  const hm = Number(d.toLocaleTimeString("en-GB", { timeZone: NY, hour: "2-digit", minute: "2-digit" }).replace(":", ""));
  return (exp: string) => exp > today || (exp === today && hm < 1615);
};
const etTime = (iso: string) => `${new Date(iso).toLocaleString("zh-CN", { timeZone: NY, hour12: false })} ET`;

/** Parse saved MCP text: plain JSON, or a text wrapper (newlines/CR stripped, outermost {...} taken). Throws if unparseable. */
export function parseRhText(text: string): unknown {
  try { return JSON.parse(text); } catch { /* wrapped MCP output */ }
  const t = text.replace(/[\r\n]/g, ""), a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error("no JSON object found");
  return JSON.parse(t.slice(a, b + 1));
}
/** Snapshot object, or null when the file is missing or unparseable (treated as 数据缺失, never guessed). */
export function loadRhSnapshot(path: string): unknown | null {
  if (!existsSync(path)) return null;
  try { const j = parseRhText(readFileSync(path, "utf8")); return j && typeof j === "object" ? j : null; } catch { return null; }
}

export interface RhRow { exp: string; cp: "C" | "P"; K: number; oi: number; g: number; iv: number | null }
export interface RhExcluded { noQuote: number; nullGamma: number; nullOi: number; zeroOi: number; expired: number; outsideExpiries: number }
export interface RhCoverage {
  lo: number; hi: number; planned: string[]; plannedFrom: "chain" | "opts" | "quoted"; missingExpiries: string[];
  perExpiry: Record<string, { calls: number; puts: number; minK: number | null; maxK: number | null }>;
  listedInWindow: number; quotedInWindow: number; ratio: number; pagingTruncated: boolean; futureQuoteTimes: number; complete: boolean; reasons: string[];
}
export interface RhParsed { symbol: string; spot: number; spotAsOf: string; fetchedAt: string; expiries: string[]; monthly: string | null; windowPct: number; rows: RhRow[]; excluded: RhExcluded; coverage: RhCoverage | null }
type Inst = { id: string; expiration_date: string; strike_price: string; type: "call" | "put"; state?: string | null };
type Q = { instrument_id: string; gamma?: string | null; open_interest?: number | null; implied_volatility?: string | null };
const pages = (x: unknown): unknown[] => (Array.isArray(x) ? x : x == null ? [] : [x]);
const num = (x: unknown): number | null => (x == null || x === "" ? null : Number.isFinite(Number(x)) ? Number(x) : null);

/** `now` = the viewer's time (default fetchedAt): expiries no longer live at `now` are excluded and counted as expired. */
export function parseRhSnapshot(snap: unknown, now?: Date | number): RhParsed {
  const s = snap as { symbol?: string; spot?: number | string; spotAsOf?: string; fetchedAt?: string; expiries?: string[]; monthly?: string | null; strikeWindowPct?: number; instruments?: unknown; quotes?: unknown; coverage?: RhCoverage };
  if (!s || typeof s !== "object") throw new Error("Robinhood snapshot: not an object");
  const spot = num(s.spot);
  if (!(spot != null && spot > 0)) throw new Error("Robinhood snapshot: no spot");
  if (!s.fetchedAt || !Number.isFinite(Date.parse(s.fetchedAt))) throw new Error("Robinhood snapshot: no fetchedAt");
  const expiries = [...new Set(s.expiries ?? [])].sort(), live = liveAt(now ?? s.fetchedAt);
  const inst = new Map<string, Inst>();
  for (const p of pages(s.instruments)) for (const i of ((p as { data?: { instruments?: Inst[] } }).data?.instruments ?? (p as { instruments?: Inst[] }).instruments ?? [])) inst.set(i.id, i);
  const quotes = new Map<string, Q>();
  for (const p of pages(s.quotes)) for (const r of ((p as { data?: { results?: Array<{ quote: Q }> } }).data?.results ?? (p as { results?: Array<{ quote: Q }> }).results ?? [])) if (r?.quote?.instrument_id) quotes.set(r.quote.instrument_id, r.quote);
  const ex: RhExcluded = { noQuote: 0, nullGamma: 0, nullOi: 0, zeroOi: 0, expired: 0, outsideExpiries: 0 };
  const rows: RhRow[] = [];
  for (const [id, m] of inst) {
    const q = quotes.get(id);
    if (!q) { ex.noQuote++; continue; }
    if (!live(m.expiration_date)) { ex.expired++; continue; }
    if (!expiries.includes(m.expiration_date)) { ex.outsideExpiries++; continue; }
    const g = num(q.gamma);
    if (g == null) { ex.nullGamma++; continue; }
    if (q.open_interest == null || !Number.isFinite(q.open_interest)) { ex.nullOi++; continue; }
    if (q.open_interest <= 0) { ex.zeroOi++; continue; }
    const K = num(m.strike_price);
    if (K == null) { ex.noQuote++; continue; }
    rows.push({ exp: m.expiration_date, cp: m.type === "call" ? "C" : "P", K, oi: q.open_interest, g, iv: num(q.implied_volatility) });
  }
  return { symbol: s.symbol ?? "", spot, spotAsOf: s.spotAsOf ?? "", fetchedAt: s.fetchedAt, expiries, monthly: s.monthly ?? null, windowPct: num(s.strikeWindowPct) ?? 0.05, rows, excluded: ex, coverage: s.coverage ?? null };
}

export interface RhGexResult {
  symbol: string; ok: true; spot: number; asOfUtc: string; expiries: string[]; windowPct: number; net: number; callGex: number; putGex: number;
  flip: number | null; flipCum: number | null; callWall: number | null; putWall: number | null;
  perStrike: Array<{ K: number; call: number; put: number; net: number }>; contracts: number; excluded: RhExcluded;
}
export type RhGexOut = RhGexResult | { symbol: string; ok: false; error: string };
const bsGamma = (S: number, K: number, T: number, iv: number, r = 0.04) => { const d1 = (Math.log(S / K) + (r + iv * iv / 2) * T) / (iv * Math.sqrt(T)); return normPdf(d1) / (S * iv * Math.sqrt(T)); };

export function computeRhGex(symbol: string, p: RhParsed, expiries: string[] = p.expiries): RhGexOut {
  const set = new Set(expiries), rows = p.rows.filter((r) => set.has(r.exp));
  if (!rows.length) return { symbol, ok: false, error: `Robinhood: no usable contracts for ${expiries.join(",") || "(none)"}` };
  const S = p.spot, sgn = (r: RhRow) => (r.cp === "C" ? 1 : -1);
  const gex = (r: RhRow) => sgn(r) * r.g * r.oi * 100 * S * S * 0.01; // gamma per $1/share — used as-is
  let callGex = 0, putGex = 0;
  const byK = new Map<number, { call: number; put: number }>();
  for (const r of rows) {
    const v = gex(r), b = byK.get(r.K) ?? { call: 0, put: 0 };
    if (r.cp === "C") { b.call += v; callGex += v; } else { b.put += v; putGex += v; }
    byK.set(r.K, b);
  }
  const perStrike = [...byK].map(([K, b]) => ({ K, call: b.call, put: b.put, net: b.call + b.put })).sort((a, b) => a.K - b.K);
  let callWall: number | null = null, putWall: number | null = null, cMax = 0, pMin = 0;
  for (const x of perStrike) { if (x.call > cMax) { cMax = x.call; callWall = x.K; } if (x.put < pMin) { pMin = x.put; putWall = x.K; } }
  // flip: same as gex.ts (BS gamma re-priced with each contract's IV), grid limited to the fetched strike window
  const now = Date.parse(p.fetchedAt), live = rows.filter((r) => r.iv != null && r.iv > 0);
  const T = live.map((r) => Math.max((Date.parse(`${r.exp}T20:00:00Z`) - now) / (365 * 86400_000), 1 / (365 * 24)));
  const w = p.windowPct, grid = Array.from({ length: 161 }, (_, i) => S * (1 - w + 2 * w * i / 160));
  const G = grid.map((x) => live.reduce((s, r, i) => s + sgn(r) * bsGamma(x, r.K, T[i]!, r.iv!) * r.oi * 100 * x * x * 0.01, 0));
  const flips: number[] = [];
  for (let i = 0; i < grid.length - 1; i++) if (Math.sign(G[i]!) !== Math.sign(G[i + 1]!) && G[i] !== 0) flips.push(grid[i]! - G[i]! * (grid[i + 1]! - grid[i]!) / (G[i + 1]! - G[i]!));
  const nearest = (xs: number[]) => (xs.length ? xs.reduce((a, b) => (Math.abs(b - S) < Math.abs(a - S) ? b : a)) : null);
  // flipCum: strike where cumulative per-strike net (lowest strike upward) changes sign, nearest spot
  const cumFlips: number[] = [];
  let cum = 0, prev = 0;
  for (const x of perStrike) { cum += x.net; if (prev !== 0 && cum !== 0 && Math.sign(cum) !== Math.sign(prev)) cumFlips.push(x.K); if (cum !== 0) prev = cum; }
  return { symbol, ok: true, spot: S, asOfUtc: p.fetchedAt, expiries: [...set].sort(), windowPct: w, net: callGex + putGex, callGex, putGex,
    flip: nearest(flips), flipCum: nearest(cumFlips), callWall, putWall, perStrike, contracts: rows.length, excluded: p.excluded };
}

export interface RhGexSet { label: string; expiries: string[]; result: RhGexOut }
export function rhGexSets(p: RhParsed, now?: Date | number): RhGexSet[] {
  const isLive = liveAt(now ?? p.fetchedAt), live = p.expiries.filter(isLive);
  const cand: Array<[string, string[]]> = [];
  if (live.length) cand.push(["最近到期", [live[0]!]], ["最近两个到期", live.slice(0, 2)]);
  if (p.monthly && isLive(p.monthly)) cand.push(["月度到期", [p.monthly]]);
  cand.push(["合计", live]);
  const out: RhGexSet[] = [];
  for (const [label, ex] of cand) {
    const k = [...ex].sort().join(",");
    if (!ex.length) continue;
    const dup = out.find((x) => [...x.expiries].sort().join(",") === k);
    if (dup) { dup.label += ` / ${label}`; continue; } // identical set: one row, both labels
    out.push({ label, expiries: ex, result: computeRhGex(p.symbol, p, ex) });
  }
  return out;
}

export type RhStatus = "ok" | "stale" | "missing" | "invalid";
export function snapshotFreshness(fetchedAt: string | null | undefined, now: Date | number, maxAgeH = RH_GEX_MAX_AGE_H): { status: RhStatus; ageH: number | null } {
  const t = fetchedAt ? Date.parse(fetchedAt) : NaN;
  if (!Number.isFinite(t)) return { status: "missing", ageH: null };
  const ageH = (Number(now) - t) / 3600_000;
  return { status: ageH < -0.1 ? "invalid" : ageH > maxAgeH ? "stale" : "ok", ageH };
}

export interface RhCompareInput { symbol: string; status: RhStatus; fetchedAt?: string; sets?: RhGexSet[]; path?: string; coverage?: RhCoverage | null }
const total = (r: RhCompareInput) => { const s = r.sets?.find((x) => x.label.endsWith("合计"))?.result; return s?.ok ? s : null; };
const pct = (w: number) => `${+(w * 100).toFixed(2)}%`;
/** Flip / walls are only searched inside the fetched strike window: say so instead of a bare "—"; a wall on the outermost strike is marked. */
const flipTxt = (x: RhGexResult) => (x.flip == null ? `窗口内无翻转（±${pct(x.windowPct)}）` : px(x.flip));
const cumTxt = (x: RhGexResult) => (x.flipCum == null ? "窗口内无" : px(x.flipCum));
const wallTxt = (x: RhGexResult, k: number | null) => `${px(k)}${k != null && (k === x.perStrike[0]?.K || k === x.perStrike.at(-1)?.K) ? "（窗口边缘）" : ""}`;
const covWarn = (c: RhCoverage | null | undefined) => (c == null ? "⚠️ 覆盖未知（旧快照无 coverage 元数据）"
  : c.complete ? null : `⚠️ 覆盖不全：${c.reasons.slice(0, 3).join("；")}${c.reasons.length > 3 ? ` 等 ${c.reasons.length} 条` : ""}`);
/** §5.1b: CBOE vs Robinhood side by side. Never reconciles; missing/stale snapshots show no numbers. */
export function renderGexCompare(cboe: GexOut[], rh: RhCompareInput[], maxAgeH = RH_GEX_MAX_AGE_H): string[] {
  const L = ["### 5.1b 两个来源并列（CBOE 延时 vs Robinhood 快照）", "",
    "两个来源窗口/到期/时间都不同，数字不调和；对不上就并列写出。墙位/翻转位/正负 gamma 的含义均为**推断**。", "",
    ...(cboe.length > 0 && cboe.every((c) => !c.ok) ? ["- **CBOE 来源目前不可用**（本次全部失败；2026-12-04 起 box 访问 cdn.cboe.com 返回 403）。当前决定（DK/HBL 2026-12-04）：**暂只用 Robinhood 来源**，不绕过 CBOE 的拒绝访问；CBOE 行保持“不可用”，不编造。", ""] : []),
    "| 标的 | 来源 | 时间 (ET) | 到期范围 | 现价 | 净 GEX（每 1%） | 翻转位 | Call 墙 | Put 墙 |", "|---|---|---|---|---|---|---|---|---|"];
  const syms = [...new Set([...cboe.map((r) => r.symbol), ...rh.map((r) => r.symbol)])];
  const dash = "| — | — | — | — | — | — |";
  const detail: string[] = [];
  for (const sym of syms) {
    const c = cboe.find((r) => r.symbol === sym), r = rh.find((x) => x.symbol === sym);
    if (!c) L.push(`| ${sym} | CBOE | 数据缺失 ${dash}`);
    else if (!c.ok) L.push(`| ${sym} | CBOE | 不可用（${c.error}） ${dash}`);
    else L.push(`| ${sym} | CBOE | ${etTime(c.asOfUtc)} | 45 天内全部 | ${px(c.spot)} | ${fmtB(c.net)} | ${px(c.flip)} | ${px(c.callWall)} | ${px(c.putWall)} |`);
    const t = r?.status === "ok" ? total(r) : null;
    if (!r || r.status === "missing") L.push(`| ${sym} | Robinhood | 数据缺失 ${dash}`);
    else if (r.status === "invalid") L.push(`| ${sym} | Robinhood | 不可用（快照时间在未来，检查时钟） ${dash}`);
    else if (r.status === "stale") L.push(`| ${sym} | Robinhood | 快照过期（抓取于 ${r.fetchedAt ? etTime(r.fetchedAt) : "未知"}，>${maxAgeH}h） ${dash}`);
    else if (!t) { const e = r.sets?.find((x) => x.label.endsWith("合计"))?.result; L.push(`| ${sym} | Robinhood | 不可用（${e && !e.ok ? e.error : "无可用合约"}） ${dash}`); }
    else L.push(`| ${sym} | Robinhood | ${etTime(t.asOfUtc)} | ${t.expiries.map((e) => e.slice(5)).join("、")} · ±${pct(t.windowPct)} | ${px(t.spot)} | ${fmtB(t.net)} | ${flipTxt(t)} | ${wallTxt(t, t.callWall)} | ${wallTxt(t, t.putWall)} |`);
    if (!t || !r) continue;
    const warn = covWarn(r.coverage); // numbers above stay as computed; this row is what makes a partial/unknown listing visible
    if (warn) L.push(`| ${sym} | Robinhood | ${warn} | — | — | — | — | — | — |`);
    detail.push("", `**${sym} Robinhood 分到期**`, "", "| 组合 | 到期 | 净 GEX | 翻转位 | 累计翻转位 | Call 墙 | Put 墙 | 合约数 |", "|---|---|---|---|---|---|---|---|");
    for (const s of r.sets ?? []) {
      const x = s.result, ex = s.expiries.map((e) => e.slice(5)).join("、");
      detail.push(x.ok ? `| ${s.label} | ${ex} | ${fmtB(x.net)} | ${flipTxt(x)} | ${cumTxt(x)} | ${wallTxt(x, x.callWall)} | ${wallTxt(x, x.putWall)} | ${x.contracts} |` : `| ${s.label} | ${ex} | 不可用（${x.error}） | — | — | — | — | — |`);
    }
    const e = t.excluded, cv = r.coverage;
    detail.push("", `- 剔除：无报价 ${e.noQuote}，gamma 缺失 ${e.nullGamma}，OI 缺失 ${e.nullOi}，OI=0 ${e.zeroOi}，已过期 ${e.expired}，非计划到期 ${e.outsideExpiries}（不参与计算）；${cv ? `覆盖率 ${cv.quotedInWindow}/${cv.listedInWindow}（${Math.round(cv.ratio * 100)}%）` : "覆盖率 未知"}${cv?.futureQuoteTimes ? `；⚠️ 未来时间报价 ${cv.futureQuoteTimes}（未用于抓取时间）` : ""}`);
    if (c?.ok) {
      const diff: string[] = [];
      if (Math.sign(c.net) !== Math.sign(t.net)) diff.push(`净 GEX 符号（CBOE ${fmtB(c.net)} vs RH ${fmtB(t.net)}）`);
      if (c.flip != null && t.flip != null && Math.abs(c.flip - t.flip) > 0.01 * t.spot) diff.push(`翻转位（${px(c.flip)} vs ${px(t.flip)}）`);
      if (c.callWall !== t.callWall) diff.push(`Call 墙（${px(c.callWall)} vs ${px(t.callWall)}）`);
      if (c.putWall !== t.putWall) diff.push(`Put 墙（${px(c.putWall)} vs ${px(t.putWall)}）`);
      detail.push(diff.length ? `- ⚠️ 两源不一致：${diff.join("；")} （不调和，并列显示；推断：差异可能来自窗口/到期/延时/OI 更新时间）` : "- 两源方向一致（净 GEX 同号）");
    }
    const day = (r.fetchedAt ?? t.asOfUtc) ? etDate(r.fetchedAt ?? t.asOfUtc) : "<date>";
    detail.push(`- 数据：Robinhood MCP（只读）快照 ${r.path ?? `data/in/rh-gex/${day}/${sym}.json`}，行权价窗口 ±${pct(t.windowPct)}，gamma 单位为每 $1/股（与 BS 校验一致，未换算）。`);
  }
  L.push(...detail, "");
  return L;
}

// ---- snapshot assembly + fetch plan (pure) ----
/** Default strike window ±5% around spot (index ETFs). Single stocks with wide moves (NVDA-like) may use 0.10 (`--window 0.10`). */
export const RH_GEX_WINDOW_PCT = 0.05;
const ymd = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
/** Third Friday of month `m` (1-12) of year `y`, YYYY-MM-DD. thirdFriday(2026, 12) = "2026-12-18". */
export function thirdFriday(y: number, m: number): string {
  const dow1 = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  return ymd(y, m, 1 + ((5 - dow1 + 7) % 7) + 14);
}
const isThirdFriday = (d: string) => d === thirdFriday(Number(d.slice(0, 4)), Number(d.slice(5, 7)));
const shiftDay = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
const dayBefore = (d: string) => shiftDay(d, -1);
/** Monthly: third Friday, or the Thursday before it when that Friday is not listed (exchange holiday). */
const isMonthlyIn = (set: Set<string>) => (d: string) => isThirdFriday(d) || (isThirdFriday(shiftDay(d, 1)) && !set.has(shiftDay(d, 1)));

/**
 * Expirations to fetch: nearest 2 on/after `today` + the monthly (third Friday; the Thursday before when that Friday is an exchange
 * holiday and only the Thursday is listed) of the current month, or next month once this month's has passed. Never a past date.
 */
export function planRhGex(chainExpirations: string[], today: string): { expiries: string[]; monthly: string | null } {
  const fut = [...new Set(chainExpirations.filter((d) => /^\d{4}-\d\d-\d\d$/.test(d) && d >= today))].sort(), set = new Set(fut);
  let monthly: string | null = null;
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  for (const [yy, mm] of [[y, m], m === 12 ? [y + 1, 1] : [y, m + 1]] as Array<[number, number]>) {
    const tf = thirdFriday(yy, mm), c = set.has(tf) ? tf : set.has(dayBefore(tf)) ? dayBefore(tf) : null;
    if (c && c >= today) { monthly = c; break; }
  }
  const expiries = [...new Set([...fut.slice(0, 2), ...(monthly ? [monthly] : [])])].sort();
  return { expiries, monthly };
}

type Obj = Record<string, unknown>;
const body = (p: unknown): Obj => { const o = (p ?? {}) as Obj; return (o.data && typeof o.data === "object" ? o.data : o) as Obj; };
export type RhPageKind = "equity" | "chain" | "instruments" | "optionQuotes" | "unknown";
/** Classify one raw MCP page (already parsed JSON). */
export function classifyRhPage(p: unknown): RhPageKind {
  const b = body(p);
  if (Array.isArray(b.instruments)) return "instruments";
  if (Array.isArray(b.chains)) return "chain";
  const rs = Array.isArray(b.results) ? (b.results as Array<{ quote?: Obj }>) : [];
  if (rs.some((r) => r?.quote?.instrument_id)) return "optionQuotes";
  if (rs.some((r) => r?.quote && (r.quote.symbol || r.quote.last_trade_price))) return "equity";
  return "unknown";
}

export interface AssembleOpts { symbol: string; pages: unknown[]; expiries?: string[]; monthly?: string | null; windowPct?: number; now: Date; pagingTruncated?: boolean }
/**
 * Build a snapshot (schema read by parseRhSnapshot) from raw pages. Instruments/quotes deduped by id (first wins); instruments of
 * another chain_symbol dropped. An unquoted instrument outside spot×(1±window) or outside the expiries was never meant to be fetched:
 * it is dropped (counted) so `noQuote` only counts real gaps. Throws when there is no spot or no option quotes — never invents either.
 */
export function assembleRhSnapshot(o: AssembleOpts) {
  const sym = o.symbol.toUpperCase(), w = o.windowPct ?? RH_GEX_WINDOW_PCT;
  let spot: number | null = null, spotAsOf = "", equity: unknown = null, fetchedAt = "";
  const inst = new Map<string, Inst>(), quoted = new Map<string, Q>(), chainExp: string[] = [], futureLimit = o.now.getTime() + 60_000;
  let futureQuoteTimes = 0;
  const kinds: Record<RhPageKind, number> = { equity: 0, chain: 0, instruments: 0, optionQuotes: 0, unknown: 0 };
  for (const p of o.pages) {
    const k = classifyRhPage(p), b = body(p);
    kinds[k]++;
    if (k === "equity" && spot == null) {
      const r = (b.results as Array<{ symbol?: string; quote?: Obj }>).find((x) => String(x?.quote?.symbol ?? x?.symbol ?? "").toUpperCase() === sym);
      const v = num(r?.quote?.last_trade_price);
      if (r && v != null && v > 0) { spot = v; spotAsOf = String(r.quote!.venue_last_trade_time ?? r.quote!.updated_at ?? ""); equity = p; }
    } else if (k === "chain") chainExp.push(...expirationsFromChain(p));
    else if (k === "instruments") {
      for (const i of b.instruments as Array<Inst & { chain_symbol?: string }>) if (i?.id && !inst.has(i.id) && (!i.chain_symbol || i.chain_symbol.toUpperCase() === sym)) inst.set(i.id, i);
    } else if (k === "optionQuotes") {
      for (const r of b.results as Array<{ quote?: Q & { updated_at?: string } }>) {
        const q = r?.quote;
        if (!q?.instrument_id || quoted.has(q.instrument_id)) continue;
        quoted.set(q.instrument_id, q);
        const t = q.updated_at ? Date.parse(q.updated_at) : NaN;
        if (t > futureLimit) futureQuoteTimes++; // clock skew / bad data: never let it make the snapshot look fresh
        else if (t > (Date.parse(fetchedAt) || 0)) fetchedAt = q.updated_at!;
      }
    }
  }
  if (spot == null) throw new Error(`Robinhood snapshot ${sym}: no equity quote / last_trade_price for ${sym} in ${o.pages.length} pages`);
  if (!quoted.size) throw new Error(`Robinhood snapshot ${sym}: no option quotes in ${o.pages.length} pages`);
  const quotedExp = [...inst.values()].filter((i) => quoted.has(i.id)).map((i) => i.expiration_date);
  const plan = chainExp.length ? planRhGex(chainExp, etDate(o.now.toISOString())) : null;
  const plannedFrom = o.expiries?.length ? "opts" : plan ? "chain" : "quoted";
  const expiries = o.expiries?.length ? [...new Set(o.expiries)].sort() : plan ? plan.expiries : [...new Set(quotedExp)].sort();
  const monthly = o.monthly !== undefined ? o.monthly : plan && plannedFrom === "chain" ? plan.monthly : (expiries.find(isMonthlyIn(new Set(chainExp.length ? chainExp : expiries))) ?? null);
  const lo = spot * (1 - w), hi = spot * (1 + w), exps = new Set(expiries);
  const coverage = rhCoverage([...inst.values()], new Set(quoted.keys()), expiries, plannedFrom, lo, hi, !!o.pagingTruncated, futureQuoteTimes, quoted.size);
  let outsideWindow = 0, outsideExpiries = 0;
  const kept = [...inst.values()].filter((i) => {
    if (quoted.has(i.id)) return true;
    if (!exps.has(i.expiration_date)) { outsideExpiries++; return false; }
    const K = Number(i.strike_price);
    if (!(K >= lo && K <= hi)) { outsideWindow++; return false; }
    return true;
  });
  return {
    symbol: sym, source: "robinhood-mcp", fetchedAt: fetchedAt || o.now.toISOString(), spot, spotAsOf, expiries, monthly,
    strikeWindowPct: w, coverage, equity, instruments: [{ data: { instruments: kept } }], quotes: [{ data: { results: [...quoted.values()].map((quote) => ({ quote })) } }],
    counts: { pages: { total: o.pages.length, ...kinds }, instruments: kept.length, quotes: quoted.size, droppedUnquotedOutsideWindow: outsideWindow, droppedUnquotedOutsideExpiries: outsideExpiries },
  };
}
export type RhSnapshot = ReturnType<typeof assembleRhSnapshot>;

const CAP = 8;
const capList = (ks: number[]) => `${ks.slice(0, CAP).join("、")}${ks.length > CAP ? ` 等 ${ks.length} 个` : ""}`;
/**
 * Strikes missing from the MIDDLE of a sorted, distinct in-window ladder. step = the most common spacing (ties → smaller). A gap is a
 * hole only when it is > 2×step AND > 2× each neighbouring gap, so a legitimate change of spacing ($1 → $5 further out) is not flagged,
 * while a skipped instrument page (…1,1,[10],1,1…) is. Returns the expected strikes inside each hole (a+step, a+2·step, … < b).
 */
export function ladderHoles(ks: number[]): number[] {
  if (ks.length < 3) return [];
  const d = ks.slice(1).map((k, i) => +(k - ks[i]!).toFixed(4)), cnt = new Map<number, number>();
  for (const x of d) cnt.set(x, (cnt.get(x) ?? 0) + 1);
  const step = [...cnt].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0], out: number[] = [];
  if (!(step > 0)) return [];
  d.forEach((g, i) => {
    const nb = [d[i - 1], d[i + 1]].filter((x): x is number => x != null);
    if (!(g > 2 * step + 1e-9) || !nb.every((n) => g > 2 * n + 1e-9)) return;
    for (let k = +(ks[i]! + step).toFixed(4); k < ks[i + 1]! - 1e-9; k = +(k + step).toFixed(4)) out.push(k);
  });
  return out;
}
const isActive = (i: Inst) => i.state == null || i.state === "active";
const edgeMiss = (e: string, t: string, ks: number[], lo: number, hi: number): string | null => {
  // half-cent slack: spot*(1±window) can land a hair past an exact edge (100×1.1 === 110.00000000000001)
  const f = (x: number) => +x.toFixed(2), eps = 0.005;
  const miss = [...(ks.some((k) => k <= lo + eps) ? [] : [["下沿", f(lo)]]), ...(ks.some((k) => k >= hi - eps) ? [] : [["上沿", f(hi)]])];
  return miss.length ? `${e} ${t} 行权价未覆盖到${miss.map((m) => m[0]).join("/")} ${miss.map((m) => m[1]).join("/")}` : null;
};
/** Listing-only edge check (before any quote is fetched): per planned expiry × right, does the listing reach both band edges? */
export function rhListingGaps(all: Inst[], planned: string[], lo: number, hi: number): string[] {
  const out: string[] = [];
  for (const e of planned) for (const t of ["call", "put"] as const) {
    const ks = all.filter((i) => i.expiration_date === e && i.type === t && isActive(i)).map((i) => Number(i.strike_price));
    const m = ks.length ? edgeMiss(e, t, ks, lo, hi) : `${e} 无 ${t} 合约`;
    if (m) out.push(m);
  }
  return out;
}

/**
 * Coverage of a ±window snapshot, from ALL listed instruments (before unquoted ones are dropped). chainWindow.windowComplete is not
 * reused: it answers "are N strikes each side of spot listed yet" for chains.ts and needs ascending pages; here the window is a price
 * band, so the listing must reach both band edges per expiry × right and the edge strikes must actually be quoted.
 * Ratio definition: listedInWindow = distinct ACTIVE listed instruments with a planned expiry and lo ≤ K ≤ hi; quotedInWindow = the
 * subset of those that have a quote. Quotes outside the band or the planned expiries (e.g. QQQ 2026-12-04: 6 quotes at K=625 just
 * below lo=625.30, fetched with an earlier spot) count on neither side, so the ratio never exceeds 100%.
 */
export function rhCoverage(all: Inst[], quoted: Set<string>, planned: string[], plannedFrom: RhCoverage["plannedFrom"], lo: number, hi: number, pagingTruncated: boolean, futureQuoteTimes: number, quoteCount = 0): RhCoverage {
  const reasons: string[] = [], perExpiry: RhCoverage["perExpiry"] = {}, missingExpiries: string[] = [];
  // first, so the brief's ⚠️ row (first 3 reasons) always shows it: no quote time could be used → fetchedAt fell back to assembly time
  if (quoteCount > 0 && futureQuoteTimes >= quoteCount) reasons.push(`全部 ${quoteCount} 个报价的 updated_at 都在未来（检查时钟），抓取时间改用组装时间`);
  if (!planned.length) reasons.push("无计划到期");
  if (plannedFrom === "quoted") reasons.push("无 chain 页，到期计划未核对");
  if (pagingTruncated) reasons.push("instrument 翻页在 maxPages 处停止");
  let listedInWindow = 0, quotedInWindow = 0;
  for (const e of planned) {
    const pe = (perExpiry[e] = { calls: 0, puts: 0, minK: null as number | null, maxK: null as number | null });
    for (const t of ["call", "put"] as const) {
      const ofT = all.filter((i) => i.expiration_date === e && i.type === t && isActive(i)), ks = ofT.map((i) => Number(i.strike_price));
      const qk = ofT.filter((i) => quoted.has(i.id)).map((i) => Number(i.strike_price)), inW = ks.filter((k) => k >= lo && k <= hi);
      listedInWindow += inW.length; quotedInWindow += qk.filter((k) => k >= lo && k <= hi).length;
      if (t === "call") pe.calls = qk.length; else pe.puts = qk.length;
      if (qk.length) { pe.minK = Math.min(pe.minK ?? Infinity, ...qk); pe.maxK = Math.max(pe.maxK ?? -Infinity, ...qk); }
      if (!qk.length) { reasons.push(`${e} 无 ${t} 报价`); continue; }
      const miss = edgeMiss(e, t, ks, lo, hi);
      if (miss) reasons.push(miss);
      for (const k of new Set(inW.length ? [Math.min(...inW), Math.max(...inW)] : [])) if (!qk.includes(k)) reasons.push(`${e} ${t} 窗口边缘行权价 ${k} 无报价`);
      const ladder = [...new Set(inW)].sort((a, b) => a - b), mid = ladder.slice(1, -1).filter((k) => !qk.includes(k));
      if (mid.length) reasons.push(`${e} ${t} 窗口中间 ${mid.length} 个行权价无报价：${capList(mid)}`);
      // judge spacing on the FULL listed ladder (incl. strikes just outside the band) so a spacing change at the band edge (NVDA weekly
      // 150 → 152.5 → 155) is not mistaken for a hole; only holes inside [lo, hi] are reported
      const holes = ladderHoles([...new Set(ks)].sort((a, b) => a - b)).filter((k) => k >= lo && k <= hi);
      if (holes.length) reasons.push(`${e} ${t} 行权价梯子中间缺档（未列出）：${capList(holes)}`);
    }
    if (!pe.calls && !pe.puts) missingExpiries.push(e);
  }
  return { lo, hi, planned, plannedFrom, missingExpiries, perExpiry, listedInWindow, quotedInWindow, ratio: listedInWindow ? quotedInWindow / listedInWindow : 0,
    pagingTruncated, futureQuoteTimes, complete: !reasons.length, reasons };
}

/**
 * Quote batches for a routine bot (no hand filtering): spot from the equity page, planned expiries from the chain page (planRhGex),
 * ids of ACTIVE instruments with a planned expiry and lo ≤ K ≤ hi, chunked ≤ `size`. `gaps` = listing edge gaps (rhListingGaps).
 */
export function rhQuoteBatches(symbol: string, pagesIn: unknown[], today: string, w: number, size = 20) {
  const sym = symbol.toUpperCase(), all = new Map<string, Inst>();
  let spot: number | null = null; const chainExp: string[] = [];
  for (const p of pagesIn) {
    const k = classifyRhPage(p), b = body(p);
    if (k === "equity" && spot == null) spot = num((b.results as Array<{ quote?: Obj }>).find((x) => String(x?.quote?.symbol ?? "").toUpperCase() === sym)?.quote?.last_trade_price);
    else if (k === "chain") chainExp.push(...expirationsFromChain(p));
    else if (k === "instruments") for (const i of b.instruments as Array<Inst & { chain_symbol?: string }>) if (i?.id && !all.has(i.id) && (!i.chain_symbol || i.chain_symbol.toUpperCase() === sym)) all.set(i.id, i);
  }
  if (!(spot != null && spot > 0)) throw new Error(`${sym}: no equity quote / last_trade_price`);
  const plan = planRhGex(chainExp, today);
  if (!plan.expiries.length) throw new Error(`${sym}: no chain page / no expirations on/after ${today}`);
  const lo = spot * (1 - w), hi = spot * (1 + w), exps = new Set(plan.expiries), list = [...all.values()];
  const want = list.filter((i) => isActive(i) && exps.has(i.expiration_date) && Number(i.strike_price) >= lo && Number(i.strike_price) <= hi);
  const ks = want.map((i) => Number(i.strike_price)), batches: string[][] = [];
  for (let i = 0; i < want.length; i += size) batches.push(want.slice(i, i + size).map((x) => x.id));
  return { symbol: sym, spot, lo, hi, plan, batches, count: want.length, minK: ks.length ? Math.min(...ks) : null, maxK: ks.length ? Math.max(...ks) : null, gaps: rhListingGaps(list, plan.expiries, lo, hi) };
}
