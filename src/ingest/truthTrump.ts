/**
 * Trump on Truth Social → data/in/truth-trump.json (same normalized shape as data/in/x-trump.json, plus source "truth").
 * Read-only, no login. Order: the official public API (Mastodon-compatible; account 107780257626128497) → the
 * trumpstruth.org RSS mirror. Verified from the box 2026-10-19 10:30 ET: the official API (statuses AND
 * /accounts/lookup) returns a Cloudflare "Just a moment…" 403 to curl; the mirror returns 200 with 100 items.
 * Never posts, likes or replies anywhere.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { htmlText, USER_AGENT } from "./rss.ts";
import type { FeedItem } from "../types.ts";

export const TRUTH_ACCOUNT_ID = "107780257626128497";
export const TRUTH_API = `https://truthsocial.com/api/v1/accounts/${TRUTH_ACCOUNT_ID}/statuses`;
export const TRUTH_MIRROR = "https://www.trumpstruth.org/feed";
export const TRUTH_FILE = "data/in/truth-trump.json";

/** one post, normalized (both platforms) */
export interface TrumpPost { id: string; text: string; created_at: string; url: string; source: "truth" | "x"; repost: boolean; postType?: string; mirrorUrl?: string }
export interface TruthFile { source: "truth"; fetchedAt: string; via: "official" | "mirror" | "none"; errors: string[]; data: TrumpPost[] }

const tag = (b: string, n: string) => b.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, "i"))?.[1];
const cdata = (s?: string) => (s ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
/** strip the mirror's "RT: url" prefix, media links and the quoted block's attribution noise */
export function cleanText(html: string): string {
  return htmlText(html.replace(/<a [^>]*>\s*View (image|video)\s*<\/a>/gi, " ")).replace(/^RT:\s*https?:\/\/\S+\s*/, "").replace(/^RT @ ?\w+:?\s*/, "").replace(/^Quoted Donald J\. Trump\s*/, "").replace(/\s+/g, " ").trim();
}

/** trumpstruth.org RSS: each item carries truth:originalUrl / originalId and archive:postType (original | quote | repost). */
export function parseMirrorFeed(xml: string): TrumpPost[] {
  const out: TrumpPost[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const b = m[1]!, id = cdata(tag(b, "truth:originalId")), url = cdata(tag(b, "truth:originalUrl")), mirror = cdata(tag(b, "link"));
    const pub = Date.parse(cdata(tag(b, "pubDate"))); if (!id || !Number.isFinite(pub)) continue;
    if (cdata(tag(b, "archive:removed")) === "true") continue;
    const postType = cdata(tag(b, "archive:postType")) || "original", desc = cleanText(cdata(tag(b, "description")));
    const title = cdata(tag(b, "title")), media = /^(Image|Video|Quote) post from /i.test(title);
    out.push({ id, text: desc || (media ? title : htmlText(title)), created_at: new Date(pub).toISOString(), url: url || `https://truthsocial.com/@realDonaldTrump/${id}`, source: "truth", repost: postType === "repost", postType, mirrorUrl: mirror || undefined });
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
}
interface Status { id: string; created_at: string; url?: string; content?: string; reblog?: Status | null; media_attachments?: unknown[] }
/** official API (Mastodon statuses) */
export function parseOfficialStatuses(json: unknown): TrumpPost[] {
  if (!Array.isArray(json)) throw new Error("truthsocial: expected an array of statuses");
  return (json as Status[]).map((p) => {
    const text = cleanText((p.reblog?.content ?? p.content ?? "").replace(/<span class="quote-inline">[\s\S]*?<\/span>/g, " "));
    return { id: p.id, text: text || `${p.media_attachments?.length ? "Image" : "Media"} post from Truth Social`, created_at: new Date(p.created_at).toISOString(), url: p.url ?? `https://truthsocial.com/@realDonaldTrump/${p.id}`, source: "truth" as const, repost: !!p.reblog, postType: p.reblog ? "repost" : "original" };
  });
}

/** HTTP validators for a conditional request (sent as If-None-Match / If-Modified-Since) */
export interface Validators { etag?: string; lastModified?: string }
export interface FetchResponse { status: number; body: string; etag?: string; lastModified?: string }
export type Fetcher = (url: string, timeoutMs: number, opts?: Validators) => Promise<FetchResponse>;
/** per-URL validators + the posts last written (fastPoll: data/run/truth-http-cache.json + data/in/truth-trump.json) */
/** fetchTruth result: the file body + (cache only, 200 only) the validators to persist once the file is written */
export type TruthFetch = TruthFile & { validators?: { url: string; v: Validators } };
export interface TruthHttpCache { get(url: string): Validators | undefined; set(url: string, v: Validators): void; previous?: () => TrumpPost[] }

const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
/** curl argv (no shell): honest UA, hard timeout, response headers dumped to headerFile, optional conditional headers */
export function curlArgs(url: string, timeoutMs: number, headerFile: string, opts?: Validators): string[] {
  const a = ["-s", "-L", "-A", USER_AGENT, "-H", "Accept: application/json, application/rss+xml, */*", "--max-time", String(Math.ceil(timeoutMs / 1000)), "-D", headerFile, "-w", "\n%{http_code}"];
  if (opts?.etag) a.push("-H", `If-None-Match: ${oneLine(opts.etag)}`);
  if (opts?.lastModified) a.push("-H", `If-Modified-Since: ${oneLine(opts.lastModified)}`);
  a.push(url);
  return a;
}
/** ETag / Last-Modified of the LAST header block (-L dumps one block per redirect hop) */
export function parseHeaderDump(text: string): Validators {
  const blocks = text.split(/\r?\n\r?\n/).filter((b) => /^HTTP\//.test(b.trim()));
  const out: Validators = {};
  for (const l of (blocks.at(-1) ?? "").split(/\r?\n/)) {
    const m = l.match(/^([A-Za-z-]+):\s*(.*?)\s*$/); if (!m || !m[2]) continue;
    const k = m[1]!.toLowerCase();
    if (k === "etag") out.etag = m[2]; else if (k === "last-modified") out.lastModified = m[2];
  }
  return out;
}
/** curl (Cloudflare treats Node fetch worse than curl); honest UA, hard timeout, conditional when validators are given */
export const curlFetch: Fetcher = (url, timeoutMs, opts) => new Promise((res, rej) => {
  const dir = mkdtempSync(join(tmpdir(), "alpha-curl-")), hdr = join(dir, "headers");
  execFile("curl", curlArgs(url, timeoutMs, hdr, opts), { maxBuffer: 16e6 }, (err, out) => {
    let v: Validators = {};
    try { v = parseHeaderDump(readFileSync(hdr, "utf8")); } catch { /* no headers (curl failed) */ }
    rmSync(dir, { recursive: true, force: true });
    if (err) return rej(err);
    const i = out.lastIndexOf("\n");
    res({ status: Number(out.slice(i + 1)), body: out.slice(0, i), ...v });
  });
});

/**
 * official API first, mirror fallback; never throws — failures land in `errors` with via "none".
 * skipOfficial: go straight to the mirror (the fast tick skips the official API for 30 min after a 403).
 * cache: conditional requests; a 304 returns cache.previous() (the last written posts). A 304 with no previous posts
 * is recorded as "<name>: 304 without cached data" and retried once unconditionally. Without cache: unconditional.
 * fetchTruth NEVER calls cache.set: the new ETag/Last-Modified of a 200 come back in `validators`, and the caller
 * (runTrumpFetch) persists them only AFTER truth-trump.json was written — a kill in between must not let a later
 * conditional request 304 away posts that never reached the file.
 */
export async function fetchTruth(opts: { fetcher?: Fetcher; timeoutMs?: number; now?: Date; skipOfficial?: boolean; cache?: TruthHttpCache } = {}): Promise<TruthFetch> {
  const f = opts.fetcher ?? curlFetch, t = opts.timeoutMs ?? 15_000, errors: string[] = [], fetchedAt = (opts.now ?? new Date()).toISOString(), c = opts.cache;
  let validators: TruthFetch["validators"];
  const one = async (name: "official" | "mirror", url: string, parse: (body: string) => TrumpPost[], empty: string, httpErr: (r: FetchResponse) => string): Promise<TrumpPost[] | null> => {
    try {
      const v = c?.get(url), cond = v && (v.etag || v.lastModified) ? v : undefined;
      let r = cond ? await f(url, t, cond) : await f(url, t);
      if (r.status === 304) {
        const prev = c?.previous?.() ?? [];
        if (prev.length) return prev;
        errors.push(`${name}: 304 without cached data`);
        r = await f(url, t);
      }
      if (r.status === 200) {
        const data = parse(r.body);
        if (data.length) { if (c && (r.etag || r.lastModified)) validators = { url, v: { ...(r.etag ? { etag: r.etag } : {}), ...(r.lastModified ? { lastModified: r.lastModified } : {}) } }; return data; }
        errors.push(empty);
      } else errors.push(httpErr(r));
    } catch (e) { errors.push(`${name}: ${(e as Error).message.split("\n")[0]}`); }
    return null;
  };
  if (opts.skipOfficial) errors.push("official: skipped (recent 403)");
  else {
    const data = await one("official", TRUTH_API, (b) => parseOfficialStatuses(JSON.parse(b)), "official: 0 statuses", (r) => `official: HTTP ${r.status}${/Just a moment/.test(r.body) ? " (Cloudflare challenge)" : ""}`);
    if (data) return { source: "truth", fetchedAt, via: "official", errors, data, ...(validators ? { validators } : {}) };
  }
  const data = await one("mirror", TRUTH_MIRROR, parseMirrorFeed, "mirror: 0 items", (r) => `mirror: HTTP ${r.status}`);
  if (data) return { source: "truth", fetchedAt, via: "mirror", errors, data, ...(validators ? { validators } : {}) };
  return { source: "truth", fetchedAt, via: "none", errors, data: [] };
}

/** FeedItems for the store (sourceId trump_truth). Reposts keep the "RT: url" summary prefix that trump.ts isRepost reads. */
export function truthItems(f: Pick<TruthFile, "data">, sourceId = "trump_truth"): FeedItem[] {
  return f.data.map((p) => ({ sourceId, title: p.text.slice(0, 300), summary: (p.repost ? `RT: ${p.url} ` : "") + p.text.slice(0, 4000), url: p.url, publishedAt: p.created_at, guid: `truth:${p.id}` }));
}

export function readTruthFile(path: string, sourceId = "trump_truth"): { items: FeedItem[]; error?: string; ageMin?: number; via?: string } {
  if (!existsSync(path)) return { items: [], error: `${path} missing (npm run trump has not run)` };
  try {
    const f = JSON.parse(readFileSync(path, "utf8")) as TruthFile;
    if (!Array.isArray(f.data)) throw new Error("truth-trump.json: no data array");
    return { items: truthItems(f, sourceId), ageMin: Math.round((Date.now() - statSync(path).mtimeMs) / 60000), via: f.via };
  } catch (e) { return { items: [], error: (e as Error).message }; }
}
