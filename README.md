# Alpha：宏观交易决策助手

**目标：** 给一位交易者用的宏观交易决策辅助工具，按优先级排列：
1. 新闻与事件警报（核心）
2. 每日宏观简报：宏观先行，只出一个结论
3. 风险与纪律闸门：只做定义风险，有上限，NO_TRADE 是正常结果
4. 大佬知识库，为前三项提供依据

技术面只用于择时。所有输出都不是交易建议。

## 什么时候跑什么

> 2026-12-04 起所有定时任务由 box 上的调度程序直接跑（不经聊天 routine）：时间表、reset 恢复、日志见 [docs/RUNTIME.md](docs/RUNTIME.md)。旧的聊天 routine `alpha-2`（每 30 分钟跑 `run.sh`）已被调度程序取代，若仍存在必须停用，否则 `run.sh` 会被触发两次。看门狗建议交易日至少每 15 分钟跑一次 `scripts/restore.sh --ensure`。下表是各步骤的内容；监控循环三种简报见 [docs/MONITORING_CYCLE.md](docs/MONITORING_CYCLE.md)。

| 时间（ET，工作日） | 内容 |
|---|---|
| 每 30 分钟（box 上的调度程序，08:00–18:30） | `scripts/run.sh`：抓新闻 → 新警报 → 刷新简报（只写文件；推送给用户要靠聊天 routine） |
| 07:30 / 16:30 | 每日中文简报 `data/reports/brief-latest.md`：盘前版 / 收盘情景版；另存归档 `data/reports/briefs/YYYY-MM-DD_HHMM_{premarket,close}.md`（ET 07:00–09:29 / 16:00–18:59） |
| 07:00–09:29、16:15–16:59 | 成交量异常 `data/reports/volume-latest.md` |

Routine 读取：`brief-latest.md`、`brief-latest.json`（`verdict`、`scenarioChanged`）、`alerts-latest.md`、`volume-latest.md`（都在 `data/reports/` 下：`ALPHA_OUT_DIR`，默认 `data/reports`，reset 后保留；旧的 `data/out/` 每次 reset 都会被清，遗留内容会被一次性复制过来，见 docs/RUNTIME.md §9）。QA C1 的简报归档路径是 `data/reports/briefs/`（docs/RUNTIME.md §10）。

## 命令（Node 24+，`npm install` 后）

```bash
npm run brief        # 每日简报：宏观 + 盘前 + 情景 + 价位 + 日历，一个 verdict；--no-alarms
npm run alerts       # 新警报 → data/reports/alerts-latest.md / data/journal/alerts.jsonl（先 npm run poll 抓源）
npm run volume       # 成交量异常 + 期权异常活动 UA（只用于确认，不单独下单；阈值 config/unusual-activity.json，docs/UNUSUAL_ACTIVITY.md）
npm run levels       # 参考价位（只用于择时）
npm run paper -- open|close|list|mark   # 模拟交易：先唱反调 critique，WARN 需 --ack
npm run readiness    # 实盘准备度评分卡（只看模拟交易日志）
npm run options -- <chain.json> --proposal p.json   # 交易前检查 + 管理计划 + Kelly 上限 + 止盈表
npm run run          # = scripts/run.sh（routine 入口）
npm run validate     # typecheck + 测试
```

## 数据来源

- 新闻：RSS（`src/sources.ts`）；Alpaca 新闻可选（`ALPACA_KEY` / `ALPACA_SECRET`）
- 川普发帖：**两个平台都看**。Truth Social 由 `npm run trump`（run.sh 每轮先跑；只读、不登录：官方公开 API → 被 Cloudflare 403 时用 trumpstruth.org 镜像）写入 `data/in/truth-trump.json`；X 由 routine 通过 x MCP 写入 `data/in/x-trump.json`；合并去重（同帖跨平台＝文字相似＋6 小时内，两个链接都留）写入 `data/in/trump-posts.json`。提醒和简报都标出平台并附原帖链接；Truth 抓取失败只打一行警告，照常用 X
- 行情：Yahoo（yahoo-finance2）、FRED（T-1）
- 官方日历：`calendar/releases-2026.json`（含次要的 08:30 数据 tier 2：初请失业金、新屋开工、耐用品、贸易差额——只列出，不触发事件规则），加上官方发布日程
- 期权链 / 报价：Robinhood MCP 保存的 JSON（`data/in/*chain*.json`），只读
- 本地存储：SQLite `data/alpha-news.sqlite`（可用 `ALPHA_DB` 改路径）

## 知识库 `knowledge/`

- `catalog.json`：条目与来源的唯一真实来源，渲染成 `PLAYBOOK.md`、`BIAS_QUESTIONS.md`（`scripts/render-knowledge.ts`）
- `mentor/`：大佬原文逐字保存
  - `discipline/`：纪律 01–20、止损学、止盈学、盘前流程
  - `kelly/`、`reviews/`：复盘（HYG/TLT…、胜率复盘、防御组合）
  - `better-macro-trader.md`、`world-lines.md`
- `courses/`、`options/`、`research/`：课程与研究资料
- DK 自己的补充都标明「DK」；新内容先对 catalog 去重
- 聊天里唱反调用的模板：`docs/CRITIQUE_PROMPT.md`

## 安全规则

- **Robinhood 只读**：不下单、不撤单；`paper` 只写本地日志
- **只做定义风险**：禁止裸卖 call/put、卖出跨式/宽跨式
- **上限只能收紧，不能放宽**（`rules.effectiveRules`）：
  - 单笔最大亏损 1%
  - 同一标的 3%
  - 每个仓位最多调整 1 次
  - 每日亏损上限：2026-10-30 起 10%（权益 ≤$10k，约 $500/$5k；>$10k 回到 2%），之前 2%（src/options/riskCap.ts）；同一上限同时限制当天新开风险（当天所有新开仓的定义最大亏损之和 + 本笔）与当天已实现+浮动亏损；单笔仍按置信度 0.5–2%；每笔必须有硬止损或固定最大亏损
  - 同时持仓 ≤10
- 加仓最多 1 次，而且只能在论点被重新确认之后；不摊低成本
- 48 小时内有高影响数据不开新仓；动机必须是论点（不是为了分享或找刺激）

## 文档

- 运行时与定时任务：[docs/RUNTIME.md](docs/RUNTIME.md)
- 进度与范围：[docs/PROGRESS.md](docs/PROGRESS.md)
- 开源审计：[docs/OSS_AUDIT.md](docs/OSS_AUDIT.md)
