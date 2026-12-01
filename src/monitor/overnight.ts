/**
 * Overnight brief (Sun–Thu ~20:00 ET; Korea opens 19:00 ET). Pure: every number comes from `q` / `posQuotes`.
 * Sections: 美股期货 vs 现货收盘 → 韩国 → 日本/日元 → BTC → 商品/利率/美元 → 明日事件 → 次日倾向 → 模拟盘持仓.
 */
import type { ChartResult } from "../adapters/yahooChart.ts";
import { MISSING, INF, chg, etStamp, inf, qline, src } from "./fmt.ts";
import type { BriefBase, PaperPosition } from "./types.ts";
import { etDate, isTradingDay, nextTradingDay } from "../macro/nyse.ts";
import { btcState, futAtCashClose, koreaRead, lastCashCloseDate, leanOf, overnightDrivers, cashCloseTime } from "./overnightLogic.ts";

export { futAtCashClose, koreaRead, btcState, type BtcState } from "./overnightLogic.ts";

export const OVERNIGHT_SYMBOLS = ["ES=F", "NQ=F", "YM=F", "RTY=F", "^GSPC", "^NDX", "^DJI", "^RUT", "^KS11", "005930.KS", "000660.KS", "KRW=X", "^N225", "JPY=X",
  "BTC-USD", "CL=F", "BZ=F", "2YY=F", "^TNX", "^TYX", "DX-Y.NYB", "GC=F", "SMH"];
/** the CLI fetches these with intraday {range:"5d", interval:"15m", prePost:true} */
export const OVERNIGHT_FUTURES = ["ES=F", "NQ=F", "YM=F", "RTY=F"];

export interface OvernightInput extends BriefBase { positions: PaperPosition[]; posQuotes: Record<string, ChartResult> }

const f = (x: number, d = 2) => x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const sg = (x: number, d = 2) => (x >= 0 ? "+" : "") + f(x, d);
const FUT: [string, string, string, string][] = [["ES=F", "标普期货 ES", "^GSPC", "标普 500 现货"], ["NQ=F", "纳指期货 NQ", "^NDX", "纳斯达克 100 现货"],
  ["YM=F", "道指期货 YM", "^DJI", "道琼斯现货"], ["RTY=F", "罗素期货 RTY", "^RUT", "罗素 2000 现货"]];

export function buildOvernight(i: OvernightInput): string {
  const { q, now } = i, o = { now };
  const today = etDate(now), hm = etStamp(now.toISOString()).slice(11, 16);
  const cashDate = lastCashCloseDate(now), cut = cashCloseTime(cashDate);
  const L: string[] = [`# 隔夜简报（${today} ${hm} ET 生成）`, "", "数据：Yahoo chart API（v8，带 UA）；所有判断标注（推断）；不自动下单。", ""];

  // 1. futures vs cash close
  L.push(`## 1. 美股期货 vs 现货收盘（${cashDate} ${cut} ET）`);
  const futPcts: number[] = [], fc: Record<string, number> = {};
  for (const [fs, fl, cs, cl] of FUT) {
    const r = q[fs], at = futAtCashClose(r, cashDate);
    L.push(qline(fl, r, o));
    if (r?.ok && at) {
      const pct = ((r.price - at.price) / at.price) * 100;
      futPcts.push(pct); fc[fs] = at.price;
      L.push(`  - 较现货收盘时期货价 ${f(at.price)}（${etStamp(at.at)} 15 分钟线）：${sg(r.price - at.price)} / ${sg(pct)}%`);
    } else L.push(`  - 较现货收盘时期货价：${MISSING}（${r?.ok ? "日内 15 分钟线缺失" : "报价缺失"}）· ${src(r, now)}`);
    L.push(qline(cl, q[cs], o));
  }
  L.push("");

  // 2. Korea
  L.push("## 2. 韩国（清单 #7–#9）");
  L.push(qline("KOSPI", q["^KS11"], o), qline("三星电子 005930.KS", q["005930.KS"], { now, digits: 0 }),
    qline("SK 海力士 000660.KS", q["000660.KS"], { now, digits: 0 }), qline("USDKRW 韩元", q["KRW=X"], o));
  const kr = koreaRead(q["005930.KS"], q["000660.KS"]);
  if (kr) {
    L.push(`- 领涨/领跌：${kr.leader}领先（三星 ${sg(kr.samPct)}%，海力士 ${sg(kr.hynPct)}%）`);
    L.push(`- 韩国芯片读法：${kr.verdict}——${kr.why}${INF}`);
    const smh = q["SMH"];
    const smhRef = smh?.ok ? `SMH 最近价 ${f(smh.price)}（${src(smh, now)}）` : `SMH ${MISSING}`;
    L.push(kr.verdict === "资金在追" ? `- 美股盘前看：韩国买盘能否传到纳指 / 半导体——SMH 盘前站在 ${smhRef} 上方才算跟上（清单 #8）${INF}`
      : kr.verdict === "分化/平淡" ? `- 美股盘前看：韩国信号不明确，SMH 盘前方向自己定价（${smhRef}）（清单 #8）${INF}`
      : `- 美股盘前看：韩国卖压是否延续到美股半导体——SMH 盘前跌破 ${smhRef} 则确认延续（清单 #8）${INF}`);
  } else L.push(`- 韩国芯片读法：数据缺失，无法判断${INF}`);
  L.push("");

  // 3. Japan / yen
  L.push("## 3. 日本 / 日元");
  L.push(qline("日经 225", q["^N225"], o), qline("USDJPY", q["JPY=X"], { now, digits: 3 }));
  const jp = q["JPY=X"], jc = chg(jp);
  if (jp?.ok) {
    if (jp.price >= 160) L.push("- 🚨 USDJPY ≥ 160 警戒：干预风险高，日元可能急升" + INF);
    else if (jp.price >= 159) L.push("- 接近 160 警戒线：留意干预与日元急升" + INF);
    if (jc && jc.pct <= -1) L.push(`- 日元快速升值（USDJPY ${sg(jc.pct)}%）→ 套息交易平仓风险，卖压可能传到纳指和风险资产（清单 #19）${INF}`);
    else if (jc) L.push(`- 日元无急升（USDJPY ${sg(jc.pct)}%），套息平仓压力暂不明显（清单 #19）${INF}`);
    else L.push(`- USDJPY 前收${MISSING}，日元方向无法判断${INF}`);
  } else L.push(`- 日元：数据缺失，无法判断${INF}`);
  L.push("");

  // 4. BTC
  L.push("## 4. BTC 风险温度计（清单 #4–#6）");
  L.push(qline("BTC", q["BTC-USD"], { now, digits: 0 }));
  const bt = btcState(q["BTC-USD"]);
  if (bt) {
    L.push(`- 前 20 个完整日线：支撑 S ${f(bt.support, 0)} / 阻力 R ${f(bt.resistance, 0)}（${src(q["BTC-USD"], now)}）`);
    L.push(`- 四态：${bt.state}${INF}；BTC 只当风险偏好温度计，不当长期价值逻辑（清单 #4）`);
  } else L.push(`- 四态：数据缺失，无法判断${INF}（需 ≥21 根日线）`);
  L.push("");

  // 5. commodities / rates / dollar
  L.push("## 5. 商品 / 利率 / 美元");
  L.push(qline("WTI 原油", q["CL=F"], o), qline("Brent 原油", q["BZ=F"], o), qline("2Y 美债收益率（CME 2YY 期货）", q["2YY=F"], { now, digits: 3, unit: "%" }),
    qline("10Y 美债收益率", q["^TNX"], { now, digits: 3, unit: "%" }), qline("30Y 美债收益率", q["^TYX"], { now, digits: 3, unit: "%" }),
    qline("美元指数 DXY", q["DX-Y.NYB"], o), qline("黄金", q["GC=F"], o), ...(q["TLT"] ? [qline("TLT 20 年+ 美债 ETF（清单 #50 资金吸铁石）", q["TLT"], o)] : []));
  const t10 = q["^TNX"], t2 = q["2YY=F"];
  L.push(t10?.ok && t2?.ok ? `- 2s10s：${sg((t10.price - t2.price) * 100, 1)}bp（10Y ${f(t10.price, 3)}% − 2Y ${f(t2.price, 3)}%）` : `- 2s10s：${MISSING}`, "");

  // 6. events
  const tradeDay = isTradingDay(today) && hm < "09:30" ? today : nextTradingDay(today);
  L.push(`## 6. 明日事件（${tradeDay}）`);
  const ev = i.events.filter((e) => e.date === tradeDay || (e.date === today && tradeDay !== today && /^\d\d:\d\d$/.test(e.timeEt) && e.timeEt > hm));
  if (!ev.length) L.push("- 事件文件中没有明日事件");
  for (const e of ev) L.push(`- ${e.date === today && tradeDay !== today ? "今晚 " : ""}${e.timeEt} ET：${e.title}${e.minor ? "（次要）" : ""} · 来源 ${e.source}`);
  L.push("");

  // 7. lean
  L.push(...leanSection(i, futPcts, fc, kr, bt), "");
  // 8. positions
  L.push(...positionsSection(i));
  return L.join("\n") + "\n";
}

function leanSection(i: OvernightInput, futPcts: number[], fc: Record<string, number>, kr: ReturnType<typeof koreaRead>, bt: ReturnType<typeof btcState>): string[] {
  const { q } = i;
  const ds = overnightDrivers({ futPcts, korea: kr, btc: bt?.state ?? null, usdjpy: q["JPY=X"], tnx: q["^TNX"] });
  const r = leanOf(ds);
  const L = ["## 7. 次日倾向（推断）"];
  for (const d of ds) L.push(`- ${d.name}：${d.score == null ? "数据缺失，无法判断" : d.score > 0 ? "偏多" : d.score < 0 ? "偏空" : "中性"}（${d.note}）`);
  L.push(r.known ? `- 综合：${r.lean}${INF}（偏多 ${r.bull} 项 / 偏空 ${r.bear} 项 / 有数据 ${r.known} 项）` : `- 综合：数据缺失，无法判断${INF}`);
  if (r.split) L.push(`- 两项以上偏多、两项以上偏空：按清单 #22 当作接近减风险的位置，不当成趋势反转${INF}`);
  const up = r.lean !== "偏空";
  const nq = fc["NQ=F"], es = fc["ES=F"], smh = q["SMH"], tnx = q["^TNX"];
  L.push("", `**盘前确认**${r.lean === "中性" ? "（中性：以偏多方向列出，确认前不预设方向）" : ""}`);
  L.push(nq != null ? `- NQ 守在现货收盘时价位 ${f(nq)} ${up ? "上方" : "下方"}` : `- NQ 现货收盘时价位：${MISSING}`);
  L.push(es != null ? `- ES 守在现货收盘时价位 ${f(es)} ${up ? "上方" : "下方"}` : `- ES 现货收盘时价位：${MISSING}`);
  L.push(smh?.ok ? `- SMH 盘前跟随韩国（${kr?.verdict ?? MISSING}）：${up ? "站在" : "跌破"}最近收盘 ${f(smh.price)}（清单 #8）` : `- SMH：${MISSING}`);
  L.push(tnx?.ok ? `- TLT 不大涨 / 10Y 不跌破 ${f(tnx.price - 0.05, 3)}%（资金没被长债吸走，清单 #50${q["TLT"]?.ok ? `；TLT 最近价 ${f(q["TLT"].price, 2)}，盘前对照` : "；TLT 本简报未拉取，盘前自行对照"}）` : `- 10Y：${MISSING}；TLT 本简报未拉取（清单 #50）`);
  L.push(bt ? `- BTC ${up ? `守住支撑 S ${f(bt.support, 0)}` : `站不上阻力 R ${f(bt.resistance, 0)}`}（清单 #6）` : `- BTC 支撑/阻力：${MISSING}`);
  L.push("", "**失效条件**");
  L.push(nq != null ? `- NQ ${up ? "跌回" : "收回"} ${f(nq)} ${up ? "下方" : "上方"}并守不回` : `- NQ：${MISSING}`);
  L.push(bt ? `- BTC ${up ? `跌破支撑 ${f(bt.support, 0)}` : `突破阻力 ${f(bt.resistance, 0)}`}` : `- BTC：${MISSING}`);
  L.push(`- USDJPY 盘前再跌 ≥1%（日元急升，清单 #19）`);
  L.push(up ? `- 韩国强而 NQ / SMH 不跟，对反弹减分（清单 #6/#8）` : `- 韩国芯片收复跌幅且 SMH 盘前转强`);
  L.push(`- 关键位以收盘判断，盘中扫过不算（清单 #51）`);
  return L;
}

function positionsSection(i: OvernightInput): string[] {
  const L = ["## 8. 模拟盘持仓"];
  if (!i.positions.length) return [...L, "- 模拟盘当前没有持仓（data/journal/paper.json 无未平仓条目）"];
  for (const p of i.positions) {
    const r = i.posQuotes[p.symbol], c = chg(r), sgn = p.direction === "多" ? 1 : -1;
    L.push(`### ${p.symbol}（${p.direction}${p.strategy ? ` · ${p.strategy}` : ""}${p.horizon ? ` · ${p.horizon}` : ""}）`);
    L.push(qline(p.symbol, r, { now: i.now }));
    let entryPct: number | null = null;
    if (r?.ok && p.underlyingAtEntry) {
      entryPct = ((r.price - p.underlyingAtEntry) / p.underlyingAtEntry) * 100;
      L.push(`- 较入场标的价 ${f(p.underlyingAtEntry)}：${sg(entryPct)}% → ${inf(entryPct >= 0 ? "走强" : "走弱")}，${entryPct * sgn >= 0 ? "对持仓有利" : "对持仓不利"}`);
    } else L.push(`- 较入场：${MISSING}，无法判断${INF}`);
    L.push(c ? `- 较前收：${sg(c.pct)}% → ${inf(c.pct >= 0 ? "走强" : "走弱")}` : `- 较前收：${MISSING}，无法判断${INF}`);
    L.push("- 盘前/开盘出场计划：");
    L.push(`  - 硬止损：${p.stop ?? "日志未写硬止损"}；失效条件：${p.invalidation ?? "日志未写"}${p.maxLoss != null ? `；最大亏损 $${f(p.maxLoss)}` : ""}`);
    if (p.horizon === "交易") L.push("  - 交易仓位：触及硬止损按止损离场，不改成投资（清单 #15）");
    else if (p.horizon === "投资") L.push("  - 投资仓位：按失效条件处理，不因隔夜波动被洗出（清单 #15）");
    else L.push("  - 日志未标注交易/投资：进场逻辑和出场逻辑保持一致（清单 #15）");
    if (entryPct != null && entryPct * sgn > 0) L.push(`  - 若是近到期期权且已盈利 → 优先落袋（清单 #24/#10）${INF}`);
  }
  return L;
}
