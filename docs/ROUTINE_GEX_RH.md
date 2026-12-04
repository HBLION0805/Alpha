# Routine: Robinhood GEX snapshot（盘中 ~15:45 ET 刷新，READ-ONLY）

> 本文件是这个 routine 的**完整说明**：一个只读过这份文档的新 bot 应能从头跑完。状态：**最终版（2026-12-04，PR #39）**。

## 0. 现状与目的

- brief §5.1 / §5.1b 的 dealer gamma (GEX)。**CBOE 来源目前不可用**：2026-12-04 起 box 访问 `cdn.cboe.com` 返回 HTTP 403（HTML 页面）。
  决定（DK/HBL，2026-12-04）：**暂只用 Robinhood 来源，不绕过 CBOE 的 403**（不换 UA、不走代理、不抓镜像）。brief 里 CBOE 行显示“不可用”，§5.1b 顶部写明这一点。
- Alpha（Node）不能在运行时调用 MCP。所以由本 routine 用 Robinhood MCP **只读**工具抓原始页面，存到磁盘，再用
  `npm run gex-rh -- --build` 组装成 `data/in/rh-gex/<YYYY-MM-DD>/<SYM>.json`，brief 只读这些文件。
- 时间：交易日 ~15:45 ET（收盘前，OI 是前一晚的值，gamma 是盘中值）。非交易日不跑。

## 1. 红线（任何一条违反都立刻停止）

- 只允许 4 个 Robinhood MCP 工具（命名空间 `user-Robinhood`）：`get_equity_quotes`、`get_option_chains`、`get_option_instruments`、`get_option_quotes`。
- **绝不**调用任何 `place_*`、`review_*`、`cancel_*` 或其他写操作工具；不下单、不预览订单。
- **不读账户**：不调用任何 account / portfolio / positions / orders / buying power 类工具。快照和原始页里不得出现账户号或持仓。
- 不编造：任何一步失败就让该标的保持旧状态（会自然变成 快照过期 / 数据缺失），**绝不**手写数字、改 JSON、或把旧快照复制到今天的目录。
- 不改代码、不 commit、不 push；只在 `/workspace/Alpha` 里运行下面列出的命令。
- `--refresh --source <module>` 会加载任意代码，Alpha **无法**在被加载的模块内部强制只读；本 routine **不用** `--refresh`，只用下面的手动抓取 + `--build`。

## 2. 覆盖范围（来自 `config/gex.json`）

| 设置 | 值 | 含义 |
|---|---|---|
| `rhSymbols` | `SPY, QQQ, NVDA, IWM, SMH` | 要抓的标的，按这个顺序，一次一个 |
| `rhWindowPct` | `0.05` | 默认行权价窗口 spot×(1±5%)（SPY/QQQ/IWM/SMH） |
| `rhWindowPctBySymbol` | `{"NVDA": 0.10}` | NVDA 用 ±10% |
| `rhMaxAgeH` | `18` | 快照超过 18h 即 ⚠️ 快照过期（不显示数字） |

- **到期：** 最近 2 个 ≥ 今天（ET）的到期 + 月度到期（本月第三个周五；若该周五休市只挂了周四，则用周四；本月已过则用下月）。
  不要自己算：`--plan` 会打印出来，`--build` 也按同一规则从 chain 页核对。
- **每次 `get_option_quotes` ≤ 20 个 id**（`--batches` 已按 20 个一组切好）。

## 3. 原始页面存放位置

```
RAW=/workspace/Alpha/data/in/rh-gex-raw/<今天 ET 日期 YYYY-MM-DD>/<SYM>/
```

- `data/` 在 `.gitignore` 里，不会被提交；目录名不在 box 的清理名单（不要用 `.cache`、`build`、`dist`、`out`）。
- 每个工具结果**原样**存为一个 `.json` 或 `.txt` 文件（MCP 的文本包装、换行折断都能被解析）。
  如果工具层把结果写成了截断预览并带有 `Full text: <path>`，请复制那个完整文件，而不是预览。
- 文件名约定：`00-equity.json`、`01-chain.json`、`02-inst-01.json`、`02-inst-02.json`…、`10-quotes-01.json`…
- id 批次文件放在 `RAW` **外面**（`--build` 会读取目录里所有 `.json/.txt`）：`/workspace/Alpha/data/in/rh-gex-raw/<日期>/<SYM>.batches`。

## 4. 每个标的的步骤（SYM 依次取 SPY、QQQ、NVDA、IWM、SMH）

所有 shell 命令都在 `/workspace/Alpha` 里运行。`D=$(TZ=America/New_York date +%F)`。

1. `mkdir -p /workspace/Alpha/data/in/rh-gex-raw/$D/SYM`
2. **现价：** `get_equity_quotes`，参数 `{"symbols": ["SYM"]}` → 存 `00-equity.json`。记下 `last_trade_price`。
3. **到期列表：** `get_option_chains`，参数 `{"underlying_symbol": "SYM"}` → 存 `01-chain.json`。
4. **计划：**
   ```
   cd /workspace/Alpha && npm run -s gex-rh -- --plan SYM --chain data/in/rh-gex-raw/$D/SYM/01-chain.json --spot <last_trade_price>
   ```
   打印到期（逗号分隔，记为 E）和行权价范围 lo–hi（窗口按标的自动取：NVDA ±10%，其余 ±5%）。
5. **合约列表：** `get_option_instruments`，参数 `{"chain_symbol": "SYM", "expiration_dates": "E"}`（第一页不传 cursor）→ 存 `02-inst-01.json`。
   只要响应里有 `next` 且本页最大行权价 ≤ hi，就把 `next` **原样**作为 `cursor` 再调用，依次存 `02-inst-02.json`…；最多 30 页。
   - 可选捷径（非官方，2026-12-04 实测）：`next` 是 base64 的 `p=<行权价>`，每页 100 个合约。可以直接用
     `cursor = base64("p=<比 lo 低一两档的行权价>.0000")`（例如 lo=694.6 → `p=685.0000` → `cD02ODUuMDAwMA==`）从窗口下沿附近开始翻页。
     出错或结果异常就改回从第一页跟随 `next`。重叠页没关系（按 id 去重）。
6. **切批次：**
   ```
   cd /workspace/Alpha && npm run -s gex-rh -- --batches SYM --raw data/in/rh-gex-raw/$D/SYM > data/in/rh-gex-raw/$D/SYM.batches
   ```
   每行是一个 ≤20 个 instrument id 的 JSON 数组。退出码 3 = 合约列表没有覆盖到窗口两端 → 回到第 5 步多翻页（或用更低的 seek），再重跑本步。
7. **报价：** 对 `SYM.batches` 的每一行调用 `get_option_quotes`，参数 `{"instrument_ids": <该行数组>}` → 依次存 `10-quotes-01.json`、`10-quotes-02.json`…
   一次一个调用，间隔 ~200ms。
8. **组装：**
   ```
   cd /workspace/Alpha && npm run -s gex-rh -- --build SYM --raw data/in/rh-gex-raw/$D/SYM
   ```
   成功时打印一行摘要和 `覆盖：✅ 完整 (q/l, 100%)`，并原子写入 `data/in/rh-gex/<fetchedAt 的 ET 日期>/SYM.json`。
   - 打印 `⚠️ 覆盖不全：…` 时按原因补抓一次：`窗口边缘行权价 X 无报价` → 对这些合约再调一次 `get_option_quotes` 存成新的 `10-quotes-NN.json`；
     `行权价未覆盖到下沿/上沿` → 补 `get_option_instruments` 页（第 5 步）再 `--batches` / 报价；`<exp> 无 call/put 报价` → 检查该到期的批次是否漏调。
     补完再 `--build` 一次。仍然 ⚠️ 就保留（brief 会显示 ⚠️ 覆盖不全 行），**不要**手改快照。
   - `--build` 退出码非 0（无现价 / 无期权报价 / 参数错误）→ 不写文件，该标的保持旧状态。

## 5. 验证

```
cd /workspace/Alpha && npm run -s gex-rh -- --status
```

每个标的应为 `✅ 抓取于 <今天 ET 时间>`。可选预览（不访问网络）：
`ALPHA_GEX_SYMBOLS=SPY,QQQ,NVDA,IWM,SMH npm run -s gex-rh -- --show --offline`（写 `data/reports/gex-rh-latest.json`）。

## 6. 失败处理

- 某个工具调用报错：等 5 秒重试一次；仍失败就**跳过该标的**（不 `--build`），继续下一个。
- 跳过的标的保持旧快照：<18h 仍显示旧数字（带抓取时间），>18h 显示 ⚠️ 快照过期，没有文件显示 ❔ 数据缺失。这是期望行为。
- 最后汇报：每个标的 ✅ / ⚠️ 覆盖不全（附原因）/ ❌ 跳过（附错误），以及 `--status` 输出。不要汇报任何账户信息。

## 7. brief 怎么用这些文件（参考）

- brief 只读 `data/in/rh-gex/*/<SYM>.json` 里最新日期的文件；永远不会因为缺失/过期/损坏而失败。
- 判断“今天”用 brief 运行时的 ET 时间：已过期的到期不算；当天到期的合约在 16:15 ET 之后不算（与 gex.ts 相同）。
- 快照时间在未来（>6 分钟）→ 不可用（检查时钟）。
- 单位：Robinhood `gamma` 已是每 $1/股（与 Black-Scholes 对照比值 0.92–1.02），**不换算**。
  call GEX = +Γ·OI·100·S²·1%，put GEX = −Γ·OI·100·S²·1%（每 1% 变动的美元）。
- 剔除（无报价、gamma 缺失、OI 缺失、OI=0、已过期、非计划到期）都计数并显示；覆盖率 = 窗口内计划到期合约里有报价的比例。
- 窗口外没有数据：翻转位不在窗口内时显示 `窗口内无翻转（±x%）`；墙位落在窗口第一/最后一个行权价时标 `（窗口边缘）`。
- 墙位、翻转位、正/负 gamma 的含义都是**推断**；真实做市商仓位未知。只用于判断节奏/波动，不判断方向。
