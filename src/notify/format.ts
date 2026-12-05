/**
 * One alerts.jsonl row → Telegram plain-text message chunks. Any field may be missing or malformed: it is shown as
 * 数据缺失, never guessed. Times are America/New_York regardless of the box TZ.
 */
export const MISSING = "数据缺失";
export const CHUNK_MAX = 4000; // Telegram hard limit is 4096

const ET_PARTS = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
function etParts(d: Date): Record<string, string> {
  const o: Record<string, string> = {};
  for (const p of ET_PARTS.formatToParts(d)) o[p.type] = p.value;
  return o;
}
/** "MM-DD HH:mm ET", or 数据缺失 for anything that is not a parseable time */
export function etShort(v: unknown): string {
  if (typeof v !== "string" && typeof v !== "number") return MISSING;
  const d = new Date(v);
  if (!Number.isFinite(d.getTime())) return MISSING;
  const p = etParts(d);
  return `${p.month}-${p.day} ${p.hour}:${p.minute} ET`;
}
export function etFull(d: Date): string {
  const p = etParts(d);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const strList = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim()) : undefined);
const list = (v: unknown): string => { const a = strList(v); return a === undefined ? MISSING : a.length ? a.join("、") : "无"; };

export function formatLines(row: unknown): string[] {
  const r = (row && typeof row === "object" && !Array.isArray(row) ? row : {}) as Record<string, unknown>;
  const headline = str(r.headline);
  const score = typeof r.score === "number" && Number.isFinite(r.score) ? String(r.score) : MISSING;
  const sources = strList(r.sources);
  const L = [
    `🚨 Alpha 警报${r.escalation === true ? "（⬆️ 升级）" : ""}`,
    `分数 ${score}（规则打分）`,
    headline ?? MISSING,
    `主题（推断）：${list(r.topics)}`,
    `关注（推断）：${list(r.watch)}`,
    `来源（${sources ? sources.length : MISSING}）：${sources ? (sources.length ? sources.join("、") : "无") : MISSING}`,
    `首见 ${etShort(r.firstSeen)} · 最近 ${etShort(r.lastSeen)} · 写入 ${etShort(r.at)}`,
  ];
  const quote = str(r.quote), note = str(r.note);
  if (quote) L.push(`原文：“${quote}”`);
  if (note) L.push(`注：${note}`);
  if (!Array.isArray(r.links)) L.push(`链接：${MISSING}`);
  else if (!r.links.length) L.push("链接：无");
  else {
    L.push("链接：");
    for (const x of r.links as unknown[]) {
      const l = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
      const src = str(l.source) ?? MISSING, title = str(l.title), url = str(l.url) ?? MISSING;
      L.push(title && title !== headline ? `- ${src}｜${title}: ${url}` : `- ${src}: ${url}`);
    }
  }
  return L;
}

/** cut s into pieces of at most `max` UTF-16 units without splitting a surrogate pair */
export function hardSplit(s: string, max: number): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    let end = Math.min(i + max, s.length);
    if (end < s.length && end > i + 1) { const c = s.charCodeAt(end - 1); if (c >= 0xd800 && c <= 0xdbff) end--; }
    out.push(s.slice(i, end)); i = end;
  }
  return out;
}

/** pack lines into chunks of at most `max` chars, breaking at line boundaries; overlong lines are hard-split */
export function packLines(lines: string[], max: number): string[] {
  const chunks: string[] = [];
  let cur: string | null = null;
  for (const line of lines.flatMap((l) => l.split("\n"))) {
    for (const piece of line.length > max ? hardSplit(line, max) : [line]) {
      if (cur === null) cur = piece;
      else if (cur.length + 1 + piece.length <= max) cur += "\n" + piece;
      else { chunks.push(cur); cur = piece; }
    }
  }
  if (cur !== null) chunks.push(cur);
  return chunks;
}

/** split text into ≤ max-char chunks; when more than one, each gets an "(i/n) " prefix (counted in the limit) */
export function splitMessage(lines: string[], max = CHUNK_MAX): string[] {
  let chunks = packLines(lines, max);
  if (chunks.length <= 1) return chunks;
  for (let n = chunks.length; ;) {
    chunks = packLines(lines, max - `(${n}/${n}) `.length);
    if (chunks.length <= n) { n = chunks.length; return chunks.map((c, i) => `(${i + 1}/${n}) ${c}`); }
    n = chunks.length;
  }
}

export function formatAlert(row: unknown, opts: { max?: number } = {}): string[] {
  return splitMessage(formatLines(row), opts.max ?? CHUNK_MAX);
}

export function formatTest(now: Date = new Date()): string {
  return `Alpha 测试消息 · ${etFull(now)} ET · box 通知器连通性测试（不是警报）`;
}
