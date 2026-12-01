/**
 * 15:30 ET-only sections of the intraday brief: 收盘质量, 收盘关键位, 今晚/明日事件, 隔夜持有资格. PURE (no fetch, no fs).
 */
import { MISSING, INF, hi, lo, etStamp } from "./fmt.ts";
import { dow, nextTradingDay } from "../macro/nyse.ts";
import type { BriefEvent } from "./events.ts";
import type { Ctx } from "./intraday.ts";
import { sessionBars, closeQuality, roundLevels, cardStatus, cardsOf, n, type CardStatusCard } from "./intradayLogic.ts";

const NOJUDGE = `${MISSING}，无法判断`;
const int = (x: number) => Math.round(x).toLocaleString("en-US");

function quality(c: Ctx): string[] {
  const asOf = c.i.q.SPY?.ok ? etStamp(c.i.q.SPY.at).slice(11) : "15:30";
  const L = [`## 8. 收盘质量（SPY / QQQ / IWM；数据截至 ${asOf}${asOf < "16:00 ET" ? "，非全日" : ""}）`, ""];
  for (const s of ["SPY", "QQQ", "IWM"]) {
    const r = c.i.q[s], cq = closeQuality(r, sessionBars(r, c.i.date), r?.ok ? r.daily : []);
    L.push(c.ql(s));
    if (!cq) { L.push(`  - 收盘质量：${NOJUDGE}`); continue; }
    L.push(cq.rangePos == null ? `  - 日内区间 ${n(cq.low)}–${n(cq.high)}，区间为 0，位置${NOJUDGE}`
      : `  - 日内区间 ${n(cq.low)}–${n(cq.high)}，现价位于 ${Math.round(cq.rangePos * 100)}% → ${cq.dominance}${INF}`);
    L.push(cq.volRatio != null && cq.avgVol20 != null
      ? `  - 成交量（截至 ${etStamp(r!.ok ? r!.at : "").slice(11)}）：${int(cq.volToday)}，为近 20 日均量 ${int(cq.avgVol20)} 的 ${Math.round(cq.volRatio * 100)}%`
      : `  - 成交量：${MISSING}（日线不足 20 根或无成交量）`);
  }
  return L;
}

const LEVELS: [string, number][] = [["NQ=F", 250], ["^GSPC", 50], ["SPY", 5], ["QQQ", 5]];
function keyLevels(c: Ctx): string[] {
  const L = ["## 9. 收盘关键位（清单 #51、推荐包规则 §7）", "", "- 关键位以收盘为准，盘中扫过先不下结论；整数关口附近挂单、止损和突破单密集。"];
  for (const [s, step] of LEVELS) {
    const r = c.i.q[s];
    L.push(c.ql(s));
    if (!r?.ok) { L.push(`  - 关键位：${NOJUDGE}`); continue; }
    const h20 = hi(r.daily, 20, c.i.date), l20 = lo(r.daily, 20, c.i.date), rl = roundLevels(r.price, step);
    L.push(`  - 20 日高 ${h20 == null ? MISSING : n(h20)} · 20 日低 ${l20 == null ? MISSING : n(l20)} · 昨收 ${r.prevClose == null ? MISSING : n(r.prevClose)}`);
    L.push(`  - 整数关口（步长 ${step}）：下方 ${rl.below.map((x) => n(x, 0)).join(" / ")} · 上方 ${rl.above.map((x) => n(x, 0)).join(" / ")}`);
    L.push(`  - 收盘若守在 ${n(rl.below[0], 0)} 上方，下一目标看 ${n(rl.above[0], 0)}；收在其下方则调低上看概率，但不写成不可能${INF}`);
  }
  return L;
}

/** events after today's close up to (and including) the next trading day */
export function eveningEvents(events: BriefEvent[], date: string): BriefEvent[] {
  const next = nextTradingDay(date);
  return events.filter((e) => (e.date === date && e.timeEt >= "16:00" && e.timeEt !== "—") || (e.date > date && e.date <= next));
}
/** high-impact (not minor) event between today's close and next open; next-day events with unknown time count */
export function eventBeforeOpen(events: BriefEvent[], date: string): BriefEvent | undefined {
  const next = nextTradingDay(date);
  return eveningEvents(events, date).find((e) => !e.minor && (e.date < next || e.timeEt === "—" || e.timeEt < "09:30"));
}

function eventLines(c: Ctx): string[] {
  const L = [`## 10. 今晚 / 明日事件（今天收盘后至下一交易日 ${nextTradingDay(c.i.date)}）`, ""];
  const ev = eveningEvents(c.i.events, c.i.date);
  if (!ev.length) L.push("- 事件清单中没有今晚/明日事件（只列本地清单里有的，不臆造）");
  for (const e of ev) L.push(`- ${e.date} ${e.timeEt} ET：${e.title}${e.minor ? "（次要）" : ""} · 来源 ${e.source}`);
  return L;
}

export function overnightOk(k: CardStatusCard, state: string, price: number | null, monday: boolean, ev: BriefEvent | undefined): { ok: boolean; why: string } {
  if (monday) return { ok: false, why: "周一以看盘为主，不新开隔夜（清单 #11/#12）" };
  if (state === "已失效") return { ok: false, why: "止损已触及，卡片失效" };
  if (state === "等待中") return { ok: false, why: "未触发入场，不持有" };
  if (state !== "已触发" || price == null) return { ok: false, why: NOJUDGE };
  if (k.horizon === "投资") return { ok: true, why: "投资仓看逻辑失效，止损/失效位未触及" };
  const above = k.direction === "多" ? price > k.entry[1] : price < k.entry[0];
  if (!above) return { ok: false, why: "交易仓默认不过夜，且现价未脱离入场区间" };
  if (ev) return { ok: false, why: `交易仓默认不过夜，开盘前有重要事件：${ev.date} ${ev.timeEt} ${ev.title}` };
  return { ok: true, why: "现价已脱离入场区间、止损完好、开盘前无重要事件；仍按硬止损执行" };
}

function holdLines(c: Ctx): string[] {
  const L = ["## 11. 隔夜持有资格（交易仓默认不过夜）", ""], cs = cardsOf(c.i.premarket);
  if (typeof cs === "string") return [...L, `- ${cs.replace("<date>", c.i.date)}`];
  const monday = dow(c.i.date) === 1, ev = eventBeforeOpen(c.i.events, c.i.date);
  for (const k of cs) {
    const r = c.i.q[k.symbol], price = r?.ok ? r.price : null;
    const st = cardStatus(k, sessionBars(r, c.i.date), price), o = overnightOk(k, st.state, price, monday, ev);
    L.push(`- ${k.symbol} ${k.direction} ${k.horizon}（${st.state}）：${o.ok ? "可以" : "不可以"}${INF} — ${o.why}`);
  }
  return L;
}

export const closeSections = (c: Ctx): string[][] => [quality(c), keyLevels(c), eventLines(c), holdLines(c)];
