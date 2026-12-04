/**
 * npm run bars -- --need --through YYYY-MM-DD [--in data/in]
 *   Comma list of symbols that still need a completed daily bar: file missing, last bar before that session,
 *   or the last bar is a not-yet-closed placeholder / has no volume (do not skip those).
 * npm run bars -- --rebuild [--through YYYY-MM-DD] [--symbols A,B] [--force] [--in data/in]
 *   Refill stale/missing data/in/<SYM>-bars.json from the Yahoo v8 chart API (UA header) after a box reset. Default symbols =
 *   every existing *-bars.json in --in plus the watchlist/chain universe; default through = last completed US cash session.
 * npm run bars -- --write SYM [--in data/in]
 *   Read one get_equity_historicals JSON document from stdin and write data/in/<SYM>-bars.json
 *   with interpolated bars and flat zero-volume bars removed. Read-only toward Robinhood; writes a local file only.
 */
import { parseArgs } from "node:util";
import { symbolsNeedingBarsRefresh, writeBarsFile } from "../adapters/bars.ts";
import { chainRefreshSymbols } from "../options/freshness.ts";
import { loadUniverse } from "../macro/universe.ts";
import { rebuildBars, existingBarSymbols } from "../adapters/barsRebuild.ts";
import { lastUsCashSession } from "../macro/quoteMeta.ts";

const { values } = parseArgs({ options: {
  need: { type: "boolean" },
  write: { type: "string" },
  through: { type: "string" },
  rebuild: { type: "boolean" },
  symbols: { type: "string" },
  force: { type: "boolean" },
  in: { type: "string", default: "data/in" },
} });

if (values.write) {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  let json: unknown;
  try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch (e) { console.error(`[bars] --write ${values.write}: ${(e as Error).message}`); process.exit(1); }
  try { console.error(`[bars] wrote ${writeBarsFile(values.write, json, values.in)}`); }
  catch (e) { console.error(`[bars] --write ${values.write}: ${(e as Error).message}`); process.exit(1); }
} else if (values.rebuild) {
  const through = values.through ?? lastUsCashSession(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(through)) { console.error("bars --rebuild: --through must be YYYY-MM-DD"); process.exit(2); }
  const symbols = values.symbols ? values.symbols.split(",").map((s) => s.trim()).filter(Boolean)
    : [...new Set([...existingBarSymbols(values.in), ...chainRefreshSymbols(loadUniverse(values.in))])];
  const r = await rebuildBars({ symbols, through, dir: values.in, force: values.force });
  console.error(`[bars] rebuild through ${through} (Yahoo chart v8): wrote ${r.written.length} · already fresh ${r.skipped.length} · failed ${Object.keys(r.failed).length}`);
  for (const [s, e] of Object.entries(r.failed)) console.error(`[bars]   failed ${s}: ${e}`);
  for (const [s, e] of Object.entries(r.behind)) console.error(`[bars]   behind ${s}: ${e}`);
  console.log(r.written.join(","));
  if (r.written.length === 0 && Object.keys(r.failed).length) process.exit(1);
} else if (values.need) {
  if (!values.through || !/^\d{4}-\d{2}-\d{2}$/.test(values.through)) {
    console.error("usage: npm run bars -- --need --through YYYY-MM-DD [--in data/in]");
    process.exit(2);
  }
  console.log(symbolsNeedingBarsRefresh(chainRefreshSymbols(loadUniverse(values.in)), values.through, values.in).join(","));
} else {
  console.error("usage: npm run bars -- --need --through YYYY-MM-DD | --write SYM | --rebuild [--through D] [--symbols A,B] [--force]");
  process.exit(2);
}
