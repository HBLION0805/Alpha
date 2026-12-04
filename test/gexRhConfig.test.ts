import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rhGexConfig, rhWindowFor } from "../src/options/gexRhStore.ts";
import { renderGexCompare } from "../src/options/gexRobinhood.ts";

test("RH GEX config: per-symbol window override, repo config covers SPY QQQ NVDA IWM SMH", () => {
  const d = mkdtempSync(join(tmpdir(), "rhcfg-")), p = join(d, "gex.json");
  writeFileSync(p, JSON.stringify({ rhSymbols: ["SPY", "NVDA"], rhWindowPct: 0.05, rhWindowPctBySymbol: { nvda: 0.1, BAD: 3 } }));
  const c = rhGexConfig(p, {});
  assert.equal(rhWindowFor(c, "NVDA"), 0.1); assert.equal(rhWindowFor(c, "spy"), 0.05); assert.equal(rhWindowFor(c, "BAD"), 0.05);
  const repo = rhGexConfig("config/gex.json", {});
  assert.deepEqual(repo.symbols, ["SPY", "QQQ", "NVDA", "IWM", "SMH"]);
  assert.equal(rhWindowFor(repo, "NVDA"), 0.1); assert.equal(rhWindowFor(repo, "IWM"), 0.05);
});

test("§5.1b says plainly when CBOE is down and that Robinhood is the only source; no numbers invented", () => {
  const md = renderGexCompare([{ symbol: "SPY", ok: false, error: "CBOE 返回 HTML 而非 JSON（多为 403 拒绝访问）" }], [{ symbol: "SPY", status: "missing" }]).join("\n");
  assert.match(md, /CBOE 来源目前不可用/); assert.match(md, /暂只用 Robinhood 来源/); assert.match(md, /数据缺失/);
  assert.doesNotMatch(md, /\$\d/);
});
