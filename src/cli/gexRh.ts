/**
 * npm run gex-rh [-- --status | --build SYM --raw dir | --plan SYM --chain file | --refresh | --show]: second, OPTIONAL GEX source
 * from saved Robinhood MCP snapshots (READ-ONLY; see docs/ROUTINE_GEX_RH.md). Snapshots: data/in/rh-gex/<YYYY-MM-DD>/<SYM>.json.
 *   --status (default)  newest snapshot per rhSymbols (config/gex.json; ALPHA_RH_GEX_SYMBOLS overrides): ✅ / ⚠️ 快照过期 / ❔ 数据缺失
 *   --build SYM --raw dir [--date d] [--expiries a,b] [--monthly d] [--window 0.05] [--now ISO]   raw MCP pages (*.json/*.txt) → snapshot (atomic)
 *   --plan SYM --chain file [--spot X]   expirations + strike range to fetch, and the MCP call recipe
 *   --batches SYM --raw dir [--window w]   equity+chain+instrument pages → one JSON array (≤20 ids) per line for get_option_quotes;
 *                       stderr summary; exit 3 when the listing does not reach both window edges for every planned expiry × right
 *   --refresh [--source module]   fetch rhSymbols through an injected READ-ONLY ChainSource (ALPHA_CHAIN_SOURCE); none → exit 2
 *     ⚠️ --source / ALPHA_CHAIN_SOURCE dynamically imports and RUNS arbitrary code. This CLI only calls the 4 ChainSource read methods
 *     (equityQuotes / optionChain / optionInstruments / optionQuotes) but cannot enforce read-only behaviour inside that module —
 *     only point it at a trusted module exposing exactly those read methods.
 *   --show [--offline]   §5.1 CBOE (skipped offline) + §5.1b side-by-side; writes <outDir()>/gex-rh-latest.json
 *   --now ISO            optional clock (tests / replay); omitted → wall clock. Also used by --plan/--batches/--refresh/--show/--status
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { expirationsFromChain, type ChainSource } from "../options/chainRefresh.ts";
import { QUOTE_BATCH } from "../options/chainWindow.ts";
import { fetchGex, renderGex, type GexOut } from "../options/gex.ts";
import { assembleRhSnapshot, parseRhSnapshot, parseRhText, planRhGex, renderGexCompare, rhQuoteBatches } from "../options/gexRobinhood.ts";
import { etDay, validRhDate, validRhSymbol, loadRhForSymbols, readRawPages, refreshRhGex, rhGexConfig, rhWindowFor, writeRhSnapshot } from "../options/gexRhStore.ts";
import { outPath, writeAtomic } from "../storage/paths.ts";

const { values } = parseArgs({ options: {
  status: { type: "boolean" }, build: { type: "string" }, raw: { type: "string" }, date: { type: "string" }, expiries: { type: "string" },
  monthly: { type: "string" }, window: { type: "string" }, in: { type: "string", default: "data/in" }, plan: { type: "string" },
  chain: { type: "string" }, spot: { type: "string" }, refresh: { type: "boolean" }, source: { type: "string" }, delay: { type: "string", default: "200" },
  batches: { type: "string" }, show: { type: "boolean" }, offline: { type: "boolean" }, out: { type: "string", default: outPath("gex-rh-latest.json") },
  now: { type: "string" },
} });
const inDir = values.in!, cfg = rhGexConfig(), now = values.now !== undefined ? new Date(values.now) : new Date();
if (values.now !== undefined && Number.isNaN(now.getTime())) { console.error(`[gex-rh] --now 需为有效时间（ISO）：${JSON.stringify(values.now)}`); process.exit(2); }
const symArg = (values.build ?? values.plan ?? values.batches)?.toUpperCase();
if (symArg !== undefined && !validRhSymbol(symArg)) { console.error(`[gex-rh] 标的代码不合法：${JSON.stringify(symArg)}（需以字母开头，最多 10 位 A-Z0-9.）`); process.exit(2); }
if (values.date !== undefined && !validRhDate(values.date)) { console.error(`[gex-rh] --date 需为真实日期 YYYY-MM-DD：${JSON.stringify(values.date)}`); process.exit(2); }
const windowPct = values.window ? Number(values.window) : symArg ? rhWindowFor(cfg, symArg) : cfg.windowPct;
if (!(windowPct > 0 && windowPct < 1)) { console.error(`[gex-rh] --window 需在 (0,1) 内，例如 0.05`); process.exit(2); }
const etTime = (iso: string) => `${new Date(iso).toLocaleString("zh-CN", { timeZone: "America/New_York", hour12: false })} ET`;
const summary = (path: string, s: ReturnType<typeof assembleRhSnapshot>) => {
  const p = parseRhSnapshot(s);
  return `[gex-rh] ${s.symbol} → ${path} · spot ${s.spot} · 合约 ${s.counts.instruments} · 报价 ${s.counts.quotes} · 可用 ${p.rows.length} · gamma 缺失 ${p.excluded.nullGamma} · 无报价 ${p.excluded.noQuote} · 窗口 ±${+(s.strikeWindowPct * 100).toFixed(2)}% · 到期 ${s.expiries.join(",")}${s.monthly ? `（月度 ${s.monthly}）` : ""} · fetchedAt ${etTime(s.fetchedAt)}`;
};

const covLine = (s: ReturnType<typeof assembleRhSnapshot>) => { const c = s.coverage;
  return c.complete ? `[gex-rh] ${s.symbol} 覆盖：✅ 完整 (${c.quotedInWindow}/${c.listedInWindow}, ${Math.round(c.ratio * 100)}%)` : `[gex-rh] ${s.symbol} ⚠️ 覆盖不全：${c.reasons.join("；")}`; };

if (values.build) {
  if (!values.raw) { console.error("[gex-rh] --build 需要 --raw <dir>"); process.exit(2); }
  const { pages, files, bad } = readRawPages(values.raw);
  if (bad.length) console.error(`[gex-rh] 无法解析（已跳过）: ${bad.join(", ")}`);
  try {
    const snap = assembleRhSnapshot({ symbol: values.build, pages, windowPct, now,
      expiries: values.expiries?.split(",").map((x) => x.trim()).filter(Boolean), monthly: values.monthly });
    const path = writeRhSnapshot(inDir, snap, values.date ?? etDay(snap.fetchedAt));
    console.log(summary(path, snap) + ` · 文件 ${files}`);
    console.log(covLine(snap));
  } catch (e) { console.error(`[gex-rh] ${values.build}: ${(e as Error).message}`); process.exit(1); }
  process.exit(0);
}

if (values.batches) {
  if (!values.raw) { console.error("[gex-rh] --batches 需要 --raw <dir>（含 equity / chain / instrument 页）"); process.exit(2); }
  const { pages, bad } = readRawPages(values.raw);
  if (bad.length) console.error(`[gex-rh] 无法解析（已跳过）: ${bad.join(", ")}`);
  try {
    const b = rhQuoteBatches(symArg!, pages, etDay(now), windowPct, QUOTE_BATCH);
    for (const ids of b.batches) console.log(JSON.stringify(ids));
    console.error(`[gex-rh] ${b.symbol} batches ${b.batches.length} · ids ${b.count} · 行权价 ${b.minK ?? "—"}–${b.maxK ?? "—"}（窗口 ${b.lo.toFixed(2)}–${b.hi.toFixed(2)}，spot ${b.spot} ±${windowPct}）· 到期 ${b.plan.expiries.join(",")} · 边缘 ${b.gaps.length ? `⚠️ 未到达：${b.gaps.join("；")} → 先补翻 instrument 页` : "✅ 每个到期×call/put 都到达两侧"}`);
    process.exit(b.gaps.length ? 3 : 0);
  } catch (e) { console.error(`[gex-rh] ${symArg}: ${(e as Error).message}`); process.exit(1); }
}

if (values.plan) {
  if (!values.chain) { console.error("[gex-rh] --plan 需要 --chain <get_option_chains 输出文件>"); process.exit(2); }
  const sym = values.plan.toUpperCase(), today = etDay(now);
  const plan = planRhGex(expirationsFromChain(parseRhText(readFileSync(values.chain, "utf8"))), today);
  const spot = values.spot ? Number(values.spot) : NaN;
  console.log(`# ${sym} Robinhood GEX 抓取计划（今天 ${today} ET，只读）`);
  console.log(`- 到期: ${plan.expiries.join(",") || "（无 ≥ 今天的到期）"}${plan.monthly ? `（月度 ${plan.monthly}）` : "（无月度）"}`);
  console.log(spot > 0 ? `- 行权价: ${(spot * (1 - windowPct)).toFixed(2)} – ${(spot * (1 + windowPct)).toFixed(2)}（spot ${spot} ×(1±${windowPct})）` : `- 行权价: spot×(1±${windowPct})（加 --spot 显示具体范围）`);
  console.log(`- 1) get_option_instruments chain_symbol=${sym} expiration_dates=${plan.expiries.join(",")}；跟随 next 直到行权价超过上限（或无 next）。每页原样保存。`);
  console.log(`- 2) get_option_quotes：只要窗口内 + 上述到期的 instrument id，每次 ≤ ${QUOTE_BATCH} 个。每页原样保存。`);
  console.log(`- 3) 再存 get_equity_quotes(${sym}) 与 get_option_chains(${sym}) 输出，然后 npm run gex-rh -- --build ${sym} --raw <dir>`);
  console.log(`- 只读：仅 get_equity_quotes / get_option_chains / get_option_instruments / get_option_quotes；绝不调用 place_* / review_* / cancel_*。`);
  process.exit(0);
}

if (values.refresh) {
  const src = values.source ?? process.env.ALPHA_CHAIN_SOURCE;
  if (!src) {
    console.error(`[gex-rh] --refresh 需要只读 Robinhood 数据源。Node 无法直接调用 MCP：用 --source <module> 或 ALPHA_CHAIN_SOURCE 指定导出 createChainSource() 的模块，或由 routine 按 docs/ROUTINE_GEX_RH.md 抓取后 --build。`);
    console.error(`[gex-rh] ⚠️ --source 会加载并执行任意代码；本 CLI 只调用 4 个只读方法（equityQuotes/optionChain/optionInstruments/optionQuotes），但无法约束该模块内部行为——只能使用可信、只暴露这 4 个读取方法的模块。`);
    console.error(`[gex-rh] symbols: ${cfg.symbols.join(",")} · window ±${windowPct}`);
    process.exit(2);
  }
  const mod = (await import(pathToFileURL(resolve(src)).href)) as { createChainSource?: () => ChainSource | Promise<ChainSource> };
  if (typeof mod.createChainSource !== "function") { console.error(`[gex-rh] ${src} 未导出 createChainSource()`); process.exit(2); }
  const client = await mod.createChainSource();
  for (const s of cfg.symbols) { // concurrency 1; one failure does not stop the rest
    try {
      const { snap, calls } = await refreshRhGex(client, s, { today: etDay(now), now: () => now, windowPct: values.window ? windowPct : rhWindowFor(cfg, s), delayMs: Number(values.delay) });
      console.error(summary(writeRhSnapshot(inDir, snap), snap) + ` · 调用 ${calls}`); console.error(covLine(snap));
    } catch (e) { console.error(`[gex-rh] ${s}: ❌ ${(e as Error).message}`); process.exitCode = 1; }
  }
}

if (values.show) {
  const rh = loadRhForSymbols(inDir, cfg.symbols, now, cfg.maxAgeH);
  const cboe: GexOut[] = values.offline ? cfg.symbols.map((symbol) => ({ symbol, ok: false, error: "离线" })) : await Promise.all(cfg.symbols.map((s) => fetchGex(s)));
  const md = [...(values.offline ? [] : renderGex(cboe)), ...renderGexCompare(cboe, rh, cfg.maxAgeH)];
  console.log(md.join("\n"));
  const out = values.out!;
  writeAtomic(out, JSON.stringify({ generatedAt: now.toISOString(), maxAgeH: cfg.maxAgeH, windowPct, offline: !!values.offline,
    cboe: cboe.map((g) => (g.ok ? { symbol: g.symbol, net: g.net, flip: g.flip, callWall: g.callWall, putWall: g.putWall, asOfUtc: g.asOfUtc } : g)),
    robinhood: rh }, null, 2) + "\n");
  console.error(`[gex-rh] wrote ${out}`);
  process.exit(process.exitCode ?? 0);
}

console.log(`# Robinhood GEX 快照状态（${cfg.symbols.join(",")}；>${cfg.maxAgeH}h 视为过期；现在 ${etTime(now.toISOString())}）`);
for (const st of loadRhForSymbols(inDir, cfg.symbols, now, cfg.maxAgeH)) {
  if (st.status === "missing") { console.log(`- ${st.symbol}: ❔ 数据缺失（${inDir}/rh-gex/<date>/${st.symbol}.json）`); continue; }
  const age = st.ageH == null ? "?" : `${st.ageH.toFixed(1)}h`;
  console.log(`- ${st.symbol}: ${st.status === "ok" ? "✅" : st.status === "invalid" ? "⚠️ 快照时间在未来（检查时钟）" : "⚠️ 快照过期"} 抓取于 ${st.fetchedAt ? etTime(st.fetchedAt) : "未知"} · ${age} 前 · ${st.path}`);
}
