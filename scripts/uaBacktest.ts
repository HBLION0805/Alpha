/** node scripts/uaBacktest.ts [fixtureDir=test/fixtures/ua-2026-12-04] [--sensitivity]
 * Old rule vs UA rules on a saved close run: <dir>/old-volume-latest.json (the old strong rows) + <dir>/*-chain.json (the chains behind it).
 * Prints markdown: survivors, per-row verdict for every old row, drop-reason counts. Read-only; no network. */
import { readFileSync, readdirSync } from "node:fs";
import { parseChain } from "../src/options/chain.ts";
import { DEFAULT_UA, scanUnusual, money, rowLabel, UA_FAIL_LABEL, type UaConfig, type UaFail, type UaRow } from "../src/options/unusual.ts";
import { optionAnomalies } from "../src/macro/volume.ts";

export interface Backtest { outsideOld: string[]; oldTitles: string[]; oldRows: Array<{ title: string; row: UaRow | null }>; groups: ReturnType<typeof scanUnusual>["groups"]; pool: number; poolOldRule: number }
export function backtest(dir: string, cfg: UaConfig = DEFAULT_UA): Backtest {
  const outside: string[] = [];
  const oldTitles: string[] = (JSON.parse(readFileSync(`${dir}/old-volume-latest.json`, "utf8")).strong as Array<{ title: string }>).map((s) => s.title);
  const rows = new Map<string, UaRow>(); const groups: Backtest["groups"] = []; let pool = 0, poolOldRule = 0;
  for (const f of readdirSync(dir).filter((x) => x.endsWith("-chain.json")).sort()) {
    const ch = parseChain(JSON.parse(readFileSync(`${dir}/${f}`, "utf8")));
    const r = scanUnusual(ch, cfg); pool += r.candidates; groups.push(...r.groups);
    poolOldRule += optionAnomalies(ch).anomalies.filter((a) => a.strong).length;
    for (const x of r.rows) rows.set(`${x.symbol} ${x.expiration} ${x.strike}${x.type === "call" ? "C" : "P"}`, x);
  }
  const oldKeys = new Set(oldTitles.map((t) => t.replace(/ 量\/OI.*$/, "")));
  for (const g of groups) for (const r of g.rows) { const k = `${r.symbol} ${r.expiration} ${r.strike}${r.type === "call" ? "C" : "P"}`; if (!oldKeys.has(k)) outside.push(k); }
  return { outsideOld: outside, oldTitles, oldRows: oldTitles.map((t) => ({ title: t, row: rows.get(t.replace(/ 量\/OI.*$/, "")) ?? null })), groups, pool, poolOldRule };
}
export const dropCounts = (b: Backtest) => {
  const primary: Partial<Record<UaFail, number>> = {}, any: Partial<Record<UaFail, number>> = {};
  for (const { row } of b.oldRows) if (row && !row.kept) { primary[row.fails[0]!] = (primary[row.fails[0]!] ?? 0) + 1; for (const k of row.fails) any[k] = (any[k] ?? 0) + 1; }
  return { primary, any };
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "test/fixtures/ua-2026-12-04";
  const b = backtest(dir), kept = b.oldRows.filter((x) => x.row?.kept);
  const out: string[] = [];
  out.push(`旧规则 ${b.oldRows.length} 行（量/OI≥5x、量≥500，按量取每条链前 12）→ 新规则 ${b.groups.length} 个标的 alert / ${kept.length} 个合约。`, `同一批链上不限前 12 的旧规则候选共 ${b.poolOldRule} 行；新规则在全部量>OI 合约（${b.pool} 个）上跑，其中不在旧 63 行里的幸存者：${b.outsideOld.length ? b.outsideOld.join("、") : "无"}。`, "");
  out.push("### 幸存者", "", "| 标的 | 合约 | 量 | OI | 量/OI(原) | 估算权利金 | 同窗占比 | 同到期占比 |", "|---|---|---|---|---|---|---|---|");
  for (const g of b.groups) for (const r of g.rows) out.push(`| ${r.symbol} | ${rowLabel(r)} | ${r.volume} | ${r.oi} | ${r.rawRatio}x | ${money(r.premium)} | ${r.localShare} | ${r.expiryShare} |`);
  out.push("", "### 分组 alert", "", "| 标的 | 方向（推断） | 合约数 | 估算权利金 |", "|---|---|---|---|", ...b.groups.map((g) => `| ${g.symbol} | ${g.side === "call" ? "认购主导" : g.side === "put" ? "认沽主导" : "混合"} | ${g.rows.length} | ${money(g.premium)} |`));
  const d = dropCounts(b);
  out.push("", "### 丢弃原因（旧 63 行；主因 = 按判定顺序第一个不通过的闸门；任一 = 该行所有不通过的闸门）", "", "| 原因 | 主因 | 任一 |", "|---|---|---|", ...(Object.keys(UA_FAIL_LABEL) as UaFail[]).filter((k) => d.any[k]).map((k) => `| ${UA_FAIL_LABEL[k]} | ${d.primary[k] ?? 0} | ${d.any[k]} |`));
  out.push("", "### 旧 63 行逐行结果", "", "| # | 旧 alert | 量 | OI | 权利金 | 同窗 | 同到期 | 结果 |", "|---|---|---|---|---|---|---|---|");
  b.oldRows.forEach(({ title, row }, i) => out.push(row ? `| ${i + 1} | ${title.replace(/ 量\/OI.*$/, "")} | ${row.volume} | ${row.oi} | ${money(row.premium)} | ${row.localShare} | ${row.expiryShare} | ${row.kept ? "✅ 保留" : "❌ " + row.fails.map((k) => UA_FAIL_LABEL[k]).join("；")} |` : `| ${i + 1} | ${title} | | | | | | 数据缺失 |`));
  if (process.argv.includes("--sensitivity")) {
    out.push("", "### 敏感性（改一个阈值，其余默认）", "", "| 变化 | 幸存合约 | 标的 |", "|---|---|---|");
    const variants: Array<[string, Partial<UaConfig>]> = [["默认", {}], ["minPremium 10k", { minPremium: 10_000 }], ["minPremium 50k", { minPremium: 50_000 }], ["旧默认 minPremium 25k + groupMinPremium 50k", { minPremium: 25_000, groupMinPremium: 50_000 }], ["minPremium 50k + groupMinPremium 50k", { minPremium: 50_000, groupMinPremium: 50_000 }], ["minVolume 500", { minVolume: 500 }], ["minVolume 2000", { minVolume: 2000 }], ["minLocalShare 0.6", { minLocalShare: 0.6 }], ["minLocalShare 0.8", { minLocalShare: 0.8 }], ["minExpiryShare 0.55", { minExpiryShare: 0.55 }], ["minExpiryShare 0.75", { minExpiryShare: 0.75 }], ["churnOppVolRatio 1.0", { churnOppVolRatio: 1 }], ["churnOppVolRatio 0.25", { churnOppVolRatio: 0.25 }], ["sameDay include", { sameDay: "include" }], ["ratioOiFloor 0（原始量/OI）+ minOi 0", { ratioOiFloor: 1, minOi: 0 }]];
    for (const [n, o] of variants) { const x = backtest(dir, { ...DEFAULT_UA, ...o }); out.push(`| ${n} | ${x.groups.reduce((s, g) => s + g.rows.length, 0)} | ${x.groups.map((g) => `${g.symbol}(${g.rows.length})`).join(" ") || "—"} |`); }
  }
  console.log(out.join("\n"));
}
