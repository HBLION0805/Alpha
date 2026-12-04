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
| reset 保留什么 | `/workspace`，但名为 `out`、`dist`、`build`、`coverage`、`target` 或点开头的缓存目录会丢；`node_modules` 也丢。所以旧的输出目录 **`data/out/`（含 `briefs/`、各模式简报）和 `node_modules/` 每次 reset 都会没**（2026-10-30 起一直如此）。现在可再生输出默认写到 **`data/reports/`**（`ALPHA_OUT_DIR`，默认值；不是保留名，reset 保留）；`data/journal/`（paper.json、alerts.jsonl、flash/）和 `data/in/`、`data/logs/` 也保留 |

结论：box 上能跑一个常驻调度程序，但**不能自己在 reset 后重启**。所以分两层：
1. **调度程序**（本仓库，`scripts/scheduler.ts`）：按 ET 墙钟触发任务。
2. **看门狗**：reset 后必须有人在 box 上执行一次 `scripts/restore.sh --ensure`。这个只能由 DK 那边的 Grok Bot routine 来做（见 §9）。

## 2. 文件

| 文件 | 作用 |
|---|---|
| `scripts/alpha.crontab` | 时间表（标准 5 字段，`CRON_TZ=America/New_York`，全部是 ET）。命令用 `${ALPHA_SRC:-.}/scripts/job.sh`：调度程序把 `ALPHA_SRC` 设成脚本所在的仓库、`ALPHA_DIR` 设成运行时 checkout（所以脚本和数据可以在不同的 checkout）。写法注意见 §7 |
| `scripts/scheduler.ts` | 守护进程：读 crontab、按 ET 触发；整个生命周期持有 `data/run/scheduler.lock`（单实例）；每 5 秒写心跳 `data/run/scheduler.json`；改了 crontab 会自动重读；`--next [N]` 打印下次触发时间，`--check` 只检查语法 |
| `scripts/lib/cron.ts` | 解析与匹配（纯函数，夏令时由 Intl 处理；测试在 `test/cron.test.ts`） |
| `scripts/lib/schedLoop.ts` | 调度循环的纯逻辑：哪些分钟该触发、补跑宽限、合并、时钟回拨、`scheduler.last` 的读取（测试在 `test/schedLoop.test.ts`） |
| `scripts/lib/logs.ts` | 日志清理：按文件名日期删 30 天前的日志，两个 `.out` 文件超过 5 MB 轮转 |
| `scripts/job.sh <名>` | 单个任务的包装：日历闸门 → 每任务一把 `flock` → （`poll`/`close` 15:45–17:00）备份 paper.json → `timeout` → 数据缺失时重试一次 → 写日志（测试在 `test/jobSh.test.ts`） |
| `scripts/lib/gate.ts`、`scripts/schedule-gate.ts` | 闸门：NYSE 节假日/提前收盘、08:30 数据日、隔夜任务看次日是否开市（测试在 `test/gate.test.ts`）。CLI 退出码：0 = RUN，3 = SKIP，2 = 未知任务 |
| `scripts/restore.sh` | 幂等恢复（`npm ci` → 建目录 → 日线重建 → 起调度程序）；`--ensure` 看门狗；`--restart`、`--stop` 只对核实过的 pid 操作，不用 `pkill`（见 §4） |

## 3. 时间表（工作日，ET）

| 任务 | 时间 | 命令（由 `job.sh` 调） | 输出 | 闸门 |
|---|---|---|---|---|
| `run-0730` | 07:30 | `scripts/run.sh` | 盘前简报 `data/reports/brief-latest.md` + 归档 `data/reports/briefs/YYYY-MM-DD_HHMM_premarket.md`、成交量 | 交易日 |
| `poll` | 08:00–18:30 每 30 分钟（07:30 那一次是 `run-0730`，16:30 那一次是 `close`） | `scripts/run.sh` | 新闻抓取 → 新警报追加 `data/journal/alerts.jsonl` → `alerts-latest.md`、`digest-latest.md` | 交易日 |
| `premarket` | 08:25 | `node src/cli/alpha.ts --mode premarket` | `data/reports/<日期>/premarket.md` + `premarket.json` | 交易日 |
| `flash-0830` / `flash-0900` | 08:30 / 09:00 | `node src/cli/flash.ts --slot 0830\|0900` | `data/journal/flash/flash-<slot>-<日期>.json`（+ `data/reports/` 副本） | 交易日**且**当天 08:30 ET 有数据发布（`calendar/releases-<年>.json` + BLS ECI）；没有发布就跳过（QA C2 = N/A）；日历文件不存在或不是合法 JSON 时照跑（原因里写 `unreadable`），不因为不确定而跳过 |
| `bars` | 17:10 | `node src/cli/bars.ts --rebuild` | `data/in/<SYM>-bars.json`（日线缓存，只写已收盘日） | 交易日 |
| `intraday-1030` | 10:30 | `… --mode intraday --slot 1030` | `data/reports/<日期>/intraday-1030.md` | 交易日 |
| `intraday-1530` | 15:30 | `… --mode intraday --slot 1530` | `data/reports/<日期>/intraday-1530.md` | 交易日，且不是提前收盘日 |
| `close` | 16:30 | `scripts/run.sh` | 收盘简报归档 `…_close.md`、影子轨道、`paper mark/expire`、`review` | 交易日 |
| `overnight` | 周日–周四 20:00 | `… --mode overnight` | `data/reports/<日期>/overnight.md` | 次日是交易日 |

说明：
- 仓库里原来就有的「收盘」是 `scripts/run.sh`（16:00–18:59 存 `…_close.md`，15:45–16:59 做纸面账 mark/expire、review）；没有单独的 close 模式。
- `run.sh` 现在**只由调度程序**调用（`run-0730`、`poll`、`close`）。旧的聊天 routine `alpha-2`（每 30 分钟跑一次 `run.sh`）已被调度程序取代；**如果 DK 那边还留着它，必须停用**，否则 `run.sh` 会被触发两次（`run.sh` 自己的锁 `data/.run.lock` 让第二次变成空跑，但白白浪费资源，日志也会分散在两处）。`run.sh` 里**需要 MCP 的部分不会跑**（X 上川普帖 `data/in/x-trump.json`、Robinhood 期权报价 `data/in/rh-option-quotes.json`、期权链 `data/in/rh-chain/`）：脚本缺这些文件时自己降级（Truth Social 照抓，期权腿用 Black-Scholes 并标「估算」）。**把警报推送给用户**由 box 上的 Telegram 通知器做（见 §11）；调度程序本身只把警报写进文件。
- `run.sh` 发现上一次还没跑完（它的锁被占）时打印 `previous run still active` 并退出 0；`job.sh` 这时记 `SKIP run.sh: previous run still active`，不记 `done rc=0`。
- `paper mark/expire` 是 `run.sh` 原有行为，会改 `data/journal/paper.json`。`job.sh` 在 15:45–17:00 的 `poll`/`close` 之前，只要账本内容和最新一份备份不同，就先备份到 `data/journal-backups/paper.json.sched-YYYYMMDD-HHMMSS`（先拷到同目录的临时名再改名；同一秒重跑加 `-1`、`-2` 后缀，绝不覆盖已有备份）。「最新一份」和清理都**按文件名排序**（不看 mtime），保留名字最新的 20 份。`job.sh` 对 `paper.json` 本身只读。
- 数据缺失：`premarket`/`intraday`/`overnight` 输出「数据缺失:」或 flash 报价不满时，`job.sh` 等 20 秒重试**一次**；仍缺就保留缺失标注，不填数。
- 同一任务上一次没跑完就跳过（`flock`），日志里有 `SKIP previous … still running`。一次触发最长 10 分钟（`run.sh` 15 分钟）后被 `timeout` 终止。
- `job.sh` 的临时文件（`data/run/<job>.out.*` 命令输出、`data/journal-backups/.paper.json.sched-tmp.<pid>` 备份临时文件）在任何退出路径（成功、失败、超时、SIGINT/SIGTERM）都会被 `trap` 清掉。收到 SIGTERM/SIGINT 时先停掉正在跑的命令，记 `interrupted by SIG…`，退出码 143/130；其余退出码不变：0 = 跑完或有意跳过，1 = 任务失败，2 = 用法错误/未知任务。
- 漏掉的槽位怎么补，见 §5。

## 4. 单实例、锁与停止/重启

- **调度程序锁**：Node 没有 `flock(2)`，所以 `scheduler.ts` 启动时拉起一个辅助子进程 `flock -n -o data/run/scheduler.lock …`，由它在守护进程的整个生命周期里持有锁；守护进程一死，辅助进程约 1 秒内自己退出、锁随之释放。辅助进程意外死掉时，守护进程记日志 `lock helper died` 并退出（不会在没锁的情况下继续跑）。第二个实例拿不到锁，打印 `scheduler already running` 并退出 0。任务进程不会继承这个锁。
- **restore 锁**：`restore.sh` 全程持有 `data/run/restore.lock`（最多等 120 秒，拿不到就报 `another restore is running` 退出 1），所以两个看门狗同时触发也只有一个在动手。调度程序启动时这个 fd 被关掉，守护进程不会持有它。
- **「在不在跑」看锁**：`restore.sh` 判断调度程序是否在跑，只看 `scheduler.lock` 是否被持有，不看心跳。`data/run/scheduler.json` 里的心跳只用来识别**冻住**的进程。
- **冻住的守护进程**：`--ensure` 发现锁被持有、但心跳超过 **300 秒**没更新，就停掉那个 pid 并重新启动；心跳 90–300 秒之间只记一句并等待；锁被持有但还没有状态文件或状态里的 pid 已不在时也只等待，**绝不在锁被持有时再起第二个**。
- **核实后才杀**：任何 pid 只有在 `/proc/<pid>/cmdline` 里同时含 `scheduler.ts` 和 `--dir <本 ALPHA_DIR>` 时才会被杀（先 SIGTERM，10 秒后仍在才 SIGKILL）；pid 被别的进程复用时只报 `is not a scheduler (recycled?) - not killed`。只有进程真的消失、锁也释放后才报 `stopped`。
- `--stop`：按上面的方式停掉调度程序。`--restart`：只做 stop + start（不跑 `npm ci`、不重建日线），然后打印下次触发时间。
- `ALPHA_CRONTAB=<路径>`：让 `restore.sh` 用另一份 crontab 启动调度程序（默认是脚本旁边的 `scripts/alpha.crontab`）。

## 5. 触发、补跑与时钟

调度程序每 5 秒醒一次，处理从上次处理到的分钟（不含）到当前分钟（含）之间的所有分钟；上次处理到的分钟写在 `data/run/scheduler.last`，重启后接着用（文件无效或在未来就从当前分钟开始；最多往回看 24 小时）。

**补跑宽限**：因为卡顿、休眠或重启而晚了的槽位，在宽限内补触发，超过宽限只记日志 `skip <job> @ HH:MM (N min late, past grace)`，**不补跑**：

| 任务 | 宽限 | 原因 |
|---|---|---|
| `run-0730`、`poll`、`close`、`bars` | 15 分钟 | 晚一点跑仍然有用（抓新闻、刷日线） |
| `premarket`、`intraday-*`、`flash-*`、`overnight` | 3 分钟 | 产物带时点；晚了几小时再生成一份「盘前简报」或 08:30 快照会冒充当时的数据 |

- **合并**：同一个任务在宽限内漏了好几个槽位，只补跑**一次**（最近的那个槽位），日志里标 `(late N m)`。
- **时钟回拨**：当前分钟比上次处理的分钟还早时，记 `clock went back N min`，从当前分钟重新开始（当前分钟本身会被处理）。被回拨重复的分钟里的任务可能再触发一次，每任务的 `flock` 和闸门让它无害。
- **每个 tick 都包在 try/catch 里**：一次出错只记 `tick error: …`，下一个 tick 照跑；未捕获异常和 Promise 拒绝也只记日志，不会让守护进程退出。上次处理的分钟在派发任务**之前**就写盘，所以出错不会导致重复触发。
- **夏令时**：所有字段按 ET 墙钟匹配。春季 02:00 直接跳到 03:00，02:xx 这些分钟不存在，排在那里的任务**不会触发**；秋季 02:00 退回 01:00，01:xx 这些分钟出现两次，排在那里的任务**会触发两次**（每任务 `flock` 和闸门让重复无害）。目前没有任何任务排在 ET 01:00–03:00 之间，所以今天既不会丢也不会重复；以后在这个时段加任务必须考虑这一点。

reset 期间（调度程序不在）错过、而且看门狗拉起时已经超过宽限的槽位**不会补跑**。需要的话手动补，例如 `ALPHA_DIR=/workspace/Alpha bash scripts/job.sh premarket`（产出的简报标的是实际生成时间，别当成 08:25 的版本）。flash 的 0830/0900 文件不要事后补：文件名带时点，补出来的快照会冒充当时的数据。

## 6. 日志与状态

- `data/logs/scheduler-YYYYMMDD.log`：每次触发（`fire <job> @ HH:MM`，补跑带 `(late N m)`）、超过宽限的 `skip`、启动/停止、crontab 重读、时钟回拨、tick 错误、日志清理
- `data/logs/job-YYYYMMDD.log`：每个任务的闸门结果（RUN/SKIP 原因）、paper.json 备份、输出末尾 25 行、重试、`done rc=0`、`SKIP run.sh: previous run still active`、`FAILED rc=…` 或 `interrupted by SIG…`
- `data/logs/run-YYYYMMDD.log`：`run.sh` 自己的日志（QA C5 看这个）
- `data/logs/scheduler-daemon.out`：调度程序的 stdout/stderr（崩溃栈在这里）
- `data/logs/scheduler-jobs.out`：任务进程的 stdout/stderr（正常时几乎为空；任务根本没能启动时的报错在这里）；调度程序日志里会有 `<job> exited <code>`
- `data/run/scheduler.json`：`{pid, startedAt, beat, crontab, dir}`，每 5 秒更新；**只用来识别冻住的进程**（超过 300 秒没更新，见 §4），「在不在跑」以 `scheduler.lock` 为准
- `data/run/scheduler.last`：上次处理到的分钟（分钟级 epoch），重启后用于补跑
- `data/run/scheduler.lock`、`data/run/restore.lock`、`data/run/<job>.lock`：各自的 `flock` 文件（文件存在不代表锁被持有）
- **清理**：调度程序每个 ET 日第一次 tick 时，删除文件名日期早于 30 天的 `scheduler-*.log` 和 `job-*.log`（按文件名里的日期，不看 mtime）；`scheduler-daemon.out`、`scheduler-jobs.out` 超过 5 MB 时复制成 `<名>.1`（覆盖旧的 `.1`）再清空原文件。`run-*.log` 不在清理范围内。

查看：`ALPHA_DIR=/workspace/Alpha node scripts/scheduler.ts --next 1`；`cat data/run/scheduler.json`；`tail data/logs/job-$(TZ=America/New_York date +%Y%m%d).log`。

## 7. crontab 写法注意

- **不要在 `scripts/alpha.crontab` 里写任何密钥或 token**：这个文件提交在仓库里。`ALPACA_KEY`/`ALPACA_SECRET` 等来自**启动调度程序的那个进程**的环境（也就是执行 `restore.sh` 的 shell / routine）；调度程序的环境会原样传给每个任务。crontab 里的 `KEY=value` 行也会进任务环境，但只能放不敏感的设置。
- **只有整行 `#` 开头才是注释**。命令后面跟的 ` # …` 不会被去掉，而是成为命令行的一部分（解析器不处理行内注释），交给 `bash -c` 时意思可能完全不同。注释请单独写一行。
- 不支持 `@reboot`/`@daily` 之类的宏和月份/星期名称，写了会被拒绝（`--check` 报错）。改完先跑 `node scripts/scheduler.ts --check --crontab <文件>`；守护进程重读失败时继续用旧的时间表，并在日志里记 `crontab reload failed`。
- 01:00–03:00 ET 的夏令时问题见 §5。

## 8. `job.sh` 的测试钩子

只给测试用，不要写进 crontab：
- `ALPHA_GATE_NOW=<ISO 时间>`：作为 `--now` 传给 `scripts/schedule-gate.ts`，闸门按那个时刻判断。
- `ALPHA_TEST_HM=<HHMM>`：替代 `date +%H%M`，只用于 15:45–17:00 paper.json 备份窗口的判断。

`scripts/fast.sh` 的测试钩子（`test/fastShE2e.test.ts`）：
- `ALPHA_GATE_NOW=<ISO 时间>`：同上。
- `ALPHA_TEST=1`：打开下面两个命令替换。**没有它时两个替换一律忽略**（照跑正常的 `node src/cli/fastPoll.ts --truth` / `node src/cli/alerts.ts --jsonl …`），并在拿到 `fast.lock` 之后、闸门之前记一行 `WARN ALPHA_FAST_POLL_CMD/ALPHA_FAST_ALERTS_CMD ignored (test-only; needs ALPHA_TEST=1)`（所以即使这次 tick 被闸门 SKIP 也能看到）。
- `ALPHA_FAST_POLL_CMD` / `ALPHA_FAST_ALERTS_CMD`（仅当 `ALPHA_TEST=1`）：用 `bash -c "$CMD"` 代替 fastPoll / alerts 那一步（超时、工作目录、日志处理不变；alerts 命令的 `$1` 是 alerts.jsonl 路径）。

## 9. reset 之后怎么恢复

reset 会让：调度程序进程消失、`node_modules/` 消失。可再生输出现在在 `data/reports/`（`ALPHA_OUT_DIR`，默认），**reset 后保留**（简报、`briefs/` 归档、`alerts-latest.md`、`options-*-latest.*` 等都还在）；`data/journal/` 里的 alerts.jsonl、flash、paper.json 也不受影响。旧的 `data/out/` 照旧会被 reset 清掉，但已经没有任何程序写它。

**一次性复制旧输出：** `scripts/run.sh`、`scripts/job.sh`、`scripts/restore.sh`（完整模式）建目录之前都会跑 `scripts/migrate-out-dir.ts`（`migrateLegacyOutDir()`，`src/storage/paths.ts`）：只有在 **没设 `ALPHA_OUT_DIR`**、`data/out/` 是目录、而 `data/reports/` **还不存在**时，才把 `data/out/` 整个复制（不是移动，保留时间戳）到 `data/reports/`，日志里出现 `[out-dir] copied …`。`data/out/` 原样留着；`data/reports/` 一旦存在（哪怕是空的）就再也不复制、不覆盖。设了 `ALPHA_OUT_DIR` 时完全不碰 `data/out/`。 复制失败时脚本**不会** `mkdir` 默认的 `data/reports/`（避免留下空目录让以后的复制永远不再发生）；CLI 写入走 `writeAtomic`，也会先跑一次同样的复制。

恢复（一条命令，幂等，可以随时重复执行）：

```bash
cd /workspace/Alpha && bash scripts/restore.sh            # 完整：npm ci → 建目录 → bars --rebuild → 起调度程序
cd /workspace/Alpha && bash scripts/restore.sh --ensure   # 看门狗：调度程序在跑（锁被持有）就什么都不做；没在跑就拉起；冻住超过 300 秒就停掉重起；node_modules 没了就走完整流程
cd /workspace/Alpha && bash scripts/restore.sh --restart  # 只停再起（换了脚本或 crontab 之后用）
```

### 看门狗（DK 的 routine，这个仓库做不到的那一层）

box 上没有任何能在 reset 后自动重启的机制，所以要靠 DK 那边的 routine 当看门狗（routine 由 DK 负责）。路径在本 PR 合并前是临时的：

- 合并前：`ALPHA_DIR=/workspace/Alpha bash /workspace/alpha-runtime-restart/scripts/restore.sh --ensure`
- 合并后（`/workspace/Alpha` 在 main 上）：`cd /workspace/Alpha && bash scripts/restore.sh --ensure`；之后在这个 checkout 里执行一次 `bash scripts/restore.sh --restart`，让调度程序改用 main 里的脚本

建议频率：交易日 06:45–20:00 ET 之间**至少每 15 分钟**跑一次 `restore.sh --ensure`。调度程序死掉期间（reset 后）的槽位会丢，而 §5 的宽限只有 `run-0730`/`poll`/`close`/`bars` 是 15 分钟，其余只有 3 分钟；间隔再长，丢的就不止一两个槽位。只有输出里出现 `scheduler up`、`frozen` 或 `FAILED`（说明刚恢复过或没恢复成功）时才需要通知用户；输出里是 `scheduler already running` 时不用说话。

## 10. QA 对照（`qa/checklist.md`）

| 项 | 谁产生 | 什么时候第一次满足 |
|---|---|---|
| C1 简报 | `run-0730`、`close` → `data/reports/briefs/` | 窗口 07:00–09:29 / 16:00–18:59 才归档（ET，不变）；`data/reports/` reset 后保留 |
| C2 flash | `flash-0830/0900` → `data/journal/flash/` | 只在有 08:30 数据的交易日要求 |
| C3 alerts.jsonl | `poll`/`run-0730`/`close` 经 `run.sh` 追加 | 每个交易日有新警报即增长 |
| C4 bars | `restore.sh` 的 `bars --rebuild` + 每个交易日 17:10 的 `bars` 任务 | 恢复时即满足（截至 12-03）；之后每天 17:10 刷新到当天 |

C4 的日线缓存每个交易日都会过期一天，所以调度程序每个交易日 17:10 跑一次 `bars` 任务（`node src/cli/bars.ts --rebuild`，已新鲜的文件会跳过；有标的失败就重试一次，失败的标的会在日志里列出）。

**输出目录（2026-12-04 已决定）：** 旧的 `data/out/` 每次 reset 都会被清，QA C1 要看的 `briefs/` 归档也随之消失。现在可再生输出默认写到 `data/reports/`（`ALPHA_OUT_DIR` 可覆盖），reset 保留；QA C1 的路径改为 **`data/reports/briefs/`**（仍由 `run-0730` / `close` 在同样的 ET 窗口里产生）。C2 仍是 `data/journal/flash/`，C3 仍是 `data/journal/alerts.jsonl`。`alerts-latest.md`、`options-*-latest.*` 等可再生快照现在在 `data/reports/` 下。遗留的 `data/out/` 会被一次性复制到 `data/reports/`（规则见 §9）。

**合并后 DK 要改的（仓库外，本 PR 不改）：** DK 那份未入库的 `qa/checklist.md` 和 QA routine 现在写的是 C1 看 `data/out/briefs/`，合并后要改成 `data/reports/briefs/`（检查文字同步改成「`data/reports/briefs/` 下有当天的 `…_premarket.md` / `…_close.md`」）。`qa/state.json` 不用动。

## 11. Telegram 低延迟推送

新警报从「写进 `alerts.jsonl`」到「手机上收到」只靠 box 上的程序，不经过聊天 routine。

### 架构

```
调度程序 ──每 2 分钟（奇数分钟）──► scripts/fast.sh ──► src/cli/fastPoll.ts --truth（只抓到期的源）
                                                    └─► src/cli/alerts.ts --jsonl → data/journal/alerts.jsonl（只追加）
                                                                                         │ fs.watch + 每 2 秒轮询
scripts/telegram-notifier.ts（常驻，scripts/notifier.sh 管理）◄──────────────────────────┘ ──► Telegram sendMessage
```

- `fast.sh`：工作日 07:01–19:59 ET 的**奇数分钟**（crontab `1-59/2 7-19 * * 1-5`），所以永远不会和 `run-0730`/`poll`/`close`（都在 :00/:30）同一分钟触发。闸门与 `poll` 相同（NYSE 交易日；周末、节假日记 `SKIP gate: …`）。日志 `data/logs/fast-YYYYMMDD.log`，每次一行 `done fast=<ms> alerts=<ms> total=<ms>`。`alerts.ts` **不带 `--out`**：`alerts-latest.md`（`$OUT`，默认 `data/reports/`） 仍只由 `run.sh` 写。最坏耗时 45+5 + 40+5 秒 + 闸门，< 100 秒。
- `run.sh`（每 30 分钟）照旧：全部源、简报、`alerts.ts --out … --jsonl …`。fast tick 只是让新闻更早进库、更早成为警报。
- **`alerts-latest.md` 补上 fast tick 的警报**：fast tick 已经把警报追加进 `alerts.jsonl` 并在 SQLite 里记为已发，所以 `run.sh` 那一步通常找到 0 条新警报。为了让 `alerts-latest.md`（`data/reports/`（`ALPHA_OUT_DIR`））和 `run.sh` 的 stdout 不丢这些警报，`alerts.ts --out`（非 `--dry-run`）在 `alerts.jsonl` 旁边维护一个标记游标 `<journal>/alerts-latest-cursor.json`（格式和代码同通知器游标 `src/notify/cursor.ts`，但是**另一个文件**，通知器游标不受影响）：追加本次警报**之前**，读出标记之后的完整行（fast tick 写的，坏 JSON 行跳过并记 stderr，相同行只算一次，`at` 早于 `--hours` 窗口的不带），和本次新警报一起渲染（fast tick 的在前，按文件顺序）；`--format json` 的 `alerts`/`count` 也包含它们；stderr 记 `N new + M carried from fast ticks`。写完 `alerts-latest.md` 之后标记才前进到新的文件末尾（原子写）；写之前崩溃，下次会再显示一次（至少一次）。没有标记（第一次）或标记损坏：从本次追加之前的文件末尾开始，什么都不带。文件被改写：按最后一行 sha 重新定位，只带那一行之后的；那一行找不到：重置到末尾，不重放历史（stderr 记 `alerts-latest marker: resync/reset …`）。`--dry-run` 不读也不动标记。
- **推送失败显示在报告顶部**：`data/run/telegram-status.json`（`ALPHA_TELEGRAM_STATUS` 可覆盖）为 `ok:false` 时，`alerts.ts` 的 markdown 输出（`alerts-latest.md`、`run.sh` stdout）和 `brief.ts`（`brief-latest.md`、存档、stdout）第一行是 `⚠ Telegram 推送失败：<since ET> 起，<failures> 次，<lastError，去敏，最多 160 字>`；有跳过的毒行时再加 `，已跳过 N 条（最近：<ET> <标题>）`；缺的字段写「数据缺失」（`src/notify/statusLine.ts`）。所以推送断着的时候 `alerts-latest.md` 即使没有警报也不是空的（有意如此）。`ok:true`、文件不存在或损坏时不显示；`--format json` 不加这一行。

### 锁：为什么 `run.sh` 永远不会因为 fast tick 被跳过

| 锁 | 谁持有 | 说明 |
|---|---|---|
| `data/run/fast.lock` | `fast.sh` 整个生命周期；`job.sh` 在启动 `run.sh` 之前 | `job.sh` 对 `run-0730`/`poll`/`close` 先等 `fast.lock`（最多 `ALPHA_FAST_WAIT_S`，默认 120 秒；等超过 1 秒记 `waited N ms for fast.lock`；超时记 `fast.lock still held after …s; running run.sh anyway` 照跑）。`run.sh` 继承这个 fd，所以 `run.sh` 跑的时候 fast tick 记 `SKIP fast.lock held …` |
| `data/.run.lock` | `run.sh`；`fast.sh` 只在拿到 `fast.lock` **之后**、非阻塞地拿 | 拿不到就记 `SKIP run.sh holds data/.run.lock` 退出 0 |
| `data/run/telegram-notifier.lock` | 通知器守护进程整个生命周期（辅助 `flock` 子进程，同调度程序） | 「在不在跑」只看这个锁 |

所以：fast tick 结束之前 `job.sh` 拿不到 `fast.lock`，`run.sh` 启动时 `.run.lock` 不可能被 fast tick 占着；`alerts.jsonl`、`alerts-latest-cursor.json` 和 SQLite 只在 `.run.lock` 之下写（fast tick 持有 `fast.lock` + `.run.lock`，`run.sh` 持有 `.run.lock`，经 `job.sh` 启动时还继承 `fast.lock`），从不并发写。手动跑 `run.sh`（不经 `job.sh`）时不持有 `fast.lock`，但仍靠 `.run.lock` 与 fast tick 互斥：谁后到谁跳过（fast tick 记 `SKIP run.sh holds data/.run.lock`；`run.sh` 打印 `previous run still active`）。

### fast tick 里的每个源（`sources.yaml` + `src/ingest/fastPolicy.ts`）

每个源两次抓取间隔至少 `minIntervalS`；失败（403/429/5xx/超时）按 2 倍退避，最长 30 分钟；成功（200/304）清零。fast tick 每 120 秒一次，所以实际频率 = 3600 / ⌈间隔/120⌉×120。另外 `run.sh` 每 30 分钟还会抓全部源一次（+2 次/小时）。fast tick 只在 07:01–19:59 ET 交易日运行（390 次/天）。

| 源（已启用） | 间隔 | fast tick 请求/小时 |
|---|---|---|
| `cnn_sitemap` `nyt_business` `guardian_economics` `bbc_business` `bbc_world` `france24_business` `aljazeera` `msnbc` `cnbc_top` `cnbc_markets` `foxbusiness` `foxbusiness_markets` `bloomberg_markets` `investing_news` `wsj_markets` `wsj_world` `fed_press` | 120 秒 | ≤ 30（RSS 带 ETag/Last-Modified，多数是 304） |
| `bea` `sec_press` `investing_econ` `barchart` `breitbart_econ` `welt_wirtschaft` `epochtimes` `xinhua_world` `xinhua_china` `xinhua_business` `globaltimes`（`SLOW_SOURCES`） | 300 秒 | ≤ 10（300 秒向上取整到 360 秒） |
| Truth Social（`--truth` 步骤，`src/cli/trump.ts` 同一逻辑，每请求 10 秒超时） | 120 秒 | 镜像 trumpstruth.org ≤ 30；官方 API 正常时 ≤ 30，**收到 403 后跳过 30 分钟**（只走镜像），即 403 期间约 2 次/小时 |
| `trump_truth`（读 `data/in/truth-trump.json`）、`trump_x`（读 `data/in/x-trump.json`） | 120 秒 | 本地文件，无网络请求。**X 只和 routine 写 `x-trump.json` 一样新**，box 自己抓不到 X |
| `alpaca_benzinga` | — | 0：fast tick 不跑（24 小时 REST 回补太重），只在 `run.sh` 里 |

**按主机汇总**（`hostRates()`，`test/hostRate.test.ts` 断言每个主机 fast tick ≤ 60 次/小时；按 URL 主机名原样分组，`www.` 不合并；`run.sh` 每源另加 2 次/小时不计入）：

| 主机 | 源 | fast tick 请求/小时 |
|---|---|---|
| `feeds.bbci.co.uk` | `bbc_business` `bbc_world` | 60 |
| `search.cnbc.com` | `cnbc_top` `cnbc_markets` | 60 |
| `moxie.foxbusiness.com` | `foxbusiness` `foxbusiness_markets` | 60 |
| `feeds.a.dj.com` | `wsj_markets` `wsj_world` | 60 |
| `www.investing.com` | `investing_news` `investing_econ` | 40 |
| `www.trumpstruth.org` | Truth 镜像（`--truth`） | 30 |
| `www.cnn.com` `rss.nytimes.com` `www.theguardian.com` `www.france24.com` `www.aljazeera.com` `www.ms.now` `feeds.bloomberg.com` `www.federalreserve.gov` | 各一个 120 秒的源 | 各 30 |
| `www.news.cn` | `xinhua_world` `xinhua_business` | 20 |
| `www.barchart.com` `www.breitbart.com` `www.welt.de` `feed.theepochtimes.com` `english.news.cn` `www.globaltimes.cn` `apps.bea.gov` `www.sec.gov` | 各一个 300 秒的源 | 各 10 |
| `truthsocial.com` | Truth 官方 API（`--truth`，403 期间） | ≈ 2（正常时 ≤ 30） |

状态在 `data/run/fast-poll-state.json`（每个源 `nextAt`/`failStreak`/`lastStatus`，Truth 的 `officialSkipUntil`）。删掉它等于所有源下一次立即到期。

Truth 请求用诚实的 UA（`src/ingest/rss.ts` 的 `USER_AGENT`，不冒充浏览器）。fast tick 的 Truth 步骤发条件请求：ETag/Last-Modified 存在 `data/run/truth-http-cache.json`（原子写），304 就沿用 `data/in/truth-trump.json` 里已有的帖子；304 但没有旧帖时记 `mirror: 304 without cached data` 并无条件重试一次。`run.sh` 里的 `npm run trump` 永远无条件请求。删掉缓存文件等于下一次无条件请求。

### 通知器（`scripts/telegram-notifier.ts`）

- **游标** `<journal>/telegram-push-cursor.json`（字节偏移 + 行号 + 最后一行 sha256）。第一次启动（或游标损坏）**从文件末尾开始，什么都不发**。只消费以 `\n` 结尾的完整行；半行等下次。每行所有分段都被 Telegram 接受后游标才前进，所以每条警报按顺序、**至少一次**（不是恰好一次）：Telegram 已接受最后一段、游标文件还没写入的那几毫秒内进程若崩溃或被杀，重启后这一条会重发一次；除下面写明的情形（反复 400 的“毒行”被跳过并标记、积压被折叠成一行摘要）外，不会漏发；文件被改写/截断时按 sha 找回上次那行之后继续，找不到就跳到末尾（不补发）。坏 JSON 行记日志跳过。
- **改写/截断与重置**：文件被改写后，游标按最后一行已发行的 sha256 重新定位，**从那一行之后继续**（不丢不重）。只有那一行已经不在文件里时才**重置到文件末尾**：此时重置之前还没发出的行**不会补发**（日志记 `cursor reset`）。重置和首次启动一样在游标里记 `eofStartAt`/`eofStartLine`，`notifier.sh --status` 显示 `started at EOF <ET 时间> (line N)`。`alerts.jsonl` 只追加，从来没有轮转过；要轮转它必须先停通知器、等它发完。
- **消息格式**（纯文本，关闭链接预览，超过 4000 字自动分段并加 `(i/n)`）：`🚨 Alpha 警报`（升级时加 `（⬆️ 升级）`）、`分数 N（规则打分）`、标题、`主题（推断）`、`关注（推断）`、`来源（N）`、`首见 … · 最近 … · 写入 …`（ET）、原文/注（有才写）、链接列表。缺的字段写「数据缺失」，不猜。
- **失败**：按 Telegram 的 `retry_after`，否则 2 秒起翻倍、最长 5 分钟重试。连续失败 3 次写 `data/run/telegram-status.json` `{ok:false, lastError, since, failures}`（已去掉 token/chat id），成功一次就删掉（24 小时内有跳过的行除外，见下）；守护进程启动时也会清掉上一个进程留下的失败状态（只保留 24 小时内的跳过证据，改写成 `ok:true`）。env 文件缺失/缺键时同样写 `ok:false`，每 60 秒重试。
- **全局 400 vs 毒行 400**：Telegram 对“整个聊天都发不了”的错误也回 400——`chat not found`、群升级成超级群（描述含 `upgraded`，或 `parameters.migrate_to_chat_id`，后者被记成标记 `(migrate_to_chat_id)`，新 chat id 本身从不记录）、`not enough rights`、`PEER_ID_INVALID`、`CHAT_WRITE_FORBIDDEN`（`GLOBAL_400`，`src/notify/notifier.ts`）。这些和 401/403/404、网络错误、超时、429、5xx 一样是**全局失败**：不计入毒行次数、**永不跳过**，该行留在队首，退避重试，连续 3 次写 `ok:false`；恢复后所有积压的行按顺序各发一次。积压摘要（`跳过 N 条较早警报…`）收到任何 400 也一样只重试、从不跳过。
- **毒行（400）**：同一行被 Telegram 回**非全局**的 400（该行本身有问题）连续 3 次（中间照常退避）后，**先**发一条 `⚠ Alpha：一条警报被 Telegram 拒绝（400）已跳过：… 见 alerts.jsonl 第 N 行`。只有这条通知被 Telegram 接受才真正**跳过**：记日志（行号、写入时间、去敏后的标题前 80 字、去敏后的 400 描述），游标前进，`telegram-status.json` 写 `{ok:false, lastError:"line N skipped after 3× 400: …", skipped, lastSkipped:{lineNo,at,headline,skippedAt}}`（`headline` 已去敏）。通知发不出去（400 或任何错误）就按全局失败处理：**不跳过**，游标不动，退避、`ok:false`；该行的 400 次数保留，下一轮先照常重发该行，还是 400 才再发通知。
- **跳过保留 24 小时**：跳过之后任何一次发送成功，状态文件变成 `{ok:true, skipped, lastSkipped:{…, skippedAt}}`（留证据、不触发看门狗），`alerts-latest.md`/简报顶部显示 `⚠ Telegram 推送：24 小时内跳过 N 条（最近：<写入 ET> <标题>，<跳过 ET> 跳过）`（`src/notify/statusLine.ts`）。`skippedAt` 超过 24 小时后，下一次成功就删掉状态文件，这一行也不再显示；守护进程重启时 24 小时内的跳过证据会保留下来。
- **积压**：每一轮先看待发的行（最多扫 5000 行）。`at` 早于 30 分钟的算旧（`at` 解析不了算新）；新行只单独发最新的 10 条，更早的（旧行 + 超出 10 条的新行）先合成一条 `跳过 N 条较早警报（首条 ET–末条 ET），见 alerts.jsonl`，Telegram 接受后游标才越过这些行（失败重试不会重复发摘要）。同一轮里相邻两次发送至少间隔 1.1 秒。
- **日志** `data/logs/telegram-YYYYMMDD.log`：每条发送的 `lag_at_ok`、`lag_detected_ok`、`lag_firstSeen_ok`；守护进程 stdout/stderr 在 `data/logs/telegram-daemon.out`。心跳 `data/run/telegram-notifier.json {pid, beat}` 每 5 秒。

### 管理与看门狗

- `scripts/notifier.sh --ensure | --stop | --restart | --test | --status`，和 `restore.sh` 同样的规则：只看锁判断在不在跑，心跳超过 300 秒才算冻住（停掉核实过的 pid 再起），pid 只有在 `/proc/<pid>/cmdline` 含 `telegram-notifier.ts` 时才会被杀，不用 `pkill`。
- `restore.sh`（完整和 `--ensure`）在调度程序那一步之后**总是**再跑 `notifier.sh --ensure`（调度程序那步失败也跑），任一失败就退出 1。`--stop`/`--restart` 也一起停/重启通知器。看门狗输出里：`notifier up (pid …)` = 刚拉起；`notifier already running` = 正常，不用说话；`notifier FAILED: telegram env file missing (…)` 或 `telegram push FAILED: N consecutive failures since … ET: …` = **需要通知用户**（推送断了）。
- `ALPHA_NOTIFIER=0`：`restore.sh` 完全跳过通知器（没有 Telegram env 的 box 用）。
- **测试推送**：`bash scripts/restore.sh --telegram-test`（= `notifier.sh --test`）发一条以 `Alpha 测试消息` 开头的消息，打印 `telegram test ok (… ms)` 或去敏后的错误，退出码照传。不动游标，不需要守护进程。

### 延迟预算（最坏情况）

源发布 → 手机 ≈ **源自身的发布滞后**（RSS 更新、镜像同步、routine 写 `x-trump.json` 的间隔）+ **fast tick 间隔 2 分钟** + **该源的间隔**（120 秒的源被上一 tick 刚抓过时再等一轮；300 秒的源最多 6 分钟；退避中的源最多 30 分钟）+ fast tick 本身（通常几秒，最坏 < 100 秒）+ 通知器（fs.watch 约 50 ms，最坏 2 秒轮询）+ Telegram 发送（通常 < 1 秒）。另外警报本身有阈值和聚类效应：分数没过 `ALPHA_ALERT_THRESHOLD`（默认 60）的新闻，要等更多来源确认、分数升上来之后才成为警报（之后的升级也会推送）。run.sh 正在跑时 fast tick 跳过，这段时间退回到 30 分钟一次的节奏。

### 密钥

- 只放在仓库**外**的 env 文件：默认 `/workspace/alpha-secrets/telegram.env`（`TELEGRAM_BOT_TOKEN=…`、`TELEGRAM_CHAT_ID=…`），用 `ALPHA_TELEGRAM_ENV=<路径>` 覆盖。不要写进 crontab、仓库或日志。
- env 文件应为 `chmod 600`。有 group/other 权限位时不拒绝，但守护进程在日志里记一次 `warning: telegram env … has mode …`，`notifier.sh --test`/`--ensure` 也打印这条警告（只有路径和权限，从不打印内容）。
- 任何脚本都不打印它的内容；所有日志、状态文件和错误都经过去敏（token、chat id、`/bot<token>` 形式的 URL）。`ALPHA_TELEGRAM_API_BASE` 只给测试用（指向本地假服务器）。
