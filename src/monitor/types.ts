/** Shared shapes between the monitoring modes (premarket writes it, intraday reads it). */
import type { Pack } from "./cards.ts";
import type { BriefEvent } from "./events.ts";
import type { ChartResult } from "../adapters/yahooChart.ts";

export type Lean = "偏多" | "偏空" | "中性";
export type Breadth = "全市场" | "只有科技" | "混合";
/** <outDir()>/<date>/premarket.json — written by `--mode premarket`, read by `--mode intraday` */
export interface PremarketSummary { date: string; generatedAt: string; chain: string | null; quadrant: string | null; breadth: Breadth | null; lean: Lean | null; pack: Pack }
/** open paper position (data/journal/paper.json entries without closedAt), reduced to what the briefs need */
export interface PaperPosition { id: string; symbol: string; direction: "多" | "空"; strategy?: string; stop?: string | null; invalidation?: string | null; underlyingAtEntry?: number | null; maxLoss?: number | null; openedAt?: string; horizon?: string }
export interface BriefBase { now: Date; q: Record<string, ChartResult>; events: BriefEvent[] }
