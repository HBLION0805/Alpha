/**
 * Intraday brief (10:30 / 15:30 ET). PURE: (IntradayInput) → Chinese markdown. No fetch, no fs.
 * Every number comes from i.q (Yahoo chart results; CLI fetches intraday {range:"1d", interval:"5m"}, regular session only).
 * Missing data → 数据缺失 and dependent judgments say 数据缺失，无法判断. Every judgment is tagged （推断）. Never places orders.
 */
import type { ChartResult } from "../adapters/yahooChart.ts";
import { MISSING, INF, chg, qline, src, etStamp } from "./fmt.ts";
import type { BriefBase, PremarketSummary } from "./types.ts";
import { OFFENSE, DEFENSE, sessionBars, openingRange, vwap, gapFill, tone, cardStatus, cardsOf, n, sp } from "./intradayLogic.ts";
import { closeSections } from "./intradayClose.ts";
import { outPath } from "../storage/paths.ts";

export { OFFENSE, DEFENSE, etParts, sessionBars, openingRange, vwap, gapFill, tone, cardStatus, closeQuality, roundLevels, cardsOf } from "./intradayLogic.ts";
export type { CardStatusCard, CardState, CloseQuality, Gap, ToneLabel, Dominance } from "./intradayLogic.ts";

export const INTRADAY_SYMBOLS = ["SPY", "QQQ", "DIA", "IWM", "RSP", "SMH", "XLK", "XLE", "XLF", "XLU", "XLV", "XLP", "XLY", "XLI", "ITB",
  "^VIX", "^GSPC", "TLT", "^KS11", "005930.KS", "000660.KS", "NQ=F", "ES=F"];
export interface IntradayInput extends BriefBase { slot: "1030" | "1530"; date: string; premarket: PremarketSummary | null /* null when today's premarket.json is missing */ }

const NOJUDGE = `${MISSING}，无法判断`;
const LABEL: Record<string, string> = { SPY: "SPY 标普500", QQQ: "QQQ 纳指100", DIA: "DIA 道指", IWM: "IWM 罗素2000", RSP: "RSP 等权标普",
  SMH: "SMH 半导体", XLK: "XLK 科技", XLE: "XLE 能源", XLF: "XLF 金融", XLU: "XLU 公用事业", XLV: "XLV 医疗", XLP: "XLP 必需消费",
  XLY: "XLY 可选消费", XLI: "XLI 工业", ITB: "ITB 住宅建筑", "^VIX": "VIX", "^GSPC": "标普500 指数", TLT: "TLT 长债", "^KS11": "KOSPI",
  "005930.KS": "三星电子", "000660.KS": "SK 海力士", "NQ=F": "NQ 期货", "ES=F": "ES 期货" };
export const label = (s: string) => LABEL[s] ?? s;
export const pctOf = (q: Record<string, ChartResult>, s: string) => chg(q[s])?.pct ?? null;

export interface Ctx { i: IntradayInput; ql: (s: string, extra?: string) => string; pct: (s: string) => number | null }
const ctxOf = (i: IntradayInput): Ctx => ({
  i, pct: (s) => pctOf(i.q, s),
  ql: (s, extra = "") => qline(label(s), i.q[s], { now: i.now }) + extra,
});

function indices(c: Ctx): string[] {
  const syms = ["SPY", "QQQ", "DIA", "IWM", "RSP"], spy = c.pct("SPY");
  const have = syms.filter((s) => c.pct(s) != null).sort((a, b) => c.pct(b)! - c.pct(a)!);
  const L = ["## 1. 指数相对强弱（按较前收涨跌排序；清单 #52、推荐包规则 §2）", ""];
  have.forEach((s, k) => L.push(c.ql(s, ` · 第 ${k + 1} · 相对 SPY ${spy == null ? MISSING : sp(c.pct(s)! - spy) + " pp"}`)));
  for (const s of syms) if (c.pct(s) == null) L.push(c.ql(s));
  const rsp = c.pct("RSP"), qqq = c.pct("QQQ"), iwm = c.pct("IWM");
  if (spy == null || rsp == null || qqq == null || iwm == null) L.push(`- 广度：${NOJUDGE}`);
  else if (qqq - spy > 0.3 && rsp < spy && iwm < spy) L.push(`- 广度：只有科技/大票在动，等权与小盘落后，不当成全面风险偏好回升${INF}`);
  else if (rsp >= spy - 0.1 && iwm >= spy - 0.1) L.push(`- 广度：等权与小盘不落后，偏全市场在动${INF}`);
  else L.push(`- 广度：分化/混合，结构性行情${INF}`);
  return L;
}

function sectors(c: Ctx): string[] {
  const L = ["## 2. 板块与进攻/防守（推荐包规则 §2）", ""];
  for (const s of ["SMH", "XLK", "XLY", "XLF", "XLI", "ITB", "XLE", "XLU", "XLV", "XLP"]) L.push(c.ql(s));
  const t = tone(c.i.q);
  L.push("", t ? `- 进攻组（${OFFENSE.join("/")}）均值 ${sp(t.offense)}%，防守组（${DEFENSE.join("/")}）均值 ${sp(t.defense)}%，差 ${sp(t.diff)} pp → ${t.label}${INF}`
    : `- 进攻/防守：${NOJUDGE}（每组至少需要 2 个有效报价）`);
  const pm = c.i.premarket;
  if (!pm) { L.push(`- 对照盘前：今天没有盘前 summary（${outPath(c.i.date, "premarket.json")}），无法对照`); return L; }
  L.push(`- 盘前判断：倾向 ${pm.lean ?? MISSING} · 广度 ${pm.breadth ?? MISSING} · 链条 ${pm.chain ?? MISSING}（盘前 ${etStamp(pm.generatedAt)}）`);
  if (!t || !pm.lean) L.push(`- 盘前 vs 盘中：${NOJUDGE}`);
  else {
    const agree = (pm.lean === "偏多" && t.label === "偏进攻") || (pm.lean === "偏空" && t.label === "偏防守");
    const clash = (pm.lean === "偏多" && t.label === "偏防守") || (pm.lean === "偏空" && t.label === "偏进攻");
    L.push(`- 盘前 vs 盘中：${agree ? "盘中板块与盘前倾向一致" : clash ? "盘中板块与盘前倾向相反，盘前判断需要降权" : "盘前倾向与盘中板块没有明确对应，先观察"}${INF}`);
  }
  if (pm.breadth === "只有科技" && t && t.label === "偏进攻") L.push(`- 盘前广度为「只有科技」，进攻组走强也先看是否只是 SMH/XLK 在拉${INF}`);
  return L;
}

function orVwapGap(c: Ctx): string[] {
  const L = ["## 3. 开盘区间 / VWAP / 缺口（SPY、QQQ）", ""];
  for (const s of ["SPY", "QQQ"]) {
    const r = c.i.q[s], bars = sessionBars(r, c.i.date);
    L.push(c.ql(s));
    if (!r?.ok || !bars.length) { L.push(`  - 盘中 5 分钟线：${MISSING}，开盘区间/VWAP/缺口${NOJUDGE}`); continue; }
    const p = r.price, or = openingRange(bars), vw = vwap(bars), g = gapFill(r, bars);
    L.push(or ? `  - 开盘 30 分钟区间：${n(or.low)}–${n(or.high)} → 现价${p > or.high ? "站上区间上沿，多头占先" : p < or.low ? "跌破区间下沿，空头占先" : "仍在区间内，方向未定"}${INF}`
      : `  - 开盘 30 分钟区间：${MISSING}（不足 30 分钟的 5 分钟线）`);
    L.push(vw != null ? `  - VWAP ${n(vw)} → 现价${p >= vw ? "在 VWAP 上方，日内买方均价占优" : "在 VWAP 下方，日内卖方均价占优"}${INF}`
      : `  - VWAP：${MISSING}（成交量为 0），无法判断`);
    L.push(g ? `  - 缺口：开 ${n(g.open)} vs 前收 ${n(g.prevClose)}（${sp(g.gapPct)}%，${g.dir === "平" ? "平开" : "跳空" + g.dir}）→ ${g.dir === "平" ? "无缺口" : g.filled ? "已回补" : "未回补"}${g.dir !== "平" ? (g.filled ? "，跳空方向没守住" : "，跳空方向暂时守住") + INF : ""}`
      : `  - 缺口：${NOJUDGE}`);
  }
  return L;
}

function vixSpx(c: Ctx): string[] {
  const L = ["## 4. VIX vs 标普（清单 #48、推荐包规则 §4）", "", c.ql("^VIX"), c.ql("^GSPC")];
  const v = c.i.q["^VIX"], vp = c.pct("^VIX"), sx = c.pct("^GSPC");
  if (v?.ok) L.push(`- 水平：VIX ${n(v.price)} ${v.price >= 20 ? "在 20 以上，预期波动较大、资金偏避险" : "在 20 以下，盘面偏平静、资金更愿意承担风险"}${INF}`);
  if (vp == null || sx == null) { L.push(`- 方向：${NOJUDGE}`); return L; }
  if (sx > 0 && vp > 0) L.push(`- 方向：标普在涨、VIX 也在走高 → 要留意避险情绪是不是在加重${INF}`);
  else if (sx > 0 && vp <= -5) L.push(`- 方向：标普在反弹、VIX 却迅速降下来（${sp(vp)}%）→ 对这波反弹要多留一个心眼${INF}`);
  else if (sx < 0 && vp > 0) L.push(`- 方向：标普跌、VIX 升，常规反向，避险在升温${INF}`);
  else L.push(`- 方向：VIX 与标普常规反向，没有同向警示${INF}`);
  L.push("- 涨跌都结合指数本身看，不单独把 VIX 当方向。");
  return L;
}

function tltMagnet(c: Ctx): string[] {
  const L = ["## 5. TLT 资金吸铁石（清单 #50、推荐包规则 §5）", "", c.ql("TLT")];
  const t = c.pct("TLT"), s = c.pct("SPY");
  if (t == null || s == null) L.push(`- 判断：${NOJUDGE}`);
  else if (t >= 0.5 && s <= 0) L.push(`- TLT ${sp(t)}% 而 SPY ${sp(s)}% → 资金可能被 TLT 吸走，股市买盘偏少${INF}`);
  else L.push(`- TLT ${sp(t)}%、SPY ${sp(s)}% → 未见 TLT 吸走股市资金的迹象${INF}`);
  return L;
}

function korea(c: Ctx): string[] {
  const L = ["## 6. 韩国芯片 → SMH 传导（推荐包规则 §6）", "", ...["^KS11", "005930.KS", "000660.KS", "SMH", "NQ=F", "ES=F"].map((s) => c.ql(s))];
  const ks = ["005930.KS", "000660.KS"].map(c.pct).filter((x): x is number => x != null), smh = c.pct("SMH");
  if (!ks.length || smh == null) { L.push(`- 传导：${NOJUDGE}`); return L; }
  const k = ks.reduce((a, b) => a + b, 0) / ks.length, kt = `韩国芯片今日收盘均值 ${sp(k)}%、SMH ${sp(smh)}%`;
  if (k >= 1) L.push(`- ${kt} → ${smh >= 0 ? "韩国买盘延续到美股半导体" : "未延续：韩国强而 SMH 不跟，对反弹减分"}${INF}`);
  else if (k <= -1) L.push(`- ${kt} → ${smh <= 0 ? "韩国卖压延续到美股半导体" : "未延续：韩国卖压没有传到 SMH"}${INF}`);
  else L.push(`- ${kt} → 韩国芯片波动不大，传导不明显${INF}`);
  return L;
}

function cardLines(c: Ctx): string[] {
  const L = ["## 7. 卡片状态（盘前推荐包；只是计划，不自动下单）", ""], cs = cardsOf(c.i.premarket);
  if (typeof cs === "string") return [...L, `- ${cs.replace("<date>", c.i.date)}`];
  for (const k of cs) {
    const r = c.i.q[k.symbol], st = cardStatus(k, sessionBars(r, c.i.date), r?.ok ? r.price : null);
    const plan = `${k.symbol} ${k.direction} ${k.horizon} · 入场 ${n(k.entry[0])}–${n(k.entry[1])} · 止损 ${k.stop == null ? MISSING : n(k.stop)} · 目标 ${n(k.t1)}/${n(k.t2)}`;
    L.push(st.state === "数据缺失" ? `- ${plan}：${NOJUDGE} · ${src(r, c.i.now)}`
      : `- ${plan}：${st.state}${st.t1Hit ? "，已到达目标1" : ""}${INF} · 现价 ${n(r?.ok ? r.price : 0)} · ${src(r, c.i.now)}`);
  }
  return L;
}

export function buildIntraday(i: IntradayInput): string {
  const c = ctxOf(i), title = i.slot === "1030" ? "盘中简报 10:30" : "盘中简报 15:30（收盘前）";
  const parts = [indices(c), sectors(c), orVwapGap(c), vixSpx(c), tltMagnet(c), korea(c), cardLines(c)];
  if (i.slot === "1530") parts.push(...closeSections(c));
  const head = [`# ${title}（${etStamp(i.now.toISOString())} 生成）`, "", "数据：Yahoo chart API（v8，带 UA）；所有判断标注（推断）；不自动下单。"];
  return [head, ...parts].map((p) => p.join("\n")).join("\n\n") + "\n";
}
