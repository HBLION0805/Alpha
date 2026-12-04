# Routine: Robinhood GEX snapshot（第二个 GEX 来源，READ-ONLY）

**Purpose / 用途：** brief §5.1 的 dealer gamma (GEX) 来自 CBOE 延时报价（45 天内全部到期）。§5.1b 再并列一个**可选**的第二来源：
Robinhood MCP 的期权报价（含 `gamma` / `open_interest`）快照，只覆盖近端到期 + 现价附近的行权价。Node 不能调用 MCP，所以由 routine
agent 抓取原始页面，`npm run gex-rh -- --build` 组装成 `data/in/rh-gex/<YYYY-MM-DD>/<SYM>.json`。默认标的 `config/gex.json`
`rhSymbols`（SPY, QQQ, NVDA；`ALPHA_RH_GEX_SYMBOLS=SPY,QQQ` 覆盖）。

## READ-ONLY rule / 只读规则

- 只允许 4 个工具：`get_equity_quotes`、`get_option_chains`、`get_option_instruments`、`get_option_quotes`。
- **绝不**调用 `place_*` / `review_*` / `cancel_*` 或任何写操作工具；不读账户、持仓、订单。
- 快照里**不得**含账户数据（account number、positions、buying power 等）——只存上面 4 个工具的原样输出。
- `npm run gex-rh -- --refresh` 的注入数据源同理：只调用 `ChainSource` 的 4 个读方法（同 docs/ROUTINE_CHAINS.md）。

## Refresh recipe / 抓取步骤（每个标的）

1. Spot: `get_equity_quotes(symbols=<SYM>)` → `last_trade_price`。原样保存到 scratch dir（例如 `/tmp/rh-gex-SPY/00-equity.json`）。
2. Expirations: `get_option_chains(<SYM>)` → `expiration_dates`。原样保存（`01-chain.json`）。
3. Plan: `npm run -s gex-rh -- --plan <SYM> --chain /tmp/rh-gex-SPY/01-chain.json --spot <last>`
   → 打印到期（最近 2 个 ≥ 今天 ET + 本月/下月第三个周五的月度到期）和行权价范围 spot×(1±window)（默认 ±5%；NVDA 这类单股可用 `--window 0.10`）。
4. `get_option_instruments(chain_symbol=<SYM>, expiration_dates=<逗号分隔的到期>)`；跟随 `next` 直到行权价超过范围上限（或没有 `next`）。每页原样保存（`02-inst-1.json`, …）。
   - 观察到的捷径（非官方，2026-12-04 实测）：`next` 游标是 base64 的 `p=<行权价>`（例如 `p=694.0000`），页大小 100。用 `cursor=base64("p=<范围下限-1>.0000")` 可以直接从近价行权价开始翻页，跳过深度虚值页。这是未公开行为，若报错或结果异常就改回从第一页跟随 `next`；重叠页按 id 去重（`--build` 已去重）。
5. `get_option_quotes`：只要**范围内 + 计划到期**的 instrument id，**每次 ≤ 20 个**。每页原样保存（`10-quotes-1.json`, …）。
6. `npm run -s gex-rh -- --build <SYM> --raw /tmp/rh-gex-SPY [--window 0.10]`
   → 读取目录下所有 `*.json` / `*.txt`（MCP 文本包装可容忍），自动识别页面类型，按 id 去重，原子写入
   `data/in/rh-gex/<fetchedAt 的 ET 日期>/<SYM>.json`，打印一行摘要（合约、报价、gamma 缺失、窗口、到期）。
7. `npm run -s gex-rh`（= `--status`）确认 ✅；`npm run -s gex-rh -- --show [--offline]` 预览 §5.1 / §5.1b 并写 `data/out/gex-rh-latest.json`。

Rate limits: one symbol at a time, ~200ms between calls; a failed symbol is reported and the next one continues.
Spot 或期权报价缺失时 `--build` 报错退出，**不会**编造数字。

## Staleness / 过期规则

- 默认 **18h**（`config/gex.json` `rhMaxAgeH`）。超过即 **⚠️ 快照过期**：§5.1b 该行不显示任何数字；没有文件 = **❔ 数据缺失**。
- Why: open interest 每天收盘后才更新一次；盘中 gamma 随现价和时间漂移。周五的快照对周一 8:25 的 brief 已过期（>18h）。
- 缺失/过期的快照永远不会让 brief 失败。

## Gamma units / 单位

Robinhood `gamma` 已是 **每 $1 / 每股**。2026-12-04 在 ATM 附近与 Black-Scholes 对照，比值 0.92–1.02 → **不做换算**。
公式与 CBOE 相同（naive）：call GEX = +Γ·OI·100·S²·1%，put GEX = −Γ·OI·100·S²·1%（每 1% 变动的美元）。

## Exclusions, window, two sources

- **Exclusions are counted and shown / 剔除计数：** 无报价、gamma 缺失、OI 缺失、OI=0 的合约不参与计算，§5.1b 显示各自数量。
- **Window caveat / 窗口限制：** ±window 以外的行权价没有抓取，所以窗口外的墙位 / 翻转位**不可能出现**；翻转位网格也只在窗口内。
  CBOE 行覆盖整条链（45 天内）。
- **Side by side, never reconciled / 并列不调和：** 两个来源的窗口、到期、时间都不同；数字不一致就并列写出并标 ⚠️，不取平均、不改写任何一方。
- 一切关于做市商仓位（墙位、翻转位、正/负 gamma 的含义）都是**推断**；真实的 dealer positioning 未知。只用于择时，不定方向。

## Data hygiene

`data/` is gitignored — snapshots and scratch pages are **not committed**.
