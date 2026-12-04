# 监控循环（overnight / premarket / intraday）

HBL 2026-11-30 要求的每日监控循环。每次运行产出一份中文 markdown 简报到 `data/reports/<ET 日期>/`（`ALPHA_OUT_DIR`，默认 `data/reports`），只读、不下单。

| 时间（ET） | 命令 | 输出 |
|---|---|---|
| 周日–周四 ~20:00 | `npm run alpha -- --mode overnight` | `overnight.md` |
| 08:25 | `npm run alpha -- --mode premarket` | `premarket.md` + `premarket.json`（盘中读卡片状态用） |
| 10:30 | `npm run alpha -- --mode intraday --slot 1030` | `intraday-1030.md` |
| 15:30 | `npm run alpha -- --mode intraday --slot 1530` | `intraday-1530.md` |

可选：`--date YYYY-MM-DD`、`--out data/reports`、`--in data/in`、`--journal data/journal`。

## 规则
- 数据：Yahoo chart API v8（`src/adapters/yahooChart.ts`，带浏览器 UA）。每条报价都写来源和 ET 时间戳；拉取失败写「数据缺失」，不填数字；超过 36 小时的报价标「已滞后」；连续期货（`=F`）较前收变动超过 5% 时标「可能刚换月」。
- 所有判断标「（推断）」。知识来源：`knowledge/mentor/checklist/大佬教学清单.md`（第 1–52 条）和 `推荐包规则.md`，简报里按条目号引用。
- 推荐包（`src/monitor/cards.ts`）：宏观 ETF（`data/in/watchlist.json`）在前，战术个股（高 beta 筛选 + `data/in/tactical.json` 点名）在后，多空都可以；每张卡必须有硬止损；单笔风险 = 信心档位 0.5–2% × 本金（$5k 时为 $25–100）；当日新增风险合计 ≤ `riskCap.ts` 的日上限（本金 ≤ $10k 时 10%，即 $500；超过 $10k 回到 2%）；周一轻仓（档位一律「低」、最多 2 张、不开对冲）；只有多头仓位 ≥ 本金 50% 才允许对冲；没有合格标的就写 NO_TRADE。卡片只出计划，模拟盘开仓仍要用户说「好」。
- 事件（`src/monitor/events.ts`）：`calendar/releases-<年>.json`、`knowledge/calendar/major-events-2026-2027.json`，以及清单里的「当周日历要点」。不在这些文件里的事件不会出现。

## 日线缓存重建
`npm run bars -- --rebuild [--through YYYY-MM-DD] [--symbols A,B] [--force] [--in data/in]`：从 Yahoo chart 重建过期或缺失的 `data/in/<SYM>-bars.json`，格式和 Robinhood 版一样，只写已收盘的交易日。默认标的 = `--in` 下已有的 bars 文件加上 watchlist/期权链的标的。`data/` 在 gitignore 里，不提交。
