import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normPdf } from "../src/options/bs.ts";
import { fetchCboeRaw } from "../src/options/gex.ts";
import { computeRhGex, parseRhSnapshot, renderGexCompare, rhGexSets, type RhCoverage, type RhGexResult } from "../src/options/gexRobinhood.ts";
import { rhCompareSection, type RhGexConfig } from "../src/options/gexRhStore.ts";

// Synthetic only. spot 100, fetchedAt Fri 2026-12-04 10:00 ET, planned expiry 12-18, window ±5%.
type C = { id: string; exp?: string; K: number; type: "call" | "put"; oi: number; g?: string; iv?: string };
const snap = (cs: C[], w = 0.05) => ({
  symbol: "X", fetchedAt: "2026-12-04T15:00:00Z", spot: 100, expiries: ["2026-12-18"], monthly: "2026-12-18", strikeWindowPct: w,
  instruments: [{ data: { instruments: cs.map((c) => ({ id: c.id, expiration_date: c.exp ?? "2026-12-18", strike_price: c.K.toFixed(4), type: c.type })) } }],
  quotes: [{ data: { results: cs.map((c) => ({ quote: { instrument_id: c.id, gamma: c.g ?? "0.05", open_interest: c.oi, implied_volatility: c.iv ?? "0.30" } })) } }],
});
const calls: C[] = [{ id: "c96", K: 96, type: "call", oi: 10 }, { id: "c100", K: 100, type: "call", oi: 50 }, { id: "c104", K: 104, type: "call", oi: 1000 }, { id: "p96", K: 96, type: "put", oi: 1 }];
const input = (cs: C[], coverage?: RhCoverage | null) => { const p = parseRhSnapshot(snap(cs)); return { symbol: "X", status: "ok" as const, fetchedAt: p.fetchedAt, sets: rhGexSets(p), coverage }; };
const cov = (o: Partial<RhCoverage>): RhCoverage => ({ lo: 95, hi: 105, planned: ["2026-12-18"], plannedFrom: "chain", missingExpiries: [], perExpiry: {},
  listedInWindow: 5, quotedInWindow: 4, ratio: 0.8, pagingTruncated: false, futureQuoteTimes: 0, complete: true, reasons: [], ...o });

test("render: no flip in window shows 窗口内无翻转（±5%）; edge walls marked 窗口边缘; window in 到期范围", () => {
  const md = renderGexCompare([], [input(calls, cov({}))]).join("\n");
  assert.match(md, /\| X \| Robinhood \| [^|]+ \| 12-18 · ±5% \| 100 \| \+\$\d+M \| 窗口内无翻转（±5%） \| 104（窗口边缘） \| 96\.00（窗口边缘） \|/);
  assert.match(md, /\| 最近到期 \/ 最近两个到期 \/ 月度到期 \/ 合计 \| 12-18 \| [^|]+ \| 窗口内无翻转（±5%） \| 窗口内无 \| 104（窗口边缘） \| 96\.00（窗口边缘） \| 4 \|/);
  const inner = renderGexCompare([], [input(calls.map((c) => (c.id === "c100" ? { ...c, oi: 5000 } : c)), cov({}))]).join("\n");
  assert.match(inner, /\| 100 \| 96\.00（窗口边缘） \|/, "interior call wall not marked");
});

test("render: incomplete / unknown coverage adds a ⚠️ 覆盖不全 / 覆盖未知 row; counts line shows 已过期, 非计划到期, 覆盖率", () => {
  const cs = [...calls, { id: "old", exp: "2026-12-03", K: 100, type: "call" as const, oi: 5 }, { id: "wk", exp: "2026-12-11", K: 100, type: "call" as const, oi: 5 }];
  const ok = renderGexCompare([], [input(cs, cov({}))]).join("\n");
  assert.ok(!ok.includes("⚠️ 覆盖"), "complete coverage → no warning row");
  assert.match(ok, /- 剔除：无报价 0，gamma 缺失 0，OI 缺失 0，OI=0 0，已过期 1，非计划到期 1（不参与计算）；覆盖率 4\/5（80%）/);
  const reasons = ["a", "b", "c", "d", "e"];
  const bad = renderGexCompare([], [input(cs, cov({ complete: false, reasons }))]);
  const i = bad.findIndex((l) => l.startsWith("| X | Robinhood | 2026"));
  assert.equal(bad[i + 1], "| X | Robinhood | ⚠️ 覆盖不全：a；b；c 等 5 条 | — | — | — | — | — | — |");
  assert.match(bad[i]!, /\+\$\d+M/, "numbers stay visible");
  const unk = renderGexCompare([], [input(cs, null)]), j = unk.findIndex((l) => l.startsWith("| X | Robinhood | 2026"));
  assert.equal(unk[j + 1], "| X | Robinhood | ⚠️ 覆盖未知（旧快照无 coverage 元数据） | — | — | — | — | — | — |");
  assert.match(unk.join("\n"), /覆盖率 未知/);
});

test("flip interpolation: synthetic two-strike book gives a flip strictly between grid points where net gamma changes sign, and |G(flip)| is near 0", () => {
  const p = parseRhSnapshot(snap([{ id: "p", K: 98, type: "put", oi: 1000 }, { id: "c", K: 102, type: "call", oi: 1000 }]));
  const r = computeRhGex("X", p) as RhGexResult;
  assert.ok(r.ok && r.flip != null);
  const T = (Date.parse("2026-12-18T20:00:00Z") - Date.parse(p.fetchedAt)) / (365 * 86400_000), iv = 0.3;
  const bs = (S: number, K: number) => { const d1 = (Math.log(S / K) + (0.04 + iv * iv / 2) * T) / (iv * Math.sqrt(T)); return normPdf(d1) / (S * iv * Math.sqrt(T)); };
  const G = (x: number) => (bs(x, 102) - bs(x, 98)) * 1000 * 100 * x * x * 0.01;
  const grid = Array.from({ length: 161 }, (_, i) => 100 * (0.95 + 0.1 * i / 160)), i = grid.findIndex((g, k) => g < r.flip! && grid[k + 1]! > r.flip!);
  assert.ok(i >= 0, `flip ${r.flip} strictly between grid points`);
  assert.ok(Math.sign(G(grid[i]!)) !== Math.sign(G(grid[i + 1]!)), "sign change bracketed");
  assert.ok(r.flip > 98 && r.flip < 102);
  const scale = Math.max(...grid.map((x) => Math.abs(G(x))));
  assert.ok(Math.abs(G(r.flip)) < 1e-3 * scale, `|G(flip)|=${Math.abs(G(r.flip))} vs max ${scale}`);
});

test("brief rhCmp: §5.1b renders from data/in snapshots (missing → 数据缺失, ok → numbers) and never throws", () => {
  const inDir = mkdtempSync(join(tmpdir(), "rhbrief-"));
  mkdirSync(join(inDir, "rh-gex", "2026-12-04"), { recursive: true });
  writeFileSync(join(inDir, "rh-gex", "2026-12-04", "SPY.json"), readFileSync(new URL("./fixtures/rh-gex-SPY-mini.json", import.meta.url)));
  const cfg: RhGexConfig = { symbols: ["SPY", "QQQ"], maxAgeH: 18, windowPct: 0.05, windowBySymbol: {} };
  const md = rhCompareSection(inDir, cfg, [], new Date("2026-12-04T18:00:00Z")).join("\n");
  assert.match(md, /\| SPY \| CBOE \| 不可用（离线） \|/); assert.match(md, /\| QQQ \| Robinhood \| 数据缺失 \|/);
  assert.match(md, /\| SPY \| Robinhood \| 2026\/12\/4 [^|]+ \| [^|]+ · ±\d+(\.\d+)?% \| 731 \| [+−]\$[\d.]+[MB] \|/);
  assert.match(md, /\| SPY \| Robinhood \| ⚠️ 覆盖未知/, "committed fixture predates coverage metadata");
  assert.doesNotThrow(() => rhCompareSection(inDir, { ...cfg, symbols: null as unknown as string[] }, [], Date.now()));
  assert.match(rhCompareSection(inDir, { ...cfg, symbols: null as unknown as string[] }, [], Date.now())[0]!, /Robinhood GEX 对照不可用/);
  assert.match(readFileSync(new URL("../src/cli/brief.ts", import.meta.url), "utf8"), /rhCompareSection\("data\/in", rhGexConfig\(\), gex, now\)/, "brief uses the helper");
});

test("CBOE HTML/403 detection: fetchCboeRaw on an HTML body or 403 returns the 'CBOE 返回 HTML 而非 JSON（多为 403 拒绝访问）' error", async () => {
  const MSG = "CBOE 返回 HTML 而非 JSON（多为 403 拒绝访问）", urls: string[] = [];
  const html = await fetchCboeRaw("SPY", async (u) => { urls.push(u); return "\n<!DOCTYPE html><title>403 Forbidden</title>"; });
  assert.deepEqual(html, { json: null, error: MSG }); assert.equal(urls.length, 2, "tries SYM then _SYM");
  assert.deepEqual(await fetchCboeRaw("SPY", async () => { throw new Error("curl: (22) The requested URL returned error: 403"); }), { json: null, error: MSG });
  const good = { data: { options: [{ option: "SPY261218C00700000" }] } };
  assert.deepEqual(await fetchCboeRaw("SPY", async () => JSON.stringify(good)), { json: good });
});

test("--batches: ≤20 ids per line, only planned/in-window/active ids; exit 3 when an edge is not reached", () => {
  // far-future expiries so the CLI's real-clock plan is stable: nearest two (2099-01-02, 01-05) planned, 01-09 not, no monthly in range
  const exps = ["2099-01-02", "2099-01-05", "2099-01-09"], strikes = Array.from({ length: 41 }, (_, i) => 90 + i * 0.5);
  const inst = (drop: (e: string, t: string, K: number) => boolean = () => false) => [
    ...exps.flatMap((e) => strikes.flatMap((K) => (["call", "put"] as const).filter((t) => !drop(e, t, K)).map((t) => ({ id: `${e}-${t}-${K}`, expiration_date: e, strike_price: K.toFixed(4), type: t, state: "active", chain_symbol: "X" })))),
    { id: "inactive", expiration_date: exps[0], strike_price: "100.0000", type: "call", state: "inactive", chain_symbol: "X" },
  ];
  const run = (instruments: unknown[]) => {
    const raw = mkdtempSync(join(tmpdir(), "rhbatch-"));
    [{ data: { results: [{ quote: { symbol: "X", last_trade_price: "100" } }] } }, { data: { chains: [{ symbol: "X", expiration_dates: exps }] } }, { data: { instruments, next: null } }]
      .forEach((p, i) => writeFileSync(join(raw, `${i}.json`), JSON.stringify(p)));
    return spawnSync(process.execPath, ["src/cli/gexRh.ts", "--batches", "x", "--raw", raw, "--window", "0.05"], { encoding: "utf8" });
  };
  const ok = run(inst()), lines = ok.stdout.trim().split("\n").map((l) => JSON.parse(l) as string[]), ids = lines.flat();
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(lines.every((l) => l.length >= 1 && l.length <= 20)); assert.equal(ids.length, 21 * 2 * 2); assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((id) => /^2099-01-0[25]-(call|put)-\d+(\.5)?$/.test(id) && +id.split("-").at(-1)! >= 95 && +id.split("-").at(-1)! <= 105), "planned + in window");
  assert.ok(!ids.includes("inactive")); assert.match(ok.stderr, /ids 84 · 行权价 95–105/); assert.match(ok.stderr, /✅/);
  const gap = run(inst((e, t, K) => e === "2099-01-05" && t === "put" && K > 104));
  assert.equal(gap.status, 3); assert.match(gap.stderr, /2099-01-05 put 行权价未覆盖到上沿 105 → 先补翻 instrument 页/);
  assert.equal(run(inst()).stdout, ok.stdout, "deterministic");
  const bad = spawnSync(process.execPath, ["src/cli/gexRh.ts", "--batches", "../x", "--raw", "."], { encoding: "utf8" });
  assert.equal(bad.status, 2); assert.match(bad.stderr, /标的代码不合法/);
});
