# Alpha progress

**Goal:** a macro-trading decision aid for one user. In priority order:
1. News and event alerts (the core feature).
2. Daily macro brief with a macro-first conclusion.
3. Risk and discipline gates: defined risk, caps, NO_TRADE.
4. Mentor knowledge base feeding 1–3.

Technicals are for timing only. Update this file after every task.

_Last updated 2026-11-09 ET (drop unfinished Robinhood daily bars. Previously: brief data semantics — quote stamps, weekend VIX not a new event, KOSPI vs US not one timestamp, no OAS/volume invention, duration note. Universe drift no longer overrides. Previously 2026-11-06 宏观钉死)._

**Delivery is handled:** the 30-minute weekday routine `alpha-2` (08:00–18:30 ET) runs the alerts and messages the user, starting 2026-10-15. The CPI lag on 10/14 happened only because routines had not started yet.

## 2026-12-04 — regenerable output moved to data/reports (reset-safe)
- `data/out/` was wiped on every box reset ("out" is a reserved directory name; 2026-10-30 and ongoing), taking the QA C1 brief archive `briefs/` with it. `outDir()` (src/storage/paths.ts) now defaults to `data/reports` (`ALPHA_OUT_DIR` still overrides); every CLI default and scripts/run.sh go through it.
- One-time copy: `migrateLegacyOutDir()` / scripts/migrate-out-dir.ts (called by run.sh, job.sh, restore.sh) copies `data/out` → `data/reports` (recursive, timestamps kept, `data/out` left in place) only when `ALPHA_OUT_DIR` is unset and `data/reports` does not exist. Tests: test/outDir.test.ts.
- QA C1 now reads `data/reports/briefs/` (docs/RUNTIME.md §10). DK's untracked `qa/checklist.md` and the QA routine must be updated to that path after merge. C2/C3 unchanged (data/journal).

## 2026-12-04 — GEX second source: Robinhood MCP snapshots (READ-ONLY)
- `src/options/gexRobinhood.ts`: parse/compute a saved snapshot (`data/in/rh-gex/<date>/<SYM>.json`), same naive GEX convention as CBOE; Robinhood gamma is per $1/share (BS check near ATM ratio 0.92–1.02, no conversion). `assembleRhSnapshot` (raw pages → snapshot; no spot / no quotes → error, never invented), `planRhGex` (nearest 2 expiries + third-Friday monthly), `RH_GEX_WINDOW_PCT` ±5%.
- `src/options/gexRhStore.ts`: atomic write, `latestRhSnapshot`, `loadRhForSymbols` (missing / stale >18h / ok), optional `refreshRhGex` over the read-only `ChainSource`. `npm run gex-rh` (`--status` / `--build` / `--plan` / `--refresh` / `--show`).
- Brief §5.1b: CBOE and Robinhood side by side, never reconciled; offline → CBOE rows 不可用（离线）; a missing/stale snapshot never fails the brief. config/gex.json `rhSymbols` / `rhMaxAgeH` / `rhWindowPct`. Routine: docs/ROUTINE_GEX_RH.md. Tests: test/gexRobinhood.test.ts, test/gexRhCli.test.ts.
- Review fixes (EL, PR #39): snapshot `coverage` metadata (listing reaches lo/hi per expiry×call/put, edge strikes quoted, planned expiries from the chain page incl. holiday-Thursday monthly, paging truncated) → `⚠️ 覆盖不全` row in §5.1b; viewer-now expiry rule (past expiries and same-day after 16:15 ET dropped); snapshot time in the future (>0.1h) = 不可用; future quote times ignored; flip/walls outside the window shown as `窗口内无翻转（±x%）` / `（窗口边缘）`; window % in the 到期范围 cell; per-symbol window (`rhWindowPctBySymbol`, NVDA ±10%); symbol/date validated before file paths; `--batches` prints ≤20-id quote batches.
- Coverage now SPY, QQQ, NVDA, IWM, SMH. CBOE delayed quotes return HTTP 403 to the box since 2026-12-04: per DK/HBL, Robinhood only for now, no workaround; §5.1b says so. docs/ROUTINE_GEX_RH.md is the final, self-contained routine for the ~15:45 ET trading-day refresh. Tests: test/gexRhCoverage.test.ts, test/gexRhRender.test.ts, test/gexRhConfig.test.ts.

## Status

| Goal | Modules | Wired into run.sh | Actually ran | Status |
|---|---|---|---|---|
| (1) Alerts | ingest/rss, adapters/rss, sources, store, normalize, adapters/nlp, cluster, noise, score, alerts, cli/poll, cli/alerts | yes, every run | 2 manual runs; routine alpha-2 from 10/15 | ✅ scheduled + delivered (alpha-2) |
| (1) recall | score `shipping` topic + stemmed war terms; cluster Gulf/chokepoint event family | yes | Hormuz/Aramco fixture: one 6-outlet cluster, score **90** (was 43) | ✅ P2 done; golden recall 1.0, precision 0.897 (gate 0.88) |
| (1) Trump | trump.ts, ingest/xTrump.ts; sources `trump_truth` (trumpstruth.org RSS) + `trump_x` (data/in/x-trump.json from the routine's x MCP call) | yes (poll + alerts) | live 10/15: feed 100 items, 5 market posts in 3 days scored 73–76; X file 10 link-only posts (ignored) | ✅ new; X needs the alpha-2 step below |
| (1) | ingest/alpacaNewsWs, cli/stream | no | REST backfill only | optional |
| (2) Brief | macro/brief + cli/brief (`npm run brief`): macro + premarket + scenarios + levels + calendar, ONE verdict, 7 sections | yes, every run (macro-latest.json still feeds the digest) | live 10/14 22:33 ET: NO_TRADE, leader hawkish, 35 series fetched once, 0 failed | ✅ P3 done; old cli/macro, premarket, scenarios deleted |
| (2) plan | macro/tradeplan.ts: brief §2.1 今日交易计划 (if-then candidates, confirmation ≥3/4, explicit no-trade list; only planned triggers intraday) | yes, every brief | live 10/15 09:40: hawkish leader, SPY/QQQ/IWM short 2/4, TLT short 1/4 → NO_TRADE | ✅ new |
| (2) oil | macro/oil.ts: 【用户要求】原油, brief §3.1 right after bonds (user's own requirement, not mentor/DK) | yes, every brief | live 10/15 09:00: WTI 94.00, Brent 104.42, spread $10.42 (5d −$2.37), no alarm | ✅ alarms OIL_SPIKE 80 / OIL_CRASH 70 / BRENT_WTI_WIDEN 65 (+5 with shipping news) → alerts |
| (2) timing | macro/volume, levels, adapters/bars, adapters/indicators | volume in its windows; levels inside the brief | levels live in the brief (SPY/QQQ/IWM) | ok / volume still needs `data/in/` chains |
| (3) Gates | options/rules, pretrade, discipline, stops, adjust, payoff, bs | via `options --proposal` (manual) | tests + examples | ✅ logic |
| (3) | options/plan (managementPlan + Kelly cap + take-profit ladder), printed with every proposal | `options --proposal` | examples | ✅ wired (Kelly only when `pAssumed` is given) |
| (3) | rules.effectiveRules: user overrides may only lower caps (1%, 3%, 1 adjustment, 2% daily, maxConcurrentPositions 10) | everywhere checkBook is used | tests | ✅ new |
| (3) | discipline: motive check (share/entertain/excitement → BLOCK), concurrent cap, ownership + premature-exit prompts | pretrade | tests | ✅ new (mentor-winrate-review) |
| (3) | options/journal (+ paper fields), options/readiness, cli/readiness (`npm run readiness`) | manual | example journal only | ✅ built / ⚠️ no paper trades logged yet |
| (3) | options/paper + cli/paper (`npm run paper -- open\|close\|list\|mark`) → data/journal/paper.json | manual | live smoke test 10/14 (INTC; refused on PPI 48h BLOCK) | ✅ new; no order path |
| (3) | options/riskplan: mandatory on `paper open` (hedge method + detail; stock −7% stop + invalidation; option max loss + invalidation + stored 30/30 date / −30% level; ≤1% hard cap; first stop wins, never widen); journal `kind: formal\|practice` (practice excluded from readiness, shown separately) | via paper open | tests | ✅ new |
| (3) | review/critique (唱反调, deterministic) before every `paper open`; docs/CRITIQUE_PROMPT.md for chat | via paper open | tests + live smoke | ✅ new |
| (3/2) | options/chain, robinhood, dashboard, matrix, ivhistory, events | only if `data/in/spy-chain.json` exists | never | frozen |
| (4) KB | knowledge/*, catalog.json (67 items, 27 sources) | cited by brief, pretrade, readiness | yes | ok |
| (3) tier-2 08:30 releases | calendar: CLAIMS (DOL rule + exceptions), HOUSING / DURABLES / TRADE (Census); tier 2 = listed only | brief §6 今天 8:30 / premarket 今日经济日历 / card §7 | test/releases.test.ts | ✅ 2026-10-19 |
| (3) VIX 分档 (user infographic) | oilvix.ts vixRegime: 🟢/🟡/🟠/🔴 bands + ⚡ 急升 / ↘ 回落; phase-1 override of 分批布局 | brief §4 | test/vixregime.test.ts | ✅ 2026-10-19 |
| (3) 今日能不能睡 (mentor day list) | macro/sleepday.ts + nyse.ts: OpEx / quad witching / FOMC / Fed speakers / Trump 24h / CPI·NFP vs Monday / summer / Xmas–NY / Thanksgiving week / long-weekend eve; 不能睡 wins | brief §1 (premarket + afternoon) | test/sleepday.test.ts | ✅ 2026-10-18 |
| (3) oil / VIX (mentor premarket video) | macro/oilvix.ts: oil 1d/5d speed ⚡, demand-vs-supply heuristic (copper HG=F), JETS/XLY pressure note, VIX vs SPX/NDX 方向确认 / 背离; mentor `oil_speed` / `vix_confirm` / `oil_squeeze`; VIX call hedge = phase-2 reference | brief oil block + §4 | test/oilvix.test.ts | ✅ 2026-10-18 |
| (3) liquidity watch | macro/liquidity.ts: SOFR−IORB, SOFR−2Y, WRESBAL 13w, MOVE, BTC vs $70k/200DMA → 逆风减弱（观察）/ 顺风确认 / 无信号 (flag only); mentor `liquidity_chain` on plan card + §1.1 | brief §1.2 every run (6h cache) | test/liquidity.test.ts | ✅ 2026-10-18 |
| (3) daily cap / covered-call stop | countsTowardDailyCap everywhere (real_practice out of pretrade + 暴怒 breach too); risk plan stock-leg −7% stop + 30/30 for stock+option structures; mark-time stopHits | via paper / brief / readiness | test/stockleg.test.ts | ✅ 2026-10-17 |
| (3) stock legs / daily cap | journal.ts normalizeLeg (stock { qty, price } → premium/strike) in mark / expire / load; expire settles combos with stock; practice hard-refuse only for undefined max loss; mentor_shadow counts toward the $100/day cap (countsTowardDailyCap: brief 暴怒, 暴怒 tag, readiness day check) | via paper / brief / readiness | test/stockleg.test.ts | ✅ 2026-10-17 |
| (3) shadow | shadow/engine.ts + cli/shadow.ts: forward tracking of backtest tracks A (v2a) / B (v2b + 200DMA short block), $5k virtual each, separate ledger; weekly §八之五 | run.sh weekdays 16:30–18:59 ET after the brief | first run 2026-10-17 (start 10/16 close) | ✅ new 2026-10-17; info only |
| (3/4) 导师提醒 | review/mentor.ts: brief §1.1 导师提醒 (state-selected, ≤3, rotating verbatim quotes); plan card / paper open "导师怎么说" per warn tag; losing close → 4 attribution questions + 🔁 repeat error (30 days) | brief every run; card; paper open/close/expire | tests (230 passing); samples in /workspace/mentor-inbox/samples/ | ✅ new 2026-10-17; warn-only |
| (3/4) psych | knowledge/mentor/psychology/ (12 verbatim topic files + video summary + 7 images, manifest-verified); options/psych.ts warn tags (72h, add-to-loser, pyramid, size after wins, day after big win, entry window, put strike, ticker magnetism); `paper journal` 6 问 + 赚钱但做错; loss classes risk/variance; weekly §八之四 交易信心; ROUTINE_WEEKLY 周末清单 | via paper open / review / weekly | tests (225 passing) | ✅ new 2026-10-17; warn-only, defaults untested; 72h rule uses the official FOMC/CPI/NFP calendar (knowledge/calendar/major-events-2026-2027.json) |

## Phase: paper trading (now)

Paper-trade simulated entries on real data. Journal every trade, review every trade, focus on logic and rule-keeping, not P&L.

- **Journal support (added):** `mode: "paper"`, `capitalAtEntry`, `thesisRecordedAt` / `stopRecordedAt` (must be ≤ `openedAt`), `violations[]`, `motive`, `concurrentAtEntry`, `exitKind` + `timeStopAt` (premature-exit detection), `lossReview {errorClass: judgment|execution, errorTags[]}`. Example: `examples/paper-journal.json`.
- **Live-readiness scorecard** (`npm run readiness -- --journal data/journal/paper.json`), Chinese output, paper trades only. All five must pass:
  1. ≥30 paper trades over ≥60 days, including a shock period (VIX > VIX3M from the macro store, or a high-impact release day).
  2. Positive expectancy, still positive without the top 2 winners. Win rate is context only (mentor: a low win rate is fine if losses stay controlled).
  3. No trade lost >1% and no day lost >2%; max drawdown reported.
  4. Violations ≤1 (chasing, unplanned add, emotional sizing, share/entertain motive, over the concurrent cap); thesis and stop recorded before entry on every trade. Also reports peak concurrent positions and premature exits.
  5. Every loss reviewed and classified judgment vs execution; repeated error tags flagged.
  After passing: real money at **quarter size for about 20 trades**, then normal size. Caps never change.
- **Paper CLI (built):** `npm run paper -- open --proposal p.json --thesis … --invalidation … --stop … --motive thesis [--time-stop D] [--ack]`.
  - Refuses without the four fields. Refuses on any preTradeChecks BLOCK/NO_TRADE, on the position cap (counted from open paper trades), and when the proposal price is >3% off live Yahoo.
  - Runs the 唱反调 critique first. A BLOCK refuses. WARNs need `--ack`. The critique is saved in the entry.
  - `mark` uses the Robinhood chain JSON in `data/in/*chain*.json` when the contract is there; otherwise Black-Scholes on the Yahoo spot with the entry-implied IV. Each leg's source is printed.
  - `close --exit-kind … [--pnl] [--error-class judgment|execution --error-tags …]`: a loss cannot close without the review fields.
  - `list` shows positions plus readiness stats.
- **唱反调 objections:** scenario/brief contradiction, vague invalidation/stop, stop at an obvious level (round number, 20-day or prior-day high/low), same-underlying or correlated stacking, FOMO (futures gap ≥1.5%, low-volume 20-day breakout), 48h event, EV or R:R, weak motive or thesis, horizon vs DTE.
  - BLOCK only for existing hard rules: 48h event, non-thesis motive, 3% per underlying.
  - Readiness criterion 5 reports losses that followed `--ack`'ed warnings.
- **Gaps still open:**
  - Violations other than motive, cap and critique are self-reported.
  - Paper daily loss uses realized P&L on the close day plus the last marks (no intraday path).
  - Single stocks map to SPX for the scenario check; the correlation groups are coarse.
  - `strategyStats` / `journalHealth` do not yet separate paper from live.

## Routine (alpha-2) output paths

The premarket and scenarios reports no longer exist. Regenerable output lives in `data/reports/` (`ALPHA_OUT_DIR`, default; reset-safe — it used to be `data/out/`, which every box reset wiped). Read:
- `data/reports/brief-latest.md`: the Chinese daily brief (send this). `data/reports/brief-latest.json` has `{generatedAt, verdict, reasons, leader, previousLeader, scenarioChanged, alarms, failed}`.
- `data/reports/scenarios-latest.json`: `{generatedAt, leader, previousLeader, changed}`. **Scenario-changed flag = `changed`** (also `scenarioChanged` in brief-latest.json). It is true only on the run where the leader flipped; the alert itself is also inserted into the store, so it arrives through alerts.
- `data/reports/volume-latest.md`: volume anomalies (written 07:00–09:29 and 16:15–16:59 ET only).
- `data/reports/alerts-latest.md` (latest, regenerable) + `data/journal/alerts.jsonl` (append-only history; `ALPHA_JOURNAL_DIR`): new alerts (also printed on stdout by run.sh).
- `data/reports/digest-latest.md`: digest. `data/reports/macro-latest.json` is internal (digest input).

## Trump posts (2026-10-15)

- Truth Social through the public mirror `https://www.trumpstruth.org/feed`: full text, 100 latest posts. The bare host only serves an HTML redirect.
- X @realDonaldTrump (id 25073877) through the routine: the `x` MCP response is saved to `data/in/x-trump.json` and read with zod. If the file is more than 90 minutes old, poll flags it as stale.
- Scoring (`src/trump.ts`):
  - No multi-outlet confirmation.
  - ≥70 for a direct market topic: tariffs/trade, China/Taiwan, Fed/rates, oil/Iran/Hormuz, sanctions, crypto, companies/tickers, markets.
  - ≥85 for a tariff, Fed or war action.
  - Ignored: rallies, media attacks, endorsements, media-only posts, and war words without a market link.
- Alert: Chinese headline, the post quoted verbatim (links and whitespace stripped), links, likely assets, and 「宣布≠执行，等市场确认」. The same post on both platforms produces one alert.
- Gaps:
  - Most X posts are bare t.co links (media or crossposts), so X rarely adds text. Truth Social is the primary source.
  - The mirror is third-party. If it breaks, poll shows the error, but there is no second mirror yet.

## Scope check against the core goal

- (1) Alerts: recall fixed, delivery via alpha-2, and Trump posts added as a direct market-event source (on goal: it shortens time-to-alert for policy shocks). Core is covered. Next work there is tuning from real alpha-2 output, not new features.
- (2) Brief: one report, timing fixed. Done.
- (3) Gates: paper CLI + critique + readiness exist so the user practices rule-keeping before real money. This directly serves the goal (discipline gates). It is the last build in (3) for now.
- Not added: no real order path, no new options features (layer stays frozen), no LLM in the critique.
- Watch: the options layer + paper + critique is now the largest code area. Freeze further (3) work until the paper journal has real entries.

## Mentor win-rate review (2026-10-14)

Saved verbatim: `knowledge/mentor/reviews/winrate-drop-review.md` and `defensive-portfolio-2026-10.md` (+ png). Source id `mentor-winrate-review`.
- Already covered, citation added: thesis-stop, time-stop, psych-entry-comfort (premature exits), psych-responsibility (ownership), psych-loss-attribution.
- New items: max-concurrent-positions, psych-no-performance-trades, psych-winrate-not-failure.
- BAC "add to all positions" is NOT encoded. Adds stay at most one, only after the thesis is reconfirmed (ADD_RULE); never adding to a loser because it is cheaper.

## Next 3 priorities

1. Start logging real paper trades (`npm run paper`), with critiques, daily marks, and a review on every close.
2. Watch alpha-2's first week: alert noise and timing, and whether brief-latest.md is the right message. Tune only with fixtures.
3. Separate paper from live in journal stats, and add `paper mark` to the routine once trades exist (cheap, read-only).

## 2026-10-15
- The mentor's 市场情景对照 matrix is saved verbatim (knowledge/mentor/macro/market-scenario-matrix.md, source mentor-scenario-matrix). It is deduped; the original image is in the user's chat.
- New classifier src/macro/matrix.ts covers four dimensions: 10Y, WTI, SMH/QQQ (a proxy for tech earnings), and jobs (ICSA/PAYEMS, otherwise unknown). Its output is in brief §1 as 【大佬情景对照】 and flags disagreement with the leading scenario.
- Journal: new field `source: real_practice`. The NVDA 202.5/200P (exp 10/16) trade is logged as kind=practice; fixture at examples/journal/. It is excluded from readiness. Lesson: for short-window continuation trades, keep the long strike near ATM.
- Mentor daily note (gold + OpEx tech rebound) saved verbatim to knowledge/mentor/daily/. Calendar now has monthly OpEx (3rd Friday; DK addition, src/macro/opex.ts).
- Simulation capital defaults to **$5,000** (src/config.ts; ALPHA_CAPITAL overrides). That gives 1%/trade = $50 (confidence 0.5–2%) and a daily cap of $100 (2%) through 2026-10-29, $500 (10%) from 2026-10-30 while equity ≤ $10k (src/options/riskCap.ts). Used by the brief plan, paper open and readiness; data/journal/paper.json capital = 5000. Live money later scales the same caps proportionally.
- Trump: the primary source is now `trump_truth_official`, the official Truth Social public API (no login). From the box, curl gets 200 but Node fetch gets a Cloudflare 403, so it is fetched with curl. The account RSS returns an HTML shell, so it is unusable. The trumpstruth.org mirror stays as the fallback, and the same text is deduped into one alert (trump.ts postKey).
- Journal `source: mentor_shadow` (practice, excluded from readiness). Three 10/15 10:35 ET shadows of mentor calls, thesis verbatim: NVDA 220/225C 10/23 ($1.60, spot 215.93), INTC 95/100C 10/23 ($1.40, spot 91.97), GDX 90C 11/20 ($2.60, spot 85.17). Each max loss ($160/$140/$260) exceeds the $50 1% cap at $5k and is tagged exceeds_1pct_cap_at_5000.
- `paper open` now requires `--tp short_dated|narrative|windfall` (src/options/tpplan.ts, citing take-profit.md):
  - short_dated: +30% sell ≥50%, +50% sell the rest, close by the day before expiry.
  - narrative: +100% sell 50%, +200% sell 25%, 25% runner.
  - windfall: +80% take ≥90% off.
  - ≤14 DTE forces short_dated. `paper mark` prints 「止盈触发：按计划执行」 once per target hit and on the close-by date.
- Real-account practice records (source real_practice, P&L from the 11:40 ET 10/15 Robinhood screenshot; entry costs unknown, kept null with costUnknown):
  - CRWV 55/50P 10/16 −$4 (was ~+$20 earlier).
  - VIX 20/25C 10/21 AM −$6.
  - AAPL 335/325P 10/30 −$44, invalidation: close above 335. DK: AAPL counts as tech, so the rotation thesis is questionable.
  - NVDA updated to −$1, so the $2 debit is uncertain.
  - CRWV, NVDA and VIX are execution errors tagged no_pre_set_take_profit. Lesson: 止盈必须开仓时写死。
  - real_practice records are never marked by `paper mark` and don't count toward the position cap.

## 2026-10-15 evening — paper ledger P0
- Marks: Robinhood read-only option quotes (data/in/rh-option-quotes.json, gitignored) are used first.
  - Black-Scholes fallback uses a sane per-leg IV: quote → leg → entry-implied (only from a real premium ≥$0.05) → 30% default, clamped 10–200%.
  - BS marks are flagged `estimated` (估算). This fixes the 3–7% IV bug on mentor short legs.
- Entry prices backfilled from Robinhood option orders (read-only, `entryPriceSource: robinhood_orders`):
  - NVDA 202.5/200P: debit 0.04, closed 0.01 → −$3.
  - AAPL 335/325P: debit 2.25, closed 1.94 → −$31.
  - CRWV 55/50P: debit 0.12.
  - VIX 20/25C: debit 0.21.
- `paper expire`:
  - Equity/ETF PM-settles at the expiry-day close (Yahoo) from 16:00 ET.
  - VIX AM-settles and requires `--settle VIX=<VRO>`; it is never the close.
  - Mentor weekend rule: a losing mentor_shadow trade at Fri ≥15:45 ET is closed at that day's mark.
- P1:
  - Formal paper trades require `--plan-id` from today's brief §2.1 (`YYYY-MM-DD-TICKER-side`, in brief JSON + §2.1). Ticker, side and entry zone must match, otherwise use `--kind practice`.
  - `paper mark` prints 🚨 超限 for an open loss over $50 or a day (realized + unrealized, simulated only) over $100. Mentor/any entries with max loss over $50 are flagged `exceeds_1pct_cap`.
  - `paper review` writes a post-mortem for every closed trade, wins included (judgment / execution / luck / good; a loss can't be luck).
  - `paper mentor` records the mentor's actual result and prints ours vs the mentor's.
  - Repeated tags and same-symbol lessons → critique WARN past_mistakes / past_lessons.
- P2:
  - Readiness: max drawdown ≤6% ($300 at $5k), top-2 winners ≤50% of net P&L, 90-day rolling window, practice breakdown (simulated / real account / mentor shadow).
  - `npm run review [-- --week]` → data/out/review-<date>.md (summary + per-trade cards).
- GEX in brief §5.1 (src/options/gex.ts, config/gex.json; CBOE delayed; naive; timing only).
- Paper close step in scripts/run.sh (weekdays 15:45–16:59 ET): mark → expire (+ VIX settle.json, weekend rule) → review. Marks are one per trade per ET day. The routine refreshes quotes per docs/ROUTINE_PAPER.md (`paper legs`).

## 2026-10-15 — 入场前计划卡 (pre-trade plan card)
- `npm run card -- --sym NVDA --dir bear [--structure put_spread --legs "+210P,-200P"] --exp 2026-10-23 [--thesis ...] [--save]`
- 8 sections (plan match, macro, hedge, two stops, staged TP, max loss vs $50/$100, GEX/levels/events, devil's advocate + past mistakes) → ✅ 可做(正式) / 🟡 仅练习 / 🛑 不做.
- `--save` → data/journal/pending-cards.json; `paper open --card <id>` links. Tests: test/card.test.ts.

## 2026-10-15 — earnings coverage + Fed speakers
- `src/options/earningsStore.ts`: merges earnings.json + earnings-by-symbol.json (Robinhood get_earnings_results, read-only), confirmed vs estimated. `npm run earnings [-- --need]`. Routine text: docs/ROUTINE_EARNINGS.md.
- `src/ingest/fedSpeakers.ts`: Fed Board official calendar JSON → speaker, role, voter, time ET, topic; FOMC blackout (2nd Saturday before → day after). Regional presidents not on that calendar → marked unavailable. `npm run fedspeak`; brief §今日经济日历 + card §7/§8.
- Card: earnings inside expiry → risk item (§7 warn + §8); voter speech before expiry → warn.

## 2026-10-15 — regional Fed presidents in fedspeak
- `src/ingest/fedRegional.ts`: 12 banks (official speeches/events page scan, nearest-date pairing) + labeled secondary metalsmine weekly calendar (exact UTC→ET time, topic from history page). curl→fetch fallback; JS-only/failed pages = unavailable.
- 2026 voters verified (fomc.htm + Jan 2026 minutes): NY, Cleveland, Philadelphia, Dallas, Minneapolis. Atlanta = interim Venable.
- Merge Board + official + secondary, dedupe (same speaker/date, ≤2h), anything listed inside a blackout flagged suspicious. Per-bank coverage in `npm run fedspeak`, brief and card.

## 2026-10-15 — mentor reading (Milgram) + weekly review
- knowledge/mentor/reading/milgram-experiment.md: mentor assignment verbatim + separate "DK 整理" summary/trading takeaway; catalog source `mentor-reading-milgram`, item `authority-bias`.
- `npm run review -- --week [--print]` → data/out/review-week-<date>.md: 4 categories, readiness progress, tags week-over-week, lessons, mentor vs actual, 3 data-derived focus items (src/options/weekly.ts). Shock dates shared via src/options/shockdates.ts. Routine: docs/ROUTINE_WEEKLY.md.

## 2026-10-15 — practice = learn from mistakes (docs/DECISIONS.md)
- paper open --kind practice: hard = saved plan card (direction, thesis, stop, TP) + defined risk; all other refusals → `warnTags` (+ `violations` for cap breaches). Formal unchanged.
- Card: new verdict 🟢 可练习（有提示） with warn tags; 🛑 for practice only when plan fields are missing.
- Weekly review: 门槛校准 (14-day window, per warn tag: n, win rate, avg P&L, avg loss vs no-warning trades; promote/keep/drop, min 10 closed).

## 2026-10-15 — external: 做交易的正确思路 7 步
- knowledge/external/trading-correct-approach-7-steps.md (+ screenshot): user-collected, verbatim, layer 1 of 3; DK 整理 three-layer foundation mapped to Alpha modules; catalog item `single-trade-flow`.

## 2026-10-15 — knowledge/framework/toolbox-layers.md (DK 整理), catalog `toolbox-layers`

## 2026-10-17 — mentor: 股市七宗罪 → per-trade behaviour tags (warn-only)
- knowledge/mentor/discipline/seven-sins.md: mentor article (Discord 夜雨 [RNMK]) verbatim + DK checklist; catalog source `mentor-seven-sins`, item `behavior-seven-sins`.
- src/options/sins.ts: 7 sins (sloth/wrath/greed/envy/gluttony/pride/lust); auto candidates only from ledger data, manual tags in `JournalEntry.behaviorSins`; mentor-shadow trades excluded.
- `npm run paper -- sin --id … --sin … [--remove …]` (manual) and `paper sins [--backfill]` (list / store auto candidates).
- Weekly review §八之三 七宗罪: per-sin counts (week auto/manual, 30 days), most frequent = next month's focus; daily review cards show sins. Practice opens add warn_sin_wrath/gluttony/greed (warn only, no new block).
- Backfill on data/journal/paper.json (backup /tmp/paper.json.bak-20261017-112238): sloth 12, greed 7, wrath 5, gluttony 2, lust 2, envy 0, pride 0. 10/16: no trade opened after the −$147 sim day (BAC −49.5 + two mentor shadows, realized 16:00–16:05 ET) → no wrath from that breach.
- Tests: test/sins.test.ts.

## 2026-10-17 — mentor: 进阶长期仓位管理策略 → phase-2 reference playbook (not active)
- knowledge/mentor/phase2/long-term-position-management.md: mentor article verbatim + DK phase-2 table (cash-secured put entry, covered OTM calls on ~half, protective puts, ITM covered calls in narrative headwinds, collars) and the phase-2 review check "thesis holds, or won't admit wrong?".
- Catalog: source `mentor-long-term-position-management`, items `phase2-long-term-position-management` (PHASE 2 ONLY), `phase2-thesis-or-ego`.
- DECISIONS 2026-10-17: naked short calls stay blocked; CSP / covered calls are phase 2 only with shares or full cash collateral; not enabled now; no execution logic built. Open item noted: rules.ts already exempts strategy `cash_secured_put` from the uncovered-short check without a cash check (unchanged, needs user confirmation).

## 2026-10-17 — mentor: 做空学 → short-side checklist (warn-only) + machine-readable spec
- knowledge/mentor/discipline/short-selling.md: both mentor texts verbatim (byte-identical to the inbox file, cmp + sha256 verified; no author names/timestamps in the source) + DK 整理. The DK section has a reuse map to 纪律 #05/#07/#08/#18/#19, stop-loss time stop, take-profit, seven-sins and phase2, the checklist table, and an honest covered-put note. README row added.
- src/options/shortside.ts `shortEntryChecks` (pure, daily OHLC + SPY + sector ETF). Tags: short_vs_strength, short_no_relative_weakness, short_chasing, short_squeeze_prone, short_squeeze_risk_unchecked, short_expiry_too_short, short_invalidation_not_above_spot, short_data_insufficient. It also reports a "failed rebound" ✅ and a 6-item manual checklist.
- Wired into: plan card §9 for `--dir bear` (new flags `--sector`, `--squeeze-check`, `--horizon`; card.shortTags; verdict unchanged), `paper open` side=short (`--sector`, `--squeeze-check`; JournalEntry.shortChecklist; practice → warnTags → weekly 门槛校准), and the review trade card (tags + manual questions).
- knowledge/mentor/discipline/short-selling.rules.json: 13 items with thresholds, formulas and `autoFromDailyOHLC` / `liveImplemented` flags. The divergence exit and panic take-profit items are spec-only backtest candidates. test/shortside.test.ts keeps the spec in sync with the code.
- Practice gap closed: short stock / covered put / naked short options are now refused even as practice (`paper.ts nakedShortLegs`). DECISIONS 2026-10-17. Catalog: source `mentor-short-selling`, items `short-side-checklist`, `phase2-short-stock-covered-put`. Cross-links were added to psych-short-weakness, psych-extreme-point-precision, size, psych-thesis-position-separation, phase2-thesis-or-ego, behavior-seven-sins and time-stop.
- Tests: test/shortside.test.ts (12).

## Trump on both platforms (2026-10-19)
- Trigger: the 2026-10-18 16:36 ET Truth Social post on Russia (diesel sanctions; scored 76) produced no Trump alert. It came through only via news.
- Root cause: this was not "X only". The mirror had ingested the post (`trump_truth`), but it was first fetched 15h later (no runs overnight). `trumpAlerts` only took posts *published* in the last 12h, so it was dropped.
- Fixes:
  - `src/cli/trump.ts` (`npm run trump`) runs first in every `scripts/run.sh` pass. It tries the official API (now Cloudflare 403 from the box), then falls back to the trumpstruth.org mirror, and writes `data/in/truth-trump.json` (same core shape as x-trump.json plus `source:"truth"`, `repost`, `postType`, and the original truthsocial.com URL). It merges with x-trump.json into `data/in/trump-posts.json`. If the fetch fails it prints one warning line, keeps the old file, and the run goes on with X only.
  - `trump_truth` is now kind `truthfile`; `trump_truth_official` is disabled.
  - Cross-post dedupe (`src/trumpPosts.ts`): normalized text that is equal, contained, or has token Jaccard ≥ 0.8, within 6h. Mirror placeholders like "Video post from…" never merge.
  - Alerts: one alert per post across platforms, with the platform and both links. A post first *fetched* in the window also alerts if it was published ≤ 36h before, with a 晚到 N 小时 note.
  - 能不能睡 / brief: `trumpSignal` merges both platforms and reports per-platform counts and freshness (a platform with no post in 24h gets a warning). Each post line shows the platform, ET time and link.
- Live 10/19 10:35 ET: official API 403; mirror 99 posts; X 20 posts; 113 merged (5 cross-posts).

## 大佬 死猫反弹 vs 见底 (2026-10-19)
- **Archive:** knowledge/mentor/market-calls/dead-cat-2026-10-19/ (article plus 10 figures, sha256 manifest).
- **Brief §1.3** (`src/macro/deadcat.ts`), shown on every brief, display only:
  - 【大佬经济情景表】 (fig8), compared against the older 【大佬情景对照】;
  - 死猫 vs 见底 checklist with DK's 3-of-4 bottom flag.
- **Plan card / losing close:** reminders `dead_cat_rebound` and `oil_hurts_defensives`.
- **New series** (brief only, kept separate from the premarket data): SPY, QQQ, XLP, XLV, XLU, RSP, EWF=F.
- **Live 10/19 10:47 ET:**
  - Economic table: 滞胀 4/4 (WTI +4.4% 5d, DXY −0.61%, 30Y −14bp, defensives +1.7% vs QQQ/SMH −4.8%). It disagrees with 【大佬情景对照】 (轮动 2/4).
  - Checklist: WTI 🟢 97.88 falling; KOSPI 🟢 5768 (+1.76%); RSP 🔴 −0.32% (rotation reversing); VIX 🟡 17.81, cooling on day 1 after the 19.99 spike; NQ 🟡 29792.
  - Bottom conditions: 1/4 met → the dead-cat call is not overturned.
- Rules: docs/MENTOR_DEADCAT.md.

## 大佬市场日报 key levels (2026-10-19)
- **Archive:** knowledge/mentor/market-calls/daily-2026-10-19/. Levels are data in knowledge/mentor/market-calls/levels.json.
- **Code:** `src/macro/mentorLevels.ts` drives brief §1.3 「大佬今日价位」 (morning, intraday, afternoon close result, next-day recap), the dead-cat checklist row and the tech-long card quote. `src/macro/wtiFront.ts` picks the front-month WTI contract (CLX26 until 10/20, then CLZ26).
- **Live 10/19 11:07 ET:**
  - CRWV 63.22 (below 65 by 1.78, −2.7%)
  - Nov WTI 100.71 (above 100 by 0.71, +0.7%)
  - NQ 29,848 (below 30,000 by 152, −0.5%)
  - DXY +0.08%, oil −0.69%, 30Y +2.8bp
- **Fixed (user-approved 10/19 11:10 ET):** the 【用户要求】原油 block, the oil alarms (OIL_SPIKE/OIL_CRASH, same thresholds), the oilvix 快速变动 flag and the USDCAD line now use the front-month series (`frontContinuous` in src/macro/wtiFront.ts: last 10 trading days = the front contract itself, older history = CL=F ratio-adjusted at the junction). Live 10/19 ~11:13 ET: CLX26 100.61, 1d −0.79% (CL=F showed a fake −3.80%), 5d +7.33%, no ⚡, no oil alarm, Brent–WTI $7.56. Brent BZ=F, scenarios, matrix and trade plan still use the Yahoo series; NO_TRADE, sizing and 能不能睡 code unchanged. Tests: test/oilroll.test.ts.


## 2026-10-19 11:20 ET — mentor note: sideways / junk phase → protect stock longs (display only)
- **Archive:** knowledge/mentor/market-calls/note-2026-10-19-sideways-options/ (article.md byte-for-byte from mentor-inbox, 493 bytes, sha256 in manifest; README). Mentor-declared phase is data in knowledge/mentor/market-calls/phases.json (latest entry dated ≤ today; add a `normal` entry when the call changes).
- **Code:** `src/macro/marketPhase.ts` (declared phase + ^NDX 105-trading-day change within ±5% = 横盘; 10/19 live +3.05% → sideways). `stockProtectionLines` in src/review/mentor.ts → plan card 「导师怎么说」: `npm run card -- --dir bull --structure long_stock --shares N` shows protective put / collar, covered call only with ≥ 100 shares (N/100 contracts), never naked options, plus the verbatim quotes.
- Verdict, failing, tags, trade, sizing, NO_TRADE, 48h/72h and 能不能睡 unchanged. Tests: test/stockprotect.test.ts (4).

## 2026-10-19 13:10 ET — Brazil presidential runoff (2º turno) in the event calendar (display + 72h reminder)
- **Date verified:** Sun 2026-10-25, polls 08:00–17:00 Brasília (07:00–16:00 ET), results from 16:00 ET. Source: TSE Resolução nº 23.751/2026 art. 2 and the TSE "principais datas" calendar (tse.jus.br).
- **Data:** knowledge/calendar/geo-events-2026.json (category geopolitical / subtype election / sector LatAm; EWZ PBR VALE ITUB NU BBD BRL ILF EWW ECH ARGT; mentor context: Lula vs Flávio Bolsonaro debate).
- **Code:** src/macro/geoEvents.ts → brief §1.1 「🌎 地缘/选举事件 72 小时提醒」 from Thu 10/22 07:00 ET (72h before polls open) until 24h after results (covers Mon 10/26's US session), and §6 日历 rows (14-day window).
- **Display only (why):** it is a Sunday foreign election. US-trade gates stay as they were: it is kept out of calendar/releases-2026.json (48h event window → NO_TRADE in risk.ts / scenarios.ts) and out of the major-events files (72h post-event psych tag, 能不能睡). Gap risk is specific to Brazil/LatAm names, so it's a reminder for those, not a market-wide stop. Tests: test/geoevents.test.ts (3).

## 2026-10-19 19:30 ET — 危机路径追踪 (crisis path tracker), semi-monthly standalone report
- **Archive:** knowledge/macro/crisis-compare-2026-10-19/ (report .md + .pdf byte-for-byte, sha256 in manifest).
- **Signals:** knowledge/macro/crisis-signals.json (12 signals, thresholds from report §8 + user spec): 2007 HY OAS / claims 4wk / Sahm / XLF·KRE break / CMBS (manual Trepp readings); 1973 WTI front-month sustained > 110 / core CPI 3m ann. / T5YIE / T10Y3M / SPY & TLT 20d both down; 1929 QQQ·NVDA·CRWV −20% from high **and** HY OAS triggered (theme break alone = 接近); 2020 VIX < 20 → > 40 within 10 days.
- **Run:** `npm run crisis-path` (manual) or `npm run crisis-path -- --if-due` for the routine (1st / 15th, or next NYSE trading day; missed slot catches up); `--dry` = don't write state. Output data/out/crisis-path-latest.md/.json + dated copy; state data/crisis-path-state.json (first-trigger dates, cleared dates).
- **Not** in the daily brief, no alerts, no trades; fetch failure / stale data = 无数据 and never changes state (no fake switches). Baseline run 2026-10-19: 触发 XLF/KRE break (KRE −2.1% below 200DMA), SPY & TLT both down 20d; 接近 CMBS 8.02% rising, AI theme break (CRWV −56%) without credit stress → leading path 2007. Tests: test/crisispath.test.ts (6).

## 2026-10-20 08:40 ET — 事件跟进: META earnings (mentor note 10/19 15:39), display only
- **Archive:** knowledge/mentor/market-calls/note-2026-10-19-meta-cashflow/ (article.md byte-for-byte, 101 bytes; manifest sha256; README).
- **Data:** knowledge/events/event-followups.json (generic; one entry `meta-earnings-2026-10-21`: EPS est 5.89, cloud basket CRWV/NBIS/ORCL expected down, chip basket NVDA/AVGO expected up; expires 2026-10-22).
- **Code:** src/macro/eventFollowup.ts → brief §1 block (`followupLines`), appended to `npm run alerts` markdown output (not json, not recorded as an alert), and standalone `npm run event-followup [-- --at ISO]`.
  - pre (10/21 until 16:00 ET): thesis + quotes + EPS estimate.
  - after (10/21 16:00 → 10/22 04:00 ET; the 18/20/22 runs): actual EPS from data/in/earnings-by-symbol.json (Robinhood get_earnings_results), revenue/capex/FCF from optional data/in/event-results.json, after-hours moves (lastExt vs regular close) from data/in/quotes.json.
  - verdict (10/22 from 04:00 ET): premarket basket averages → 应验 (cloud < 0 and chips > 0) / 未应验 (opposite) / 混合 / 无法判断.
  - Quotes older than the phase start (event time, or 04:00 on the verdict day) or > 90 min old are not used.
- **Routine needs:** refresh data/in/earnings-by-symbol.json for META, and data/in/quotes.json for META,CRWV,NBIS,ORCL,NVDA,AVGO before the 18/20/22 runs and the 10/22 7:30 brief. Tests: test/eventfollowup.test.ts (5).

## 2026-10-20 — 情景推演 + confidence cap
- src/options/scenarioEngine.ts, scenarioCtx.ts, confidence.ts; wired into plan card (section 10 + cap label in section 6), pretrade (`scenario_plan`, `confidence_cap`), paper open (`--scenarios`, `--confidence`, `--macro-aligned`, `--tech-entry`), `paper scenarios` (open-position review), brief trade-idea section (online), breach/readiness per-entry caps. Tests: test/scenarioengine.test.ts.

## 2026-10-29 — daily new-risk cap 2%→10% (+ 0% rule) (PR #21)
- **Code:** `dailyRiskCapPct(date, equity)` centralized in src/options/riskCap.ts: 2% before 2026-10-30; from 2026-10-30, 10% while equity ≤ $10k (> $10k back to 2%). `DAILY_CAP_PCT` dropped. Commits ce7b310, f4d75e5, cf6b9a1.
- **Check = NEW risk opened per ET day** (ET date conversion, per-day equity): pretrade, paper open, readiness, readiness dashboard, breach, plan card, plus paperGate / sins / mentor / review report. A card override = min(dated cap, card cap).
- **0% rule card** = cap 0 → hard refusal in pretrade and paper open, practice included. readiness uses `equityAtStartOf`.
- Per-trade risk still 0.5–2% by confidence tier; hard stop / max loss required. Docs: docs/DECISIONS.md, README.
- Tests: test/riskcap.test.ts, test/riskcap-review.test.ts, test/paper.test.ts, test/papergate.test.ts (b172267 / PR #23 pins the trade date: 2% pre-10-30, 10% after).

## 2026-10-30 — ECI on calendar (tier 2) (PR #22)
- BLS Employment Cost Index, quarterly 08:30 ET, tier 2, in calendar/releases-2026.json + src/ingest/officialCalendar.ts: 2026-10-30 (missed), 2027-01-29 / 04-30 / 07-30 / 10-29 from the bls.gov schedule. Commit 9bfe2d7. Tests: test/releases.test.ts.

## 2026-10-30 — quick fixes: BRK-B, flash JSON (QA C5 / C2) (PR #24)
- Yahoo share-class symbols mapped BRK.B → BRK-B (src/adapters/yahoo.ts; QA C5).
- `npm run flash` (src/cli/flash.ts, src/flash/flash.ts) writes data/out/flash-<0830|0900>-YYYY-MM-DD.json (QA C2). Commit 9f34594. Tests: test/flash.test.ts.

## 2026-10-30 — option chain refresh / stale marking (QA C7) (PR #26)
- `npm run chains` (src/cli/chains.ts): `--need` = refresh list SPY/QQQ/IWM + optionable symbols in data/in/watchlist.json; `--build` normalises data/in/rh-chain/<SYM>.json (scripts/run.sh builds when data/in/rh-chain exists); prints ✅ / ⚠️ 过时 / ❔ 缺失 per symbol.
- src/options/freshness.ts: chain > 1 NYSE trading day old → labelled 过时 in volume / brief / options dashboard (`freshness.stale`), no volume alarms; expired contracts always dropped. Routine prompt: docs/ROUTINE_CHAINS.md. Commit 9d005eb. Tests: test/chainfresh.test.ts.

## 2026-10-30 — plan card Alpaca order block + card risk reservation (PR #27)
- src/review/orderBlock.ts: plan card prints a ready-to-submit Alpaca paper order block (OCC legs, mleg net-mid limit, `client_order_id` = card id).
- Saved cards reserve their max loss against today's new-risk cap (pretrade `daily_new_risk`, paper open count other saved cards); re-saving a card excludes its own superseded copy. Commits 53f44e8, 0449906. Tests: test/orderblock.test.ts, test/paper.test.ts, test/riskcap-review.test.ts.

## 2026-10-30 — timed flatten CLI (PR #25)
- `npm run flatten` (src/cli/flatten.ts, src/paper/flatten.ts, src/adapters/alpacaPaper.ts): dry-run by default, `--confirm` to send; `--symbols` or `--all` required; `--force` needs `--confirm`; `--before HH:MM` for an external scheduler. Idempotent: cancels bracket parents/legs, then closes positions. Alpaca paper only. Commits ea90135, 28efc68. Tests: test/flatten.test.ts.

## 2026-10-30 — pre-market plan executor (PR #29)
- `npm run execute` (src/cli/execute.ts, src/paper/executor.ts): parses the 盘前计划书, confirms the 5m trigger after the 09:45 opening range, sends a bracket order risking $25–100 within the dated daily cap, `client_order_id` idempotency, no new entries after 15:20, flatten 15:45 (reuses flatten.ts), fills → formal ledger. Alpaca paper only; dry-run by default, `--confirm` to send. Commits c3f48f1, 80fe2a1. Tests: test/executor.test.ts (fixture test/fixtures/plan-premarket-2026-10-30.md).

## 2026-10-30 — journal persistence to data/journal (PR #28)
- src/storage/paths.ts, plans.ts, migrate.ts: plan cards, daily plan, alerts history (append-only `alerts.jsonl`) and flash snapshots live in data/journal (`ALPHA_JOURNAL_DIR`); data/out is regenerable output only. Reads are journal-first with back-compat fallback to the old data/out paths.
- `npm run migrate:journal` (src/cli/migrateJournal.ts) takes a timestamped, never-overwritten journal snapshot before migrating. Flash JSON kept in <journal>/flash/ with a data/out copy. Commits 23f04f0, 28ce069. Tests: test/journal.test.ts.

## 2026-11-04 — bars routine (QA C4/C7)
- Routine fetches daily bars for ALL symbols from `npm run -s chains -- --need` (not just SPY/QQQ/IWM) → data/in/<SYM>-bars.json; refetch anything not ✅ after `--build`.
- `chains --build` prints summarized build errors + raw stale; GLDM excluded; Yahoo bars fallback warns (src/adapters/bars.ts, src/options/freshness.ts). docs/ROUTINE_CHAINS.md updated. Commit d37cca4. Tests: test/bars.test.ts, test/chainfresh.test.ts.

## 2026-11-09 — 资金流信用/波动率降级（用户 2026-11-08 拍板）
- 【资金流】relative-strength 偏进攻 becomes 混乱并列 when HY OAS is 利差走阔 (`oasWidened`: chg20 > `T.hy20Widening` 30bp and not stale) or VIX/VIX3M is the existing `VIX_BACKWARDATION` (`vixBackwardationAlarm`: ratio >= 1 and same asOf). The line names OAS, VIX, or both.
- Missing, stale, or mis-dated OAS / VIX / VIX3M does not fire that leg and the copy says 数据不足. 偏防守 and an existing 混乱并列 are unchanged. Verdict / NO_TRADE / risk caps unchanged.

## 2026-11-09 — brief data semantics (display only)
- `src/macro/quoteMeta.ts` stamps source/asOf/session/stale. 【宏观盯盘】no longer uses one max date for every symbol. KOSPI (韩国现金) is not averaged with EWY and is not treated as the same instant as SMH/SOX.
- Weekend/holiday rerun: Friday VIX/VIX3M backwardation still raises the existing alarm (NO_TRADE rules unchanged) but `alarmItems` keys url/guid to the bar date and the line says it is not a new realtime event. Misaligned VIX vs VIX3M dates do not fire the alarm.
- 【资金流】via `assembleBriefWatch` (the CLI seam): SMH/XLE/XLF/XLU stay a relative-price ranking; HYG vs TLT/GLD is not scored when duration (SHY or 10Y) explains TLT, or when that proxy is missing. Missing OAS does not say spreads widened. Missing volume does not say 放量.
- Oil down alone is not a demand-recession call (`oilvix.ts` / `oil.ts` wording). Risk caps, readiness thresholds and `briefVerdict` are unchanged.
- `readUniverse`: drifted `data/in/watchlist.json` warns and does not replace `FIXED_UNIVERSE`.
- Follow-up, not changed: weekly review vs readiness dashboard counts, and unrealized P&L. `renderReview` 「正式 n/30」counts all-time closed formal trades (`kind !== practice` and `closedAt`). The readiness dashboard 「正式单」also includes open formal trades, and neither number is "how many rows I counted in this week's 逐笔". Unrealized in the weekly review is the last mark's pnl, and a missing mark adds 0 — that is not a broker mark (a hand total such as +1.7 can differ). Do not change readiness / review / journal rules to reconcile 7 vs 11 or 0 vs +1.7 until the journal rows are compared on purpose.

## 2026-11-10 — option chains: all 34 names
- QA: `npm run -s chains` had 6/34 fresh (SPY QQQ IWM TLT GLD USO); IEF UUP HYG SMH XLP XLV stale since 11-06; 22 missing. `--need` already listed all 34; the routine fetched a subset.
- `src/options/chainWindow.ts`: nearest 3 expirations >= today ET (soft 60-day cap), 6 strikes per expiry (3 below + 3 at/above, fill from the other side), calls+puts, quote batches <= 20. Reproduces the 11-10 SPY/QQQ/IWM/TLT/GLD files id-for-id.
- `src/options/chainRefresh.ts`: `refreshOptionChains` over an injected read-only `ChainSource` (equity quotes / chain / instruments / option quotes). Concurrency 1 by default, shared 200ms spacing, 3 attempts with exponential backoff, per-symbol isolation, atomic raw + built chain, report with wall time and call counts. `npm run chains -- --refresh --source <module>`; with no source it exits 2 and prints need + policy.
- docs/ROUTINE_CHAINS.md: the routine fetches every `--need` symbol (34) with that window and throttle. Tests: test/chainRefresh.test.ts.

## 2026-11-09 — drop unfinished Robinhood daily bars
- `get_equity_historicals` can append a bar for a session that has not closed (`interpolated: true`, or volume 0 with open=high=low=close). On 2026-11-06 13:35 ET that bar was written into `data/in/<SYM>-bars.json`. Monday's refresh treated the date as already present and skipped the symbol; `loadDailyBars` (30h + 72h weekend grace) treated the placeholder as fresh. The brief used those prints (SPY 733 vs the real close 735.29; QQQ 647.05 vs 656.10).
- `parseBars` / `loadDailyBars` and `writeBarsFile` (`npm run bars -- --write`) drop those bars. `barsNeedRefresh` (`npm run bars -- --need --through <session>`) re-fetches a symbol whose file is missing, whose last bar is before that session, or whose last bar is a placeholder or has no volume. Risk caps and readiness are unchanged.
- Tests: test/bars.test.ts.

## 2026-11-06 — 宏观钉死: fixed 35-name universe
- src/macro/universe.ts: `FIXED_UNIVERSE` (35 names, LEN the only stock). `loadUniverse(dir)` uses watchlist.json only on an exact match; otherwise FIXED_UNIVERSE. Read-only; no Robinhood 自选 sync. (2026-11-09: drift warns and does not override.)
- volume / earnings / chains `--need` (→ bars routine) all read the universe; mega-cap `DEFAULT_WATCHLIST` removed (now = FIXED_UNIVERSE). Earnings ETF exclusion covers every universe ETF → `--need` = LEN + journal + pending-card names.
- Trade plan stays ETF-default (SPY/QQQ/IWM/TLT) with a visible policy line (个股只在导师/事件跟踪/明确论点时单独开卡); NO_TRADE and qualification unchanged. card.ts example `--sym SPY`; brief GEX fallback SPY/QQQ/IWM/SMH (config/gex.json untouched).
- Tests: test/universe.test.ts.
- Next: if the 35 names change, update the knowledge list, `FIXED_UNIVERSE` and local data/in/watchlist.json together; do not restore RH 自选 sync.

## 2026-12-04 — option UA alerts (volume)
- `npm run volume`: the per-contract "volume > OI ≥ 5x" alarms are replaced by unusual-activity alerts, one per underlying: size floors, OI floor for the ratio, 0DTE gate, strike-window + same-expiry call/put one-sidedness, churn-pair drop. No trade-side/sweep data exists in the Robinhood quotes (数据缺失, stated in every alert). Thresholds `config/unusual-activity.json`; docs/UNUSUAL_ACTIVITY.md; backtest `node scripts/uaBacktest.ts`; tests test/unusual.test.ts.
