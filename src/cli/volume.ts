/** UA option alerts: src/options/unusual.ts, thresholds config/unusual-activity.json. npm run volume [-- --out <outDir()>/volume-latest.md] [--no-alarms]. Symbols: fixed 35 (data/in/watchlist.json must match; drift warns and does not override). No mega-cap defaults; RH 自选 never overrides. Chains: data/in/*-chain.json
 * (expired contracts dropped; chains >1 trading day old labelled 过时, no alarms). Also writes volume-latest.json with per-chain freshness. */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { yahooDaily } from "../adapters/yahoo.ts";
import { Store } from "../store.ts";
import { parseChain, type Chain } from "../options/chain.ts";
import { loadUniverse } from "../macro/universe.ts";
import { buildVolumeReport, volumeAlarmItems, type Bar } from "../macro/volume.ts";
import { outPath, writeAtomic } from "../storage/paths.ts";
import { uaConfig } from "../options/unusual.ts";

const { values } = parseArgs({ options: { out: { type: "string", default: outPath("volume-latest.md") }, "no-alarms": { type: "boolean" }, in: { type: "string", default: "data/in" } } });
const now = new Date();
const symbols = loadUniverse(values.in);
const bars: Record<string, Bar[]> = {}; const failed: Record<string, string> = {};
await Promise.all(symbols.map(async (s) => {
  try {
    let b: Bar[] = (await yahooDaily(s, 95)).filter((x) => x.v > 0);
    // only completed sessions: drop today's bar while the US market is open/pre-open
    const today = now.toLocaleDateString("en-CA", { timeZone: "America/New_York" }), hm = Number(now.toLocaleTimeString("en-GB", { timeZone: "America/New_York", hour12: false }).slice(0, 5).replace(":", ""));
    if (b.at(-1)?.t === today && hm < 1615) b = b.slice(0, -1);
    bars[s] = b;
  } catch (e) { failed[`${s} (yahoo)`] = (e as Error).message; }
}));
const chains: Chain[] = [];
if (existsSync(values.in)) for (const f of readdirSync(values.in).filter((x) => x.endsWith("-chain.json")).sort()) {
  try { chains.push(parseChain(JSON.parse(readFileSync(`${values.in}/${f}`, "utf8")))); } catch (e) { failed[`${values.in}/${f}`] = (e as Error).message; }
}
const { cfg: ua, warnings: uaWarn } = uaConfig();
for (const w of uaWarn) console.error(`[volume] ${w}`);
const res = buildVolumeReport({ now, bars, chains, failed, ua });
if (!values["no-alarms"] && res.strong.length) { const st = new Store(process.env.ALPHA_DB ?? "data/alpha-news.sqlite"); st.insert(volumeAlarmItems(res.strong, now), { stance: "center", tier: 2 }, now); st.close(); }
const jsonPath = values.out.replace(/\.md$/, "") + ".json"; // chain freshness (stale / asOfDate / droppedExpired) for machines
for (const [p, body] of [[values.out, res.md], [jsonPath, JSON.stringify({ generatedAt: now.toISOString(), chains: res.chains, strong: res.strong, ua: res.ua, failed: res.failed }, null, 2) + "\n"]] as const) writeAtomic(p, body);
process.stdout.write(res.md + "\n");
console.error(`[volume] ${symbols.length} symbols, ${chains.length} chains (${res.chains.filter((c) => c.stale).length} 过时), ${res.ua.groups.length} UA groups (${res.ua.candidates} 量>OI candidates), ${res.strong.length} alarms, ${Object.keys(failed).length} failed → ${values.out}`);
