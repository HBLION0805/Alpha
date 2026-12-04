/** Monitoring CLI local inputs (src/monitor/inputs.ts) + mentor-week events (src/monitor/events.ts). Temp dirs only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJournal, openPositions, riskState, loadTactical } from "../src/monitor/inputs.ts";
import { parseChecklistWeek } from "../src/monitor/events.ts";

test("journal: open positions skip closed and unfilled (openedAt null); equity, opened-today risk, long book", () => {
  const dir = mkdtempSync(join(tmpdir(), "mon-journal-"));
  try {
    writeFileSync(join(dir, "paper.json"), JSON.stringify({ capital: 5000, entries: [
      { id: "a", symbol: "SPY", openedAt: "2026-11-20T15:00:00Z", closedAt: "2026-11-21T15:00:00Z", pnl: -80, maxLoss: 50, stop: "690" },
      { id: "b", symbol: "QQQ", openedAt: "2026-12-01T15:00:00Z", maxLoss: 40, stop: "640", view: { direction: "bullish" } },
      { id: "c", symbol: "IWM", openedAt: "2026-12-01T16:00:00Z", maxLoss: 30, stop: "280", strategy: "put_debit_spread", view: { direction: "bearish" } },
      { id: "d", symbol: "TLT", openedAt: null, maxLoss: 25, stop: "80" },
    ] }));
    const j = readJournal(dir, 9999);
    assert.equal(j.capital, 5000);
    assert.deepEqual(openPositions(j).map((p) => [p.id, p.direction]), [["b", "多"], ["c", "空"]]);
    const rs = riskState(j, "2026-12-01");
    assert.equal(rs.equity, 4920);
    assert.equal(rs.opened, 70);
    assert.equal(rs.longBookUsd, 40);
    assert.equal(readJournal(join(dir, "nope"), 5000).entries.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("tactical: named list first, then top-|RS| screener rows without benchmarks / levered / illiquid", () => {
  const dir = mkdtempSync(join(tmpdir(), "mon-tac-"));
  try {
    writeFileSync(join(dir, "tactical.json"), JSON.stringify([{ symbol: "nvda", why: "黄仁勋听证（大佬点名）" }]));
    const scr = join(dir, "screener.json");
    writeFileSync(scr, JSON.stringify({ as_of_et: "2026-11-30 14:16 ET", rows: [
      { symbol: "QQQ", is_benchmark: true, rs_5d_vs_qqq: 0 }, { symbol: "SOXL", is_levered: true, rs_5d_vs_qqq: 30 },
      { symbol: "AAA", rs_5d_vs_qqq: -12, atr14_pct: 6 }, { symbol: "BBB", rs_5d_vs_qqq: 3 }, { symbol: "CCC", rs_5d_vs_qqq: 15, liquidity_caution: true },
    ] }));
    const t = loadTactical(dir, scr, 3);
    assert.deepEqual(t.list.map((x) => x.symbol), ["NVDA", "AAA", "BBB"]);
    assert.equal(t.list[1]!.atrPct, 6);
    assert.match(t.list[1]!.source, /2026-11-30 14:16 ET/);
    assert.match(loadTactical(dir, join(dir, "missing.json")).notes.join(), /不存在/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("events: mentor checklist week bullets → dated events with the checklist as source", () => {
  const md = "# x\n\n## 当周（12/28–01/01）日历要点\n- 周二 12/29：消费者信心\n- 周四 01/01：休市\n- 新闻：不是事件\n\n## G. 其它\n- 周一 01/05：不在本节";
  assert.deepEqual(parseChecklistWeek(md, 2026).map((e) => e.date), ["2026-12-29", "2027-01-01"]);
  assert.equal(parseChecklistWeek(md, 2026)[0]!.source, "大佬教学清单.md 当周日历要点");
  assert.deepEqual(parseChecklistWeek("no section", 2026), []);
});
