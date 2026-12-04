# 运行时：定时任务、重启恢复、日志

2026-12-04 重启 Alpha 运行时（HBL 批准，经 DK）。HBL 认为延迟是致命的，所以所有定时任务都是**程序在 box 上自己跑**，不经过聊天 routine。全部只读：不下单，不写 Robinhood，不碰 `data/journal/paper.json` 的内容（除了 `scripts/run.sh` 自己原有的收盘 `paper mark/expire` 步骤，见下）。

## 1. 这台 box 能做什么（2026-12-04 实测）

| 项目 | 结果 |
|---|---|
| `cron` / `crontab` / `anacron` / `atd` | 都没有安装；没有 root，`sudo` 不可用 |
| systemd | 没有（PID 1 是 `tini`，`/run/systemd/system` 不存在） |
| `apt-get install cron` | 失败：`Permission denied … dpkg lock`（uid 1000，非 root，无 sudo）。把 cron 解压到用户目录强行跑也没有意义：它同样不会在 reset 后自启 |
| systemd 用户定时器 | 不可用：没有 systemd，`systemctl --user` 连不上 bus（`/run/user` 不存在） |
| 用户级常驻进程 | 可以（`setsid nohup …`）。reset 会杀掉它，**reset 之后没有任何东西会自动把它拉起来** |
| reset 保留什么 | `/workspace`，但名为 `out`、`dist`、`build`、`coverage`、`target` 或点开头的缓存目录会丢；`node_modules` 也丢。所以 **`data/out/`（含 `briefs/`、各模式简报）和 `node_modules/` 每次 reset 都会没**；`data/journal/`（paper.json、alerts.jsonl、flash/）和 `data/in/`、`data/logs/` 保留 |

结论：box 上能跑一个常驻调度程序，但**不能自己在 reset 后重启**。所以分两层：
1. **调度程序**（本仓库，`scripts/scheduler.ts`）：按 ET 墙钟触发任务。
2. **看门狗**：reset 后必须有人在 box 上执行一次 `scripts/restore.sh --ensure`。这个只能由 DK 那边的 Grok Bot routine 来做（见 §5）。

## 2. 文件

| 文件 | 作用 |
|---|---|
| `scripts/alpha.crontab` | 时间表（标准 5 字段，`CRON_TZ=America/New_York`，全部是 ET）。命令用 `${ALPHA_SRC:-.}/scripts/job.sh`：调度程序把 `ALPHA_SRC` 设成脚本所在的仓库、`ALPHA_DIR` 设成运行时 checkout（所以脚本和数据可以在不同的 checkout） |
| `scripts/scheduler.ts` | 守护进程：读 crontab、按 ET 触发、每 5 秒写心跳 `data/run/scheduler.json`；改了 crontab 会自动重读；`--next [N]` 打印下次触发时间，`--check` 只检查语法 |
| `scripts/lib/cron.ts` | 解析与匹配（纯函数，夏令时由 Intl 处理；测试在 `test/cron.test.ts`） |
| `scripts/job.sh <名>` | 单个任务的包装：日历闸门 → 每任务一把 `flock` → `timeout` → 数据缺失时重试一次 → 写日志 |
| `scripts/lib/gate.ts`、`scripts/schedule-gate.ts` | 闸门：NYSE 节假日/提前收盘、08:30 数据日、隔夜任务看次日是否开市（测试在 `test/gate.test.ts`） |
| `scripts/restore.sh` | 幂等恢复（`npm ci` → 建目录 → 日线重建 → 起调度程序）；`--ensure` 看门狗；`--restart`、`--stop` 按 pid 操作，不用 `pkill` |

## 3. 时间表（工作日，ET）

| 任务 | 时间 | 命令（由 `job.sh` 调） | 输出 | 闸门 |
|---|---|---|---|---|
| `run-0730` | 07:30 | `scripts/run.sh` | 盘前简报 `data/out/brief-latest.md` + 归档 `data/out/briefs/YYYY-MM-DD_HHMM_premarket.md`、成交量 | 交易日 |
| `poll` | 08:00–18:30 每 30 分钟（07:30 那一次是 `run-0730`，16:30 那一次是 `close`） | `scripts/run.sh` | 新闻抓取 → 新警报追加 `data/journal/alerts.jsonl` → `alerts-latest.md`、`digest-latest.md` | 交易日 |
| `premarket` | 08:25 | `node src/cli/alpha.ts --mode premarket` | `data/out/<日期>/premarket.md` + `premarket.json` | 交易日 |
| `flash-0830` / `flash-0900` | 08:30 / 09:00 | `node src/cli/flash.ts --slot 0830\|0900` | `data/journal/flash/flash-<slot>-<日期>.json`（+ `data/out/` 副本） | 交易日**且**当天 08:30 ET 有数据发布（`calendar/releases-<年>.json` + BLS ECI）；没有发布就跳过（QA C2 = N/A）；日历读不了则照跑，不因为不确定而跳过 |
| `bars` | 17:10 | `node src/cli/bars.ts --rebuild` | `data/in/<SYM>-bars.json`（日线缓存，只写已收盘日） | 交易日 |
| `intraday-1030` | 10:30 | `… --mode intraday --slot 1030` | `data/out/<日期>/intraday-1030.md` | 交易日 |
| `intraday-1530` | 15:30 | `… --mode intraday --slot 1530` | `data/out/<日期>/intraday-1530.md` | 交易日，且不是提前收盘日 |
| `close` | 16:30 | `scripts/run.sh` | 收盘简报归档 `…_close.md`、影子轨道、`paper mark/expire`、`review` | 交易日 |
| `overnight` | 周日–周四 20:00 | `… --mode overnight` | `data/out/<日期>/overnight.md` | 次日是交易日 |

说明：
- 仓库里原来就有的「收盘」是 `scripts/run.sh`（16:00–18:59 存 `…_close.md`，15:45–16:59 做纸面账 mark/expire、review）；没有单独的 close 模式。
- `run.sh` 是这次重启前由聊天 routine `alpha-2` 每 30 分钟调用的入口，现在由调度程序直接调用。它里面**需要 MCP 的部分不会跑**（X 上川普帖 `data/in/x-trump.json`、Robinhood 期权报价 `data/in/rh-option-quotes.json`、期权链 `data/in/rh-chain/`）：脚本缺这些文件时自己降级（Truth Social 照抓，期权腿用 Black-Scholes 并标「估算」）。**把警报推送给用户**也是聊天 routine 才能做的事，调度程序只把警报写进文件。
- `paper mark/expire` 是 `run.sh` 原有行为，会改 `data/journal/paper.json`。`job.sh` 在 15:45–17:00 的 `poll`/`close` 前，只要账本有变化就先拷一份到 `data/journal-backups/paper.json.sched-YYYYMMDD-HHMM`（保留最近 20 份）。
- 数据缺失：`premarket`/`intraday`/`overnight` 输出「数据缺失:」或 flash 报价不满时，`job.sh` 等 20 秒重试**一次**；仍缺就保留缺失标注，不填数。
- 同一任务上一次没跑完就跳过（`flock`），日志里有 `SKIP previous … still running`。一次触发最长 10 分钟（`run.sh` 15 分钟）后被 `timeout` 终止。
- 调度程序卡顿 ≤3 分钟会补触发漏掉的分钟；超过 3 分钟（box 冻结/休眠）只记日志，**不补跑**，以免晚了几小时再生成一份标着当时时间的「盘前简报」。

## 4. 日志与状态

- `data/logs/scheduler-YYYYMMDD.log`：每次触发（`fire <job> @ HH:MM`）、启动/停止、crontab 重读、卡顿
- `data/logs/job-YYYYMMDD.log`：每个任务的闸门结果（RUN/SKIP 原因）、输出末尾 25 行、重试、`done rc=0` 或 `FAILED rc=…`
- `data/logs/run-YYYYMMDD.log`：`run.sh` 自己的日志（QA C5 看这个）
- `data/logs/scheduler-daemon.out`：调度程序的 stdout/stderr（崩溃栈在这里）
- `data/logs/scheduler-jobs.out`：任务进程根本没能启动时的 stderr（例如路径错）；调度程序日志里会有 `<job> exited <code>`
- `data/run/scheduler.json`：`{pid, startedAt, beat, crontab, dir}`；`beat` 超过 30 秒没更新就算挂了

查看：`ALPHA_DIR=/workspace/Alpha node scripts/scheduler.ts --next 1`；`cat data/run/scheduler.json`；`tail data/logs/job-$(TZ=America/New_York date +%Y%m%d).log`。

## 5. reset 之后怎么恢复

reset 会让：调度程序进程消失、`node_modules/` 和 `data/out/` 消失（当天已生成的简报和 `briefs/` 归档也一起没，需要重新生成；`data/journal/` 里的 alerts.jsonl、flash、paper.json 不受影响）。

恢复（一条命令，幂等，可以随时重复执行）：

```bash
cd /workspace/Alpha && bash scripts/restore.sh            # 完整：npm ci → 建目录 → bars --rebuild → 起调度程序
cd /workspace/Alpha && bash scripts/restore.sh --ensure   # 看门狗：调度程序活着就什么都不做；挂了就拉起；node_modules 没了就走完整流程
```

reset 期间错过的槽位**不会补跑**。需要的话手动补，例如 `ALPHA_DIR=/workspace/Alpha bash scripts/job.sh premarket`（产出的简报标的是实际生成时间，别当成 08:25 的版本）。flash 的 0830/0900 文件不要事后补：文件名带时点，补出来的快照会冒充当时的数据。

### 需要 DK 创建的 routine（这个仓库做不到的那一层）

box 上没有任何能在 reset 后自动重启的机制，所以需要一个很便宜的 routine 当看门狗。路径在本 PR 合并前是临时的：

- 合并前：`ALPHA_DIR=/workspace/Alpha bash /workspace/alpha-runtime-restart/scripts/restore.sh --ensure`
- 合并后（`/workspace/Alpha` 在 main 上）：`cd /workspace/Alpha && bash scripts/restore.sh --ensure`；之后在这个 checkout 里执行一次 `bash scripts/restore.sh --restart`，让调度程序改用 main 里的脚本

建议时间（ET）：工作日 07:00（赶在 07:30 之前）和 15:00（赶在 15:30 之前）；周日–周四 19:45（赶在 20:00 之前）。想把 reset 后的最长空窗压到最小就加密。只有输出里出现 `scheduler up` 或 `FAILED`（说明刚恢复过或没恢复成功）时才需要通知用户；输出里是 `scheduler already running` 时不用说话。

## 6. QA 对照（`qa/checklist.md`）

| 项 | 谁产生 | 什么时候第一次满足 |
|---|---|---|
| C1 简报 | `run-0730`、`close` → `data/out/briefs/` | 窗口 07:00–09:29 / 16:00–18:59 才归档；reset 会清掉 `data/out/briefs/` |
| C2 flash | `flash-0830/0900` → `data/journal/flash/` | 只在有 08:30 数据的交易日要求 |
| C3 alerts.jsonl | `poll`/`run-0730`/`close` 经 `run.sh` 追加 | 每个交易日有新警报即增长 |
| C4 bars | `restore.sh` 的 `bars --rebuild` + 每个交易日 17:10 的 `bars` 任务 | 恢复时即满足（截至 12-03）；之后每天 17:10 刷新到当天 |

C4 的日线缓存每个交易日都会过期一天，所以调度程序每个交易日 17:10 跑一次 `bars` 任务（`node src/cli/bars.ts --rebuild`，已新鲜的文件会跳过；有标的失败就重试一次，失败的标的会在日志里列出）。

**已知风险（需要决定，不在本 PR 里改）：** `data/out/` 每次 reset 都会被清，QA C1 要看的 `data/out/briefs/` 归档也随之消失。要让证据跨 reset 保留，需要把归档（或整个输出目录）改到一个不会被清的名字，比如 `ALPHA_OUT_DIR=data/reports`；这会同时改 QA C1 的路径，所以交给 DK/HBL 决定。
