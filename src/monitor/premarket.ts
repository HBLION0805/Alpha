/**
 * PREMARKET brief (08:25 ET) + recommendation pack. PURE: no fetch, no fs — every number comes from i.q.
 * Order follows 推荐包规则: 六项+确认器 → 象限/链条 → 广度 → 韩国/BTC → TLT 吸铁石 → 日历门 → 推荐包.
 */
import type { ChartResult } from "../adapters/yahooChart.ts";
import { buildPack, renderPack, isMonday } from "./cards.ts";
import { etStamp, INF, MISSING, qline, src } from "./fmt.ts";
import type { Breadth, Lean, PremarketSummary } from "./types.ts";
import { breadth, chainKey, koreaBtc, pct, quadrant, tltMagnet, vixState, type PremarketInput, type Quadrant } from "./premarketLogic.ts";
import { premarketCandidates } from "./premarketCards.ts";

export { quadrant, breadth, type PremarketInput, type Tactical, type Quadrant } from "./premarketLogic.ts";
export { premarketCandidates } from "./premarketCards.ts";

export const PREMARKET_SYMBOLS = ["GC=F", "CL=F", "DX-Y.NYB", "^TNX", "^TYX", "2YY=F", "TLT", "ES=F", "NQ=F", "YM=F", "RTY=F", "BTC-USD", "HYG", "^VIX",
  "JPY=X", "CNY=X", "KRW=X", "^KS11", "005930.KS", "000660.KS", "SPY", "QQQ", "DIA", "IWM", "RSP", "SMH", "XLK"];

const NO_JUDGE = `${MISSING}，无法判断${INF}`;
const f2 = (x: number) => (x >= 0 ? "+" : "") + x.toFixed(2);
const arrowOf = (r: ChartResult | undefined) => { const p = pct(r); return p == null ? "" : p > 0 ? " ↑" : p < 0 ? " ↓" : " →"; };
const POLICY_RE = /FOMC|美联储|联储|Fed|议息|利率决议|央行|BOJ|日银|日本银行|政策|听证|Powell|鲍威尔|关税|财政|平准基金|组阁/i;

/** ③+全市场 → 偏多; ①/② → 偏空; else 中性; null when the quadrant itself is missing */
export function premarketLean(quad: Quadrant, br: Breadth | null): Lean | null {
  if (!quad.label) return null;
  const k = chainKey(quad.chain);
  return k === "3" && br === "全市场" ? "偏多" : k === "1" || k === "2" ? "偏空" : "中性";
}

function sixAndConfirmers(i: PremarketInput): string[] {
  const q = i.q, o = { now: i.now }, L = (label: string, sym: string, digits = 2, unit = "") => qline(`${label}${arrowOf(q[sym])}`, q[sym], { ...o, digits, unit });
  const t10 = q["^TNX"], t2 = q["2YY=F"];
  const s2s10 = t10?.ok && t2?.ok ? `${f2(t10.price - t2.price)} 个百分点（10Y ^TNX − 2Y CME 2YY 期货）· ${src(t10, i.now)}；${src(t2, i.now)}`
    : `${MISSING} · ${src(t10, i.now)}；${src(t2, i.now)}`;
  const v = vixState(q);
  const vixJ = v.level == null ? NO_JUDGE : `VIX ${v.above20 ? "在 20 以上，预期波动偏大、资金偏避险" : "在 20 以下，盘面偏平静"}；较前收 ${v.dir ?? MISSING}${v.div ? "；期货涨而 VIX 也涨，留意避险情绪加重" : ""}（清单 #48）${INF}`;
  return [
    "## 1. 六项（金 / 油 / 汇 / 债 / 股 / 币）", "",
    L("金 GC=F", "GC=F"), L("油 CL=F", "CL=F"), L("美元 DXY（DX-Y.NYB）", "DX-Y.NYB", 3),
    L("10Y 美债收益率 ^TNX", "^TNX", 3, "%"), L("30Y 美债收益率 ^TYX", "^TYX", 3, "%"),
    L("TLT（只当价格和资金流向的镜子）", "TLT"),
    L("标普期货 ES=F", "ES=F"), L("纳指期货 NQ=F", "NQ=F"), L("道指期货 YM=F", "YM=F"), L("罗素期货 RTY=F", "RTY=F"),
    L("BTC-USD", "BTC-USD"), "",
    "## 2. 确认器", "",
    L("HYG（信用）", "HYG"), L("VIX ^VIX", "^VIX"), `- VIX 对照 20：${vixJ}`,
    L("美元兑日元 JPY=X", "JPY=X", 3), L("美元兑人民币 CNY=X", "CNY=X", 4),
    L("2Y 收益率（CME 2YY 期货 2YY=F）", "2YY=F", 3, "%"), `- 2s10s：${s2s10}`, "",
  ];
}

function quadSection(quad: Quadrant): string[] {
  const L = ["## 3. 象限与传导链（推断）", ""];
  if (!quad.label) return [...L, `- 象限：${NO_JUDGE}（需要 ^TNX 与 DXY 的前收对比）`, ""];
  L.push(`- 象限：${quad.label}（10Y 变动 ±0.02 / 美元 ±0.10% 为阈值）${INF}`);
  L.push(quad.chain ? `- 链条：${quad.chain}（推荐包规则 §1，清单 #31/#32/#34）${INF}` : `- 链条：${NO_JUDGE}（确认链条所需的油 / 2Y / HYG / 金缺失）`);
  L.push(quad.chain ? `- 今天市场在交易哪条链：${quad.chain}；先定性再选方向，同一数据可能是降息利好也可能是衰退利空（清单 #3）${INF}` : `- 今天市场在交易哪条链：${NO_JUDGE}`);
  return [...L, ""];
}

function breadthSection(i: PremarketInput, br: Breadth | null): string[] {
  const q = i.q, nq = pct(q["NQ=F"]), rty = pct(q["RTY=F"]);
  const L = ["## 4. 广度：全市场还是只有科技（清单 #52，推荐包规则 §2）（推断）", ""];
  for (const s of ["SMH", "XLK", "RSP", "IWM", "DIA"]) L.push(qline(s + arrowOf(q[s]), q[s], { now: i.now }));
  L.push(`- NQ − RTY 涨跌幅差：${nq != null && rty != null ? f2(nq - rty) + " 个百分点" : MISSING}`);
  const txt: Record<Breadth, string> = { 只有科技: "只有科技在动，不下「全面风险偏好回升」结论，也不把相对抗跌的指数当避险", 全市场: "四个股指期货同向、差距不大，整个市场在动", 混合: "指数之间方向或幅度不一致，结构分化" };
  L.push(`- 判断：${br ? `${br}：${txt[br]}${INF}` : NO_JUDGE}`, "");
  return L;
}

function koreaSection(i: PremarketInput): string[] {
  const q = i.q, k = koreaBtc(q), d = (x: number | null) => (x == null ? MISSING : x > 0 ? "上涨" : x < 0 ? "下跌" : "持平");
  const L = ["## 5. 韩国 / BTC 隔夜对照（推荐包规则 §6，清单 #8/#38）", ""];
  for (const [label, s] of [["KOSPI ^KS11", "^KS11"], ["三星电子 005930.KS", "005930.KS"], ["SK 海力士 000660.KS", "000660.KS"], ["美元兑韩元 KRW=X", "KRW=X"]] as const)
    L.push(qline(label + arrowOf(q[s]), q[s], { now: i.now }));
  L.push(`- 韩国整体 ${d(k.kr)} vs NQ/SMH ${d(k.us)}：${k.agree == null ? NO_JUDGE : k.agree ? `方向一致，隔夜情绪有延续${INF}` : `方向背离，对反弹减分（清单 #6）${INF}`}`);
  L.push(`- BTC 对照 ES：${k.btcLag == null ? NO_JUDGE : k.btcLag ? `期货涨而 BTC 不跟，对这波反弹多留一个心眼（清单 #6）${INF}` : `BTC 没有明显掉队${INF}`}`, "");
  return L;
}

function tltSection(i: PremarketInput): string[] {
  const m = tltMagnet(i.q);
  return ["## 6. TLT 吸铁石（清单 #49/#50，推荐包规则 §5）", "",
    `- ${m == null ? NO_JUDGE : m ? `期货在涨但 TLT 横着/上涨、BTC 不跟：这波买盘偏薄，等开盘后第一波涨幅能否守住、回踩有没有量接住${INF}` : `未出现「期货涨 + TLT 吸金 + BTC 不跟」组合${INF}`}`, ""];
}

function calendarSection(i: PremarketInput, quad: Quadrant): string[] {
  const L = ["## 7. 日历门（推荐包规则 §3）", ""], ev = i.events.filter((e) => e.date === i.date);
  if (isMonday(i.date)) L.push(`- 今天是周一：周一以看盘为主，不新开隔夜或事件对冲（清单 #11/#28/#39）${INF}`);
  if (!ev.length) L.push(`- ${i.date} 事件清单里没有列出事件（只用本地日历文件，不臆造）`);
  for (const e of ev) {
    const policy = POLICY_RE.test(e.title);
    L.push(`- ${e.timeEt} ET ${e.title}（来源：${e.source}）`,
      `  - 哪个意外最伤：与当前链条（${quad.chain ?? MISSING}）方向相反的结果最伤${INF}`,
      `  - 事前还是等落地：${policy ? "政策类，默认等落地" : "数据类，事前不加新方向仓，公布后再按确认条件动"}${INF}`,
      `  - 落地后：10Y 与美元沿原链条方向延续为确认，反向收回为失效${INF}`);
  }
  return [...L, ""];
}

export function buildPremarket(i: PremarketInput): { md: string; summary: PremarketSummary } {
  const quad = quadrant(i.q), br = breadth(i.q);
  const candidates = premarketCandidates(i, quad, br);
  const pack = buildPack({ date: i.date, equity: i.equity, candidates, longBookUsd: i.longBookUsd, openedTodayUsd: i.openedTodayUsd });
  const md = [
    `# 盘前简报 ${i.date}（${etStamp(i.now.toISOString())} 生成）`, "",
    "数据：Yahoo chart API（v8，带 UA）；所有判断标注（推断）；不自动下单。", "",
    ...sixAndConfirmers(i), ...quadSection(quad), ...breadthSection(i, br), ...koreaSection(i), ...tltSection(i), ...calendarSection(i, quad),
    renderPack(pack, i.equity),
  ].join("\n");
  return { md, summary: { date: i.date, generatedAt: i.now.toISOString(), chain: quad.chain, quadrant: quad.label, breadth: br, lean: premarketLean(quad, br), pack } };
}
