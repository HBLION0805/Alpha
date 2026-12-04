# Option unusual-activity (UA) alerts

`npm run volume` (07:00–09:29 prior session, 16:15–16:59 ET) used to alarm on every contract with volume > OI, volume ≥ 500 and volume/OI ≥ 5, capped at the 12 largest per chain. On 2026-12-04 that was 63 alarms, mostly Friday 0DTE near-ATM SPY/QQQ/IWM calls and puts spiking together (expiry churn), plus tiny-OI blow-ups (XLP 0DTE 93P: 3,838 contracts on OI 3 = 1279x).

The UA rules (`src/options/unusual.ts`, thresholds in `config/unusual-activity.json`, defaults in code; a missing or invalid field falls back to the default and prints a warning) replace it. One alert per underlying (`<SYM> 异常期权活动 UA（认购主导|认沽主导|认购/认沽混合）`, source `volume-alarm`, score 60 as before) with its top strikes.

## What the data can and cannot say

Robinhood option quotes saved in `data/in/rh-chain/*.json` carry, per contract: bid/ask/mark, bid/ask size, previous close, IV/greeks, **volume, open interest**. A census of all 1,584 saved quotes (2026-12-04) found **no last-trade price/size, no trade-at-ask/bid flag, no sweep or exchange flag** (`test/fixtures/ua-2026-12-04/raw-quote-keys.json`). So buyer vs seller and sweeps are 数据缺失: every UA alert and report line says so. "Direction" is only which of calls/puts carries the premium (推断), not who bought. If a later data source adds side or sweep fields, they belong in `scanUnusual` as one more gate; nothing is guessed in the meantime.

Premium = volume × mark × 100 at the snapshot (not fills). The chain is a 36-contract window around the money, three expiries; "same-expiry" totals cover that window only.

## Gates (a row must pass all; first failing gate is its "primary" drop reason)

| Gate | Default | Why |
|---|---|---|
| same-day expiry (`sameDay`) | exclude, unless volume ≥ 20,000 **and** premium ≥ $5M, and then needs ≥ 0.85 one-sidedness | 0DTE volume on expiry day is dominated by hedging/rolling; vol/OI is meaningless when OI is yesterday's. `include` turns the gate off |
| `minVolume` | 1,000 contracts | Old floor was 500; ETF options here are thin, 1,000 removes the noise tail without hiding USO/XLF-size prints |
| `minPremium` | $100,000 (HBL, 2026-12-04; was $25k) | Only six-figure premium counts as an unusual order; a 1,000-lot of a $0.02 option is not a position |
| `minOi` | 10 | OI below this is dust (a hard floor) |
| `ratioOiFloor` / `minRatio` | 100 / 5× | The ratio is volume ÷ max(OI, 100), so OI 3 shows 38x instead of 1279x; raw ratio is still printed |
| churn pair (`churnOppVolRatio`) | 0.5 | Within ±`localWindowPct` of spot (1.5%) in the same expiry, an opposite-side contract with volume > OI and ≥ 0.5× this row's volume = churn / straddle / hedge pair |
| strike-window one-sidedness (`minLocalShare`) | 0.70 | Row's side must carry ≥ 70% of call+put premium in that window |
| same-expiry one-sidedness (`minExpiryShare`) | 0.65 | …and ≥ 65% of the expiry's call+put premium across the underlying |
| group floor (`groupMinPremium`) | $100,000 (was $50k; not below the row floor) | The underlying alerts only if surviving rows sum to this; `topStrikes` = 3 listed |

## Backtest, 2026-12-04 16:31 ET close run

Fixtures: `test/fixtures/ua-2026-12-04/` (the chains behind the run + the old rule's 63 rows). `node scripts/uaBacktest.ts [dir] [--sensitivity]` prints the survivor table, a verdict for each of the 63 rows, drop reasons and a one-threshold-at-a-time sensitivity table; `test/unusual.test.ts` asserts it.

- With the $100k floors: 63 old rows → **2 underlyings / 5 contracts**: USO (12/9 140C, 12/11 138/139/140C, $2.08M) and GLD 12/7 345C ($586k).
- Dropped, 58 rows (primary reason = first failing gate): churn pair 29, 0DTE 18, premium floor 7, volume floor 4. XLF 12/9 56P ($77k) / 55.5P ($25k), XLE 12/9 63C ($69k) and RSP 12/11 225C ($61k) now fail only the premium floor.
- Under the previous $25k / $50k defaults the same run kept 5 underlyings / 9 contracts (adds XLF, XLE, RSP).
- The old list was capped at 12 rows per chain (SPY/QQQ/IWM = 12 each); uncapped the old rule qualifies 113 rows. The UA rules run on all volume > OI contracts (231) and add no survivor outside the 63.
- Setting `sameDay: "include"` still leaves the same 5: churn and one-sidedness already remove the near-ATM index 0DTE rows; the 0DTE gate is a second line of defence (GLD/USO/XLP 0DTE rows fail it and also have a spiking opposite side).
- Sensitive thresholds: `minVolume` 2,000 leaves USO(3) only; `minPremium` 10k (group still $100k) adds XLF.
