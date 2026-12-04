/** npm run bars -- --rebuild (src/adapters/barsRebuild.ts): Yahoo daily → Robinhood-shaped bars file. Fake fetch, temp dir only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toBarsDoc, rebuildBars, existingBarSymbols } from "../src/adapters/barsRebuild.ts";
import { parseBars, barsNeedRefresh } from "../src/adapters/bars.ts";
import type { ChartResult } from "../src/adapters/yahooChart.ts";

const NOW = new Date("2026-11-30T23:00:00Z");
const series = (sym: string, days: string[], vol = 1000): ChartResult => ({ symbol: sym, ok: true, source: `Yahoo chart ${sym}`, price: 101, at: NOW.toISOString(), tz: "America/New_York", prevClose: 100,
  daily: days.map((t, k) => ({ t, o: 100 + k, h: 102 + k, l: 99 + k, c: 101 + k, v: vol })), intraday: [] });

test("toBarsDoc: keeps completed sessions ≤ through, Robinhood row shape, parseBars-compatible", () => {
  const d = toBarsDoc("SPY", series("SPY", ["2026-11-25", "2026-11-27", "2026-11-30", "2026-12-01"]), "2026-11-30", NOW)!;
  assert.deepEqual(d.bars.map((b) => b.begins_at.slice(0, 10)), ["2026-11-25", "2026-11-27", "2026-11-30"]);
  assert.match(d.source, /Yahoo chart SPY/);
  assert.equal(parseBars(d).at(-1)!.c, 103);
  assert.equal(toBarsDoc("SPY", series("SPY", ["2026-11-30"], 0), "2026-11-30", NOW), null, "zero-volume equity bars are not sessions");
  assert.equal(toBarsDoc("^VIX", series("^VIX", ["2026-11-30"], 0), "2026-11-30", NOW)!.bars.length, 1, "indices have no volume");
  assert.equal(toBarsDoc("X", { symbol: "X", ok: false, source: "Yahoo chart X", error: "HTTP 404" }, "2026-11-30", NOW), null);
});

test("rebuildBars: stale file refreshed, fresh file skipped, failure reported, BRK.B → BRK-B for Yahoo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bars-rebuild-"));
  try {
    const stale = toBarsDoc("QQQ", series("QQQ", ["2026-11-19", "2026-11-20"]), "2026-11-20", NOW)!;
    writeFileSync(join(dir, "QQQ-bars.json"), JSON.stringify(stale));
    writeFileSync(join(dir, "TLT-bars.json"), JSON.stringify(toBarsDoc("TLT", series("TLT", ["2026-11-27", "2026-11-30"]), "2026-11-30", NOW)!));
    assert.deepEqual(existingBarSymbols(dir).sort(), ["QQQ", "TLT"]);
    const asked: string[] = [];
    const fake = async (s: string): Promise<ChartResult> => { asked.push(s); return s === "NOPE" ? { symbol: s, ok: false, source: `Yahoo chart ${s}`, error: "HTTP 404" } : series(s, ["2026-11-27", "2026-11-30"]); };
    const r = await rebuildBars({ symbols: ["QQQ", "TLT", "BRK.B", "NOPE"], through: "2026-11-30", dir, now: NOW, fetch: fake });
    assert.deepEqual(r.written, ["BRK.B", "QQQ"]);
    assert.deepEqual(r.skipped, ["TLT"]);
    assert.equal(r.failed.NOPE, "HTTP 404");
    assert.ok(asked.includes("BRK-B") && !asked.includes("TLT"));
    assert.equal(barsNeedRefresh("QQQ", "2026-11-30", dir), false);
    assert.equal(JSON.parse(readFileSync(join(dir, "QQQ-bars.json"), "utf8")).bars.at(-1).begins_at, "2026-11-30T00:00:00Z");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
