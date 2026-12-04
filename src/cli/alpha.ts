/**
 * Monitoring cycle (HBL 2026-11-30): one Chinese markdown brief per run, live Yahoo v8 chart data (UA header), read-only.
 *   npm run alpha -- --mode overnight                 (Sun–Thu ~20:00 ET)
 *   npm run alpha -- --mode premarket                 (08:25 ET; also writes premarket.json for the intraday card status)
 *   npm run alpha -- --mode intraday --slot 1030|1530
 * Options: --date YYYY-MM-DD (ET, default today) · --out <outDir()> (default data/reports) · --in data/in · --journal data/journal
 * Output: <out>/<date>/<mode>[-<slot>].md. Never places orders; Robinhood/Alpaca are not called.
 */
import { parseArgs } from "node:util";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { fetchMany, type ChartResult } from "../adapters/yahooChart.ts";
import { outDir, journalDir } from "../storage/paths.ts";
import { defaultCapital } from "../config.ts";
import { addDays, etDate } from "../macro/nyse.ts";
import { loadUniverse } from "../macro/universe.ts";
import { loadBriefEvents } from "../monitor/events.ts";
import { OVERNIGHT_SYMBOLS, OVERNIGHT_FUTURES, buildOvernight } from "../monitor/overnight.ts";
import { PREMARKET_SYMBOLS, buildPremarket } from "../monitor/premarket.ts";
import { INTRADAY_SYMBOLS, buildIntraday } from "../monitor/intraday.ts";
import { readJournal, openPositions, riskState, loadTactical } from "../monitor/inputs.ts";
import type { PremarketSummary } from "../monitor/types.ts";

const { values } = parseArgs({ options: {
  mode: { type: "string" }, slot: { type: "string" }, date: { type: "string" },
  out: { type: "string" }, in: { type: "string", default: "data/in" }, journal: { type: "string" },
} });
const mode = values.mode, now = new Date(), date = values.date ?? etDate(now);
if (!mode || !["overnight", "premarket", "intraday"].includes(mode) || (mode === "intraday" && !["1030", "1530"].includes(values.slot ?? "")) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error("usage: npm run alpha -- --mode overnight|premarket|intraday [--slot 1030|1530] [--date YYYY-MM-DD]");
  process.exit(2);
}
const out = values.out ?? outDir(), jdir = values.journal ?? journalDir(), inDir = values.in;
const events = loadBriefEvents(addDays(date, -1), addDays(date, 7));
const journal = readJournal(jdir, defaultCapital());
const misses = (q: Record<string, ChartResult>) => Object.values(q).filter((r) => !r.ok).map((r) => `${r.symbol}(${r.ok ? "" : r.error})`);
const write = (name: string, md: string) => {
  const dir = `${out}/${date}`; mkdirSync(dir, { recursive: true });
  const p = `${dir}/${name}`; writeFileSync(p, md); return p;
};

let path = "", q: Record<string, ChartResult> = {};
if (mode === "overnight") {
  const positions = openPositions(journal);
  const fut = await fetchMany(OVERNIGHT_FUTURES, { range: "3mo", intraday: { range: "5d", interval: "15m", prePost: true } });
  const rest = await fetchMany([...OVERNIGHT_SYMBOLS.filter((s) => !OVERNIGHT_FUTURES.includes(s)), "TLT"], { range: "3mo" });
  const posQuotes = positions.length ? await fetchMany([...new Set(positions.map((p) => p.symbol))], { range: "1mo" }) : {};
  q = { ...rest, ...fut };
  path = write("overnight.md", buildOvernight({ now, q, events, positions, posQuotes }));
} else if (mode === "premarket") {
  const watchlist = loadUniverse(inDir), tac = loadTactical(inDir), rs = riskState(journal, date);
  q = await fetchMany([...new Set([...PREMARKET_SYMBOLS, ...watchlist, ...tac.list.map((t) => t.symbol)])], { range: "3mo" });
  const r = buildPremarket({ now, q, events, date, equity: rs.equity, openedTodayUsd: rs.opened, longBookUsd: rs.longBookUsd, watchlist, tactical: tac.list });
  const notes = tac.notes.length ? `\n---\n${tac.notes.map((n) => `- ${n}`).join("\n")}\n` : "";
  path = write("premarket.md", r.md + notes);
  write("premarket.json", JSON.stringify(r.summary, null, 2) + "\n");
} else {
  const pmFile = `${out}/${date}/premarket.json`;
  let premarket: PremarketSummary | null = null;
  if (existsSync(pmFile)) { try { premarket = JSON.parse(readFileSync(pmFile, "utf8")); } catch { premarket = null; } }
  const cardSyms = premarket?.pack.kind === "PACK" ? premarket.pack.cards.map((c) => c.symbol) : [];
  q = await fetchMany([...new Set([...INTRADAY_SYMBOLS, ...cardSyms])], { range: "3mo", intraday: { range: "1d", interval: "5m" } });
  path = write(`intraday-${values.slot}.md`, buildIntraday({ now, q, events, slot: values.slot as "1030" | "1530", date, premarket }));
}
const m = misses(q);
console.error(`[alpha] ${mode}${values.slot ? " " + values.slot : ""} → ${path} · ${Object.keys(q).length} symbols · ${m.length} 数据缺失${m.length ? ": " + m.join(", ") : ""}`);
console.log(path);
