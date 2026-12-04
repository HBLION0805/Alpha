/**
 * Volume anomalies (DK addition, user-approved 2026-10-14). Read-only data: Yahoo chart OHLCV, Robinhood option chains saved in data/in/*-chain.json.
 * Volume only confirms or rules things out; it never triggers an order. Buyer vs seller cannot be inferred from volume or OI
 * (catalog `mechanisms`: "Open interest and volume alone do not identify dealer direction").
 */
import type { Chain } from "../options/chain.ts";
import { daysTo } from "../options/bs.ts";
import { prepareChain, staleLabel, type ChainFreshness } from "../options/freshness.ts";
import { FIXED_UNIVERSE } from "./universe.ts";
import { DEFAULT_UA, scanUnusual, groupTitle, groupDetail, sideLabel, rowLabel, money, UA_FAIL_LABEL, UA_NO_SIDE, type UaConfig, type UaFail, type UaGroup, type UaRow } from "../options/unusual.ts";

export const TAG = "成交量仅用于确认/排查，不单独下单";
/** Fallback only (= fixed 35-name universe); CLIs read loadUniverse(). No default mega-caps (2026-11-06). */
export const DEFAULT_WATCHLIST: readonly string[] = [...FIXED_UNIVERSE];
export interface Bar { t: string; c: number; h: number; l: number; v: number }

export interface StockVol { symbol: string; date: string; rvol: number; volume: number; avg20: number; chgPct: number; breakout: "high" | "low" | null; verdict: string; strong: boolean }
/** Relative volume of the last completed bar vs the prior 20 bars; price break of the prior 20-day high/low. */
export function stockVolume(symbol: string, bars: Bar[], minRvol = 2): StockVol | null {
  if (bars.length < 22) return null;
  const last = bars.at(-1)!, prior = bars.slice(-21, -1);
  const avg20 = prior.reduce((s, b) => s + b.v, 0) / 20;
  const rvol = last.v / avg20;
  const hi = Math.max(...prior.map((b) => b.h)), lo = Math.min(...prior.map((b) => b.l));
  const breakout = last.c > hi ? "high" : last.c < lo ? "low" : null;
  const chgPct = (last.c / bars.at(-2)!.c - 1) * 100;
  const verdict = breakout ? (rvol >= minRvol ? `放量突破 20 日${breakout === "high" ? "新高" : "新低"} = 确认` : rvol < 1 ? `缩量突破 20 日${breakout === "high" ? "新高" : "新低"} = 可疑` : `突破 20 日${breakout === "high" ? "新高" : "新低"}，量能一般`) : rvol >= minRvol ? "放量但未突破区间：排查原因（新闻/财报/调仓）" : "正常";
  return { symbol, date: last.t, rvol: Math.round(rvol * 100) / 100, volume: last.v, avg20: Math.round(avg20), chgPct: Math.round(chgPct * 100) / 100, breakout, verdict, strong: rvol >= 3 && breakout != null };
}

export interface OptAnomaly { symbol: string; expiration: string; dte: number; strike: number; type: "call" | "put"; volume: number; oi: number; ratio: number; strong: boolean }
export function optionAnomalies(ch: Chain, minVolume = 500, strongRatio = 5): { anomalies: OptAnomaly[]; callVol: number; putVol: number; pcr: number | null } {
  let callVol = 0, putVol = 0; const anomalies: OptAnomaly[] = [];
  for (const c of ch.contracts) {
    const v = c.volume ?? 0, oi = c.openInterest ?? 0;
    if (c.type === "call") callVol += v; else putVol += v;
    if (v >= minVolume && v > oi) {
      const ratio = oi > 0 ? v / oi : Infinity;
      anomalies.push({ symbol: ch.symbol, expiration: c.expiration, dte: Math.max(0, Math.round(daysTo(ch.asOf, c.expiration))), strike: c.strike, type: c.type, volume: v, oi, ratio: ratio === Infinity ? 999 : Math.round(ratio * 10) / 10, strong: ratio >= strongRatio });
    }
  }
  anomalies.sort((a, b) => b.volume - a.volume);
  return { anomalies, callVol, putVol, pcr: callVol > 0 ? Math.round((putVol / callVol) * 100) / 100 : null };
}

/** UA audit trail serialised into volume-latest.json: thresholds, surviving groups, every dropped candidate with the reasons. */
export interface UaReport { config: UaConfig; sideData: false; candidates: number; groups: Array<UaGroup & { stale: boolean }>; dropped: Array<UaRow & { stale: boolean }>; dropReasons: Partial<Record<UaFail, number>> }
export interface VolumeReport { md: string; strong: Array<{ title: string; detail: string }>; stocks: StockVol[]; failed: Record<string, string>; chains: Array<{ symbol: string; asOf: string } & ChainFreshness>; ua: UaReport }
export function buildVolumeReport(inp: { now: Date; bars: Record<string, Bar[]>; chains: Chain[]; failed?: Record<string, string>; minRvol?: number; ua?: UaConfig }): VolumeReport {
  const uaCfg = inp.ua ?? DEFAULT_UA;
  const T = ` _（${TAG}）_`;
  const stocks = Object.entries(inp.bars).map(([s, b]) => stockVolume(s, b, inp.minRvol ?? 2)).filter((x): x is StockVol => x != null).sort((a, b) => b.rvol - a.rvol);
  const flagged = stocks.filter((s) => s.rvol >= (inp.minRvol ?? 2) || s.breakout);
  const strong: VolumeReport["strong"] = [];
  const L = [`# 成交量异常 Volume anomalies — ${inp.now.toLocaleString("en-CA", { timeZone: "America/New_York", hour12: false }).slice(0, 17)} ET`, "", `> ${TAG}。买方还是卖方无法从成交量/未平仓量推断。DK 补充模块，不是大佬原流程。`, "",
    "## 股票 / ETF 相对成交量（今日 ÷ 20 日均量，上一完整交易日）", ""];
  if (!flagged.length) L.push(`- 无 ≥${inp.minRvol ?? 2}x 或突破 20 日区间的标的${T}`);
  for (const s of flagged) {
    L.push(`- ${s.strong ? "🚨" : s.rvol >= (inp.minRvol ?? 2) ? "⚠️" : "•"} **${s.symbol}** ${s.date} RVOL ${s.rvol}x（${(s.volume / 1e6).toFixed(1)}M vs 均 ${(s.avg20 / 1e6).toFixed(1)}M）· ${s.chgPct > 0 ? "+" : ""}${s.chgPct}% · ${s.verdict}${T}`);
    if (s.strong) strong.push({ title: `${s.symbol} 放量 ${s.rvol}x 突破 20 日${s.breakout === "high" ? "新高" : "新低"}`, detail: `${s.chgPct}% · ${TAG}` });
  }
  L.push("", `<details><summary>全部 ${stocks.length} 个标的</summary>`, "", "| 标的 | RVOL | 涨跌% | 突破 |", "|---|---|---|---|", ...stocks.map((s) => `| ${s.symbol} | ${s.rvol} | ${s.chgPct} | ${s.breakout ?? "—"} |`), "", "</details>", "");
  L.push("## 异常期权活动（UA：放量 + 单边）", "", `> ${UA_NO_SIDE}。权利金 = 成交量 × mark × 100（快照 mark，非实际成交价）；链是 ATM 附近 36 个合约的窗口，同到期日占比只覆盖该窗口。`, "");
  if (!inp.chains.length) L.push(`- data/in/ 下没有 *-chain.json（需 routine 用 Robinhood MCP 保存）${T}`);
  const chains: VolumeReport["chains"] = [];
  const ua: UaReport = { config: uaCfg, sideData: false, candidates: 0, groups: [], dropped: [], dropReasons: {} };
  const perChain: string[][] = []; const uaLines: string[] = [];
  // expired contracts are always dropped; a stale chain (>1 trading day) is labelled 过时 on every line (the brief copies them) and raises no alarms
  for (const ch of inp.chains.map((c) => prepareChain(c, inp.now))) {
    const f = ch.freshness, st = staleLabel(f), sx = st ? ` ⚠️ ${st}` : "";
    chains.push({ symbol: ch.symbol, asOf: ch.asOf, ...f });
    const o = optionAnomalies(ch, 0), u = scanUnusual(ch, uaCfg), cl: string[] = [];
    cl.push(`### ${ch.symbol}（链时间 ${ch.asOf}${st ? ` · ${st}` : ""}）`, `- ${ch.symbol} 认购量 ${o.callVol.toLocaleString()} · 认沽量 ${o.putVol.toLocaleString()} · **Put/Call 成交量比 ${o.pcr ?? "n/a"}**${sx}${T}`);
    if (f.droppedExpired) cl.push(`- 已剔除 ${f.droppedExpired} 个已到期（早于 ${f.today}）的合约${T}`);
    ua.candidates += u.candidates;
    const kept = u.rows.filter((r) => r.kept);
    for (const r of u.rows.filter((x) => !x.kept)) { ua.dropped.push({ ...r, stale: f.stale }); for (const k of r.fails.slice(0, 1)) ua.dropReasons[k] = (ua.dropReasons[k] ?? 0) + 1; }
    if (!u.candidates) cl.push(`- 无成交量 > OI 的合约${sx}${T}`);
    else cl.push(`- UA 过滤：量>OI 候选 ${u.candidates} 个 → 保留 ${kept.length} 个${u.groups.length ? "，见上方汇总" : "（无 UA）"}${sx}${T}`);
    for (const g of u.groups) {
      ua.groups.push({ ...g, stale: f.stale });
      uaLines.push(`- 🚨 **${g.symbol}** UA ${sideLabel(g.side)} · ${g.rows.length} 个合约 · 估算权利金 ${money(g.premium)} · Top：${g.top.map((r) => `${rowLabel(r)} 量${r.volume.toLocaleString("en-US")}/OI${r.oi}（${r.rawRatio == null ? "OI=0" : r.rawRatio + "x"}）${money(r.premium)}`).join("；")}${g.rows.length > g.top.length ? `；另 ${g.rows.length - g.top.length} 个` : ""} · 方向（买/卖/扫单）数据缺失，认购/认沽偏向为推断${sx}${T}`);
      if (!f.stale) strong.push({ title: groupTitle(g), detail: `${groupDetail(g, uaCfg)} · ${TAG}` });
    }
    perChain.push(cl, [""]);
  }
  if (inp.chains.length) L.push(...(uaLines.length ? uaLines : [`- 无符合条件的异常期权活动（阈值见 config/unusual-activity.json）${T}`]), "");
  L.push("### 各标的明细", "", ...perChain.flat());
  const shown = ua.dropped.filter((r) => r.volume >= uaCfg.minVolume || r.premium >= uaCfg.minPremium).sort((a, b) => b.premium - a.premium).slice(0, 40);
  if (ua.dropped.length) L.push(`<details><summary>被丢弃的 UA 候选（共 ${ua.dropped.length} 个，主因：${Object.entries(ua.dropReasons).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${UA_FAIL_LABEL[k as UaFail]} ${n}`).join("；")}）</summary>`, "", "| 标的 | 合约 | 量 | OI | 估算权利金 | 同窗占比 | 同到期占比 | 丢弃原因 |", "|---|---|---|---|---|---|---|---|", ...shown.map((r) => `| ${r.symbol} | ${rowLabel(r)} | ${r.volume} | ${r.oi} | ${money(r.premium)} | ${r.localShare} | ${r.expiryShare} | ${r.fails.map((k) => UA_FAIL_LABEL[k]).join("、")} |`), "", shown.length < ua.dropped.length ? `_（只列权利金/成交量达下限的前 ${shown.length} 个；全部在 volume-latest.json 的 ua.dropped）_` : "", "", "</details>", "");
  const failed = Object.entries(inp.failed ?? {});
  if (failed.length) L.push("## 数据失败", "", ...failed.map(([k, e]) => `- ${k}: ${e}`), "");
  return { md: L.join("\n"), strong, stocks, failed: inp.failed ?? {}, chains, ua };
}

export const VOLUME_ALARM_SOURCE = "volume-alarm";
export function volumeAlarmItems(strong: VolumeReport["strong"], now: Date) {
  const day = now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  return strong.map((s) => ({ sourceId: VOLUME_ALARM_SOURCE, title: `[成交量 ${day}] ${s.title}`, url: `alpha://volume/${day}/${encodeURIComponent(s.title)}`, publishedAt: now.toISOString(), summary: s.detail }));
}
