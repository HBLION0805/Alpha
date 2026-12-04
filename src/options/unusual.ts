/**
 * Unusual-activity (UA) option alerts. Replaces "every contract with volume > OI and ≥ 5x" (63 rows on 2026-12-04, mostly 0DTE
 * SPY/QQQ/IWM expiry churn and tiny-OI ratio blow-ups) with: absolute size floors, a same-day-expiry gate, a one-sidedness test
 * (strike window + same-expiry call/put premium), and one alert per underlying.
 *
 * Data limits (Robinhood option quotes, inspected 2026-12-04): per contract we only have bid/ask/mark, bid/ask size, previous close,
 * volume and open interest. There is NO last-trade price/size, NO trade-at-ask/bid flag and NO sweep/exchange flag, so buyer-vs-seller
 * and sweeps cannot be known. "Direction" here is call-vs-put premium dominance only; it is an inference, never a buy/sell fact.
 * Premium = volume × mark × 100 (mark at snapshot time, not the actual fill prices). The saved chain is a 36-contract window around
 * the money, so the "expiry-level" totals cover that window, not the whole listed chain.
 */
import { existsSync, readFileSync } from "node:fs";
import type { Chain, Contract } from "./chain.ts";
import { asOfEtDate } from "./freshness.ts";
import { addDays } from "../macro/nyse.ts";

export interface UaConfig {
  /** Row floors: contracts traded and estimated premium ($, volume × mark × 100). */
  minVolume: number; minPremium: number;
  /** OI below minOi = dust (hard gate). The ratio uses max(OI, ratioOiFloor) so OI 3 cannot show 1279x. */
  minOi: number; ratioOiFloor: number; minRatio: number;
  /** "Similar strikes" = same expiry, |strike − K| ≤ localWindowPct × spot. */
  localWindowPct: number;
  /** The row's side must carry ≥ this share of call+put premium in that window, and of the same-expiry premium. */
  minLocalShare: number; minExpiryShare: number;
  /** Churn pair: an opposite-side contract in the window with volume > OI and volume ≥ churnOppVolRatio × the row's volume. */
  churnOppVolRatio: number;
  /** Same-day expiry (expiration ≤ the chain session date): "exclude" drops it unless extreme size AND stricter dominance; "include" treats it like any expiry. */
  sameDay: "exclude" | "include"; sameDayExtremeVolume: number; sameDayExtremePremium: number; sameDayMinShare: number;
  /** An underlying alerts only when its surviving rows sum to ≥ groupMinPremium; the alert lists the top N strikes by premium. */
  groupMinPremium: number; topStrikes: number;
}
export const DEFAULT_UA: UaConfig = {
  minVolume: 1000, minPremium: 100_000, minOi: 10, ratioOiFloor: 100, minRatio: 5,
  localWindowPct: 0.015, minLocalShare: 0.7, minExpiryShare: 0.65, churnOppVolRatio: 0.5,
  sameDay: "exclude", sameDayExtremeVolume: 20_000, sameDayExtremePremium: 5_000_000, sameDayMinShare: 0.85,
  groupMinPremium: 100_000, topStrikes: 3,
};
export const UA_CONFIG_PATH = "config/unusual-activity.json";
/** config/unusual-activity.json overlays the defaults; unknown or invalid fields are ignored and returned in `warnings` (never throws). */
export function uaConfig(path = UA_CONFIG_PATH): { cfg: UaConfig; warnings: string[] } {
  const cfg: UaConfig = { ...DEFAULT_UA }; const warnings: string[] = [];
  if (!existsSync(path)) return { cfg, warnings };
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; } catch (e) { return { cfg, warnings: [`${path}: ${(e as Error).message}，用默认阈值`] }; }
  for (const [k, v] of Object.entries(raw)) {
    if (k === "note") continue;
    if (!(k in DEFAULT_UA)) { warnings.push(`${path}: 未知字段 ${k}`); continue; }
    const d = (DEFAULT_UA as unknown as Record<string, unknown>)[k];
    if (typeof d === "number" ? typeof v === "number" && Number.isFinite(v) && v >= 0 : v === "exclude" || v === "include") (cfg as unknown as Record<string, unknown>)[k] = v;
    else warnings.push(`${path}: ${k}=${JSON.stringify(v)} 无效，用默认 ${JSON.stringify(d)}`);
  }
  return { cfg, warnings };
}

export type UaFail = "same_day" | "min_volume" | "min_premium" | "min_oi" | "ratio" | "churn_pair" | "local_share" | "expiry_share" | "group_premium";
export const UA_FAIL_LABEL: Record<UaFail, string> = {
  same_day: "当日到期（0DTE）且未达极端规模", min_volume: "成交量低于下限", min_premium: "估算权利金低于下限", min_oi: "OI 过小（<minOi）", ratio: "量/OI 低于下限（OI 按下限折算）",
  churn_pair: "相近行权价的另一侧同时放量（对冲/换仓 churn）", local_share: "相近行权价窗口内本侧权利金占比不足", expiry_share: "同到期日本侧权利金占比不足", group_premium: "同标的幸存合约合计权利金低于下限",
};
export interface UaRow {
  symbol: string; expiration: string; dte: number; strike: number; type: "call" | "put"; volume: number; oi: number;
  rawRatio: number | null; ratio: number; premium: number; sameDay: boolean; extremeSameDay: boolean;
  localShare: number; expiryShare: number; fails: UaFail[]; kept: boolean;
}
export interface UaGroup {
  symbol: string; side: "call" | "put" | "mixed"; callPremium: number; putPremium: number; premium: number; rows: UaRow[]; top: UaRow[];
}
export interface UaResult { rows: UaRow[]; groups: UaGroup[]; candidates: number }

const mid = (c: Contract) => c.mark ?? (c.bid != null && c.ask != null ? (c.bid + c.ask) / 2 : 0);
export const premiumOf = (c: Contract) => (c.volume ?? 0) * mid(c) * 100;
const round = (x: number, n = 2) => Math.round(x * 10 ** n) / 10 ** n;
/** Calendar days from the chain's session date to expiry (0 = same day). */
const calDays = (sessionDate: string, exp: string) => { let n = 0; for (let d = sessionDate; d < exp && n < 4000; d = addDays(d, 1)) n++; return n; };

export function scanUnusual(ch: Chain, cfg: UaConfig = DEFAULT_UA): UaResult {
  const session = asOfEtDate(ch.asOf), spot = ch.underlyingPrice, win = cfg.localWindowPct * spot;
  const expPrem = new Map<string, { call: number; put: number }>();
  for (const c of ch.contracts) { const e = expPrem.get(c.expiration) ?? { call: 0, put: 0 }; e[c.type] += premiumOf(c); expPrem.set(c.expiration, e); }
  const rows: UaRow[] = [];
  for (const c of ch.contracts) {
    const v = c.volume ?? 0, oi = c.openInterest ?? 0;
    if (!(v > oi) || v <= 0) continue; // same pool the old rule looked at: volume > OI
    const dte = calDays(session, c.expiration), sameDay = dte === 0, prem = premiumOf(c);
    const ratio = v / Math.max(oi, cfg.ratioOiFloor);
    const near = ch.contracts.filter((x) => x.expiration === c.expiration && Math.abs(x.strike - c.strike) <= win);
    const own = near.filter((x) => x.type === c.type).reduce((s, x) => s + premiumOf(x), 0), opp = near.filter((x) => x.type !== c.type).reduce((s, x) => s + premiumOf(x), 0);
    const localShare = own + opp > 0 ? own / (own + opp) : 0;
    const e = expPrem.get(c.expiration)!, expiryShare = e.call + e.put > 0 ? e[c.type] / (e.call + e.put) : 0;
    const churn = near.some((x) => x.type !== c.type && (x.volume ?? 0) > (x.openInterest ?? 0) && (x.volume ?? 0) >= cfg.churnOppVolRatio * v);
    const extreme = sameDay && v >= cfg.sameDayExtremeVolume && prem >= cfg.sameDayExtremePremium;
    const needLocal = sameDay && extreme ? Math.max(cfg.minLocalShare, cfg.sameDayMinShare) : cfg.minLocalShare;
    const needExpiry = sameDay && extreme ? Math.max(cfg.minExpiryShare, cfg.sameDayMinShare) : cfg.minExpiryShare;
    const fails: UaFail[] = [];
    if (sameDay && cfg.sameDay === "exclude" && !extreme) fails.push("same_day");
    if (v < cfg.minVolume) fails.push("min_volume");
    if (prem < cfg.minPremium) fails.push("min_premium");
    if (oi < cfg.minOi) fails.push("min_oi");
    if (ratio < cfg.minRatio) fails.push("ratio");
    if (churn) fails.push("churn_pair");
    if (localShare < needLocal) fails.push("local_share");
    if (expiryShare < needExpiry) fails.push("expiry_share");
    rows.push({ symbol: ch.symbol, expiration: c.expiration, dte, strike: c.strike, type: c.type, volume: v, oi, rawRatio: oi > 0 ? round(v / oi, 1) : null, ratio: round(ratio, 1), premium: Math.round(prem), sameDay, extremeSameDay: extreme, localShare: round(localShare), expiryShare: round(expiryShare), fails, kept: !fails.length });
  }
  rows.sort((a, b) => b.premium - a.premium);
  const kept = rows.filter((r) => r.kept), groups: UaGroup[] = [];
  if (kept.length) {
    const callPremium = kept.filter((r) => r.type === "call").reduce((s, r) => s + r.premium, 0), putPremium = kept.filter((r) => r.type === "put").reduce((s, r) => s + r.premium, 0), premium = callPremium + putPremium;
    if (premium >= cfg.groupMinPremium) {
      // the group is "mixed" unless one side carries ≥ 70% of surviving premium
      const side = callPremium >= 0.7 * premium ? "call" : putPremium >= 0.7 * premium ? "put" : "mixed";
      groups.push({ symbol: ch.symbol, side, callPremium, putPremium, premium, rows: kept, top: kept.slice(0, cfg.topStrikes) });
    } else for (const r of kept) { r.kept = false; r.fails.push("group_premium"); }
  }
  return { rows, groups, candidates: rows.length };
}

export const money = (x: number) => (x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `$${Math.round(x / 1e3)}k` : `$${Math.round(x)}`);
export const sideLabel = (s: UaGroup["side"]) => (s === "call" ? "认购主导" : s === "put" ? "认沽主导" : "认购/认沽混合");
export const rowLabel = (r: UaRow) => `${r.expiration.slice(5)} ${r.strike}${r.type === "call" ? "C" : "P"}`;
/** Said in every UA alert: no side/sweep fields exist in the saved Robinhood quotes. */
export const UA_NO_SIDE = "买/卖方向与扫单（sweep）数据缺失：Robinhood 报价只有成交量/OI/买卖报价，无成交价、成交方向和扫单标记；以下仅按认购/认沽权利金偏向（推断）";
export function groupTitle(g: UaGroup) { return `${g.symbol} 异常期权活动 UA（${sideLabel(g.side)}）`; }
export function groupDetail(g: UaGroup, cfg: UaConfig = DEFAULT_UA) {
  const top = g.top.map((r) => `${rowLabel(r)} 量${r.volume.toLocaleString("en-US")}/OI${r.oi}（${r.rawRatio == null ? "OI=0" : r.rawRatio + "x"}）${money(r.premium)}`).join("；");
  const more = g.rows.length > g.top.length ? `；另 ${g.rows.length - g.top.length} 个合约` : "";
  return `估算权利金 ${money(g.premium)}（认购 ${money(g.callPremium)} / 认沽 ${money(g.putPremium)}）· ${g.rows.length} 个合约 · Top：${top}${more} · ${UA_NO_SIDE}（minVolume ${cfg.minVolume} · minPremium ${money(cfg.minPremium)}）`;
}
