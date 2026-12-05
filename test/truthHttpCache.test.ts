// Truth Social conditional requests (item 7): honest UA, If-None-Match / If-Modified-Since, 304 → previous posts,
// atomic file cache. Offline: every fetch goes to an injected fake fetcher; curl is never run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { curlArgs, fetchTruth, parseHeaderDump, TRUTH_API, TRUTH_MIRROR, type Fetcher, type TrumpPost, type Validators } from "../src/ingest/truthTrump.ts";
import { USER_AGENT } from "../src/ingest/rss.ts";
import { truthHttpCache } from "../src/cli/fastPoll.ts";
import { runTrumpFetch } from "../src/cli/trump.ts";

const FEED = readFileSync("test/fixtures/trumpstruth-feed-2026-10-19.xml", "utf8");
const tmp = () => mkdtempSync(join(tmpdir(), "alpha-truthcache-"));
const POST: TrumpPost = { id: "1", text: "cached post", created_at: "2026-10-19T10:00:00.000Z", url: "https://truthsocial.com/@realDonaldTrump/1", source: "truth", repost: false };

/** mirror honours validators: same ETag → 304; official always 403 */
function fakeMirror(etag = '"v1"') {
  const calls: { url: string; opts?: Validators }[] = [];
  const f: Fetcher = async (url, _t, opts) => {
    calls.push({ url, ...(opts ? { opts } : {}) });
    if (url === TRUTH_API) return { status: 403, body: "Just a moment..." };
    if (opts?.etag === etag) return { status: 304, body: "" };
    return { status: 200, body: FEED, etag, lastModified: "Mon, 19 Oct 2026 14:30:00 GMT" };
  };
  return { f, calls };
}

test("curlArgs: honest UA (no Chrome), argv array, conditional headers only when given", () => {
  const plain = curlArgs(TRUTH_MIRROR, 10_000, "/tmp/h");
  assert.equal(plain[plain.indexOf("-A") + 1], USER_AGENT);
  assert.ok(!plain.join(" ").includes("Chrome"));
  assert.match(USER_AGENT, /AlphaNews/);
  assert.equal(plain.at(-1), TRUTH_MIRROR);
  assert.deepEqual(plain.slice(plain.indexOf("-D"), plain.indexOf("-D") + 2), ["-D", "/tmp/h"]);
  assert.ok(!plain.some((a) => /^If-/.test(a)));
  const cond = curlArgs(TRUTH_MIRROR, 10_000, "/tmp/h", { etag: '"abc"\r\nX: y', lastModified: "Mon, 19 Oct 2026 14:30:00 GMT" });
  assert.ok(cond.includes('If-None-Match: "abc" X: y'), "CR/LF stripped from validators");
  assert.ok(cond.includes("If-Modified-Since: Mon, 19 Oct 2026 14:30:00 GMT"));
});

test("parseHeaderDump: last block after redirects, case-insensitive", () => {
  const dump = "HTTP/1.1 301 Moved\r\nLocation: x\r\nETag: \"old\"\r\n\r\nHTTP/2 200\r\netag: W/\"new\"\r\nlast-modified: Tue, 20 Oct 2026 01:00:00 GMT\r\n\r\n";
  assert.deepEqual(parseHeaderDump(dump), { etag: 'W/"new"', lastModified: "Tue, 20 Oct 2026 01:00:00 GMT" });
  assert.deepEqual(parseHeaderDump(""), {});
});

test("fetchTruth with cache: 2nd call sends If-None-Match; 304 → previous posts via mirror, no mirror error", async () => {
  const { f, calls } = fakeMirror(), store = new Map<string, Validators>();
  const cache = { get: (u: string) => store.get(u), set: (u: string, v: Validators) => { store.set(u, v); }, previous: () => [POST] };
  const a = await fetchTruth({ fetcher: f, cache });
  assert.equal(a.via, "mirror"); assert.equal(a.data.length, 17);
  assert.equal(store.size, 0, "fetchTruth never saves validators itself");
  assert.deepEqual(a.validators, { url: TRUTH_MIRROR, v: { etag: '"v1"', lastModified: "Mon, 19 Oct 2026 14:30:00 GMT" } });
  store.set(a.validators!.url, a.validators!.v); // what runTrumpFetch does after the file write
  assert.equal(calls[1]!.opts, undefined, "first mirror call unconditional");
  const b = await fetchTruth({ fetcher: f, cache, skipOfficial: true });
  assert.equal(calls.at(-1)!.url, TRUTH_MIRROR);
  assert.equal(calls.at(-1)!.opts?.etag, '"v1"');
  assert.equal(b.via, "mirror"); assert.deepEqual(b.data, [POST]); assert.equal(b.validators, undefined, "304 → nothing new to save");
  assert.deepEqual(b.errors, ["official: skipped (recent 403)"], "only the official note, no mirror error");
});

test("fetchTruth: 304 without previous posts → failure line + one unconditional retry", async () => {
  const { f, calls } = fakeMirror();
  const cache = { get: () => ({ etag: '"v1"' }), set: () => {}, previous: () => [] };
  const r = await fetchTruth({ fetcher: f, cache, skipOfficial: true });
  assert.deepEqual(calls.map((c) => c.opts?.etag ?? null), ['"v1"', null]);
  assert.equal(r.via, "mirror"); assert.equal(r.data.length, 17);
  assert.ok(r.errors.includes("mirror: 304 without cached data"));
  const noPrev = await fetchTruth({ fetcher: async () => ({ status: 304, body: "" }), cache: { get: () => ({ etag: "x" }), set: () => {} }, skipOfficial: true });
  assert.equal(noPrev.via, "none");
  assert.deepEqual(noPrev.errors, ["official: skipped (recent 403)", "mirror: 304 without cached data", "mirror: HTTP 304"]);
});

test("fetchTruth without cache: unconditional (no 3rd argument)", async () => {
  const seen: unknown[] = [];
  await fetchTruth({ fetcher: async (...a) => { seen.push(a.length); return { status: 200, body: FEED, etag: "e" }; }, skipOfficial: true });
  assert.deepEqual(seen, [2]);
});

test("truthHttpCache + runTrumpFetch: atomic file cache, 304 reuses truth-trump.json", async () => {
  const d = tmp(), cachePath = join(d, "run/truth-http-cache.json"), truthPath = join(d, "in/truth-trump.json");
  const o = { truthPath, xPath: join(d, "x.json"), mergedPath: join(d, "merged.json"), skipOfficial: true, cache: truthHttpCache(cachePath, truthPath) };
  const { f, calls } = fakeMirror();
  const first = await runTrumpFetch({ ...o, fetcher: f });
  assert.equal(first.truth.data.length, 17);
  assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), { [TRUTH_MIRROR]: { etag: '"v1"', lastModified: "Mon, 19 Oct 2026 14:30:00 GMT" } });
  assert.deepEqual(readdirSync(join(d, "run")), ["truth-http-cache.json"], "atomic write leaves no tmp");
  const second = await runTrumpFetch({ ...o, fetcher: f });
  assert.equal(calls.at(-1)!.opts?.etag, '"v1"');
  assert.equal(second.truth.via, "mirror"); assert.equal(second.truth.data.length, 17, "previous posts from truth-trump.json");
  writeFileSync(cachePath, "{corrupt");
  assert.equal(truthHttpCache(cachePath, truthPath).get(TRUTH_MIRROR), undefined, "corrupt cache → unconditional");
  assert.deepEqual(truthHttpCache(cachePath, join(d, "missing.json")).previous!(), []);
});

test("runTrumpFetch: validators saved only after truth-trump.json is written (kill in between keeps the OLD ones)", async () => {
  const d = tmp(), cachePath = join(d, "run/truth-http-cache.json"), truthPath = join(d, "in/truth-trump.json");
  const OLD = { [TRUTH_MIRROR]: { etag: '"v0"' } };
  mkdirSync(join(d, "run")); writeFileSync(cachePath, JSON.stringify(OLD));
  const o = { truthPath, xPath: join(d, "x.json"), mergedPath: join(d, "merged.json"), skipOfficial: true, cache: truthHttpCache(cachePath, truthPath) };
  const { f } = fakeMirror();
  // simulated crash between fetch and file write
  await assert.rejects(runTrumpFetch({ ...o, fetcher: f, writeTruth: () => { throw new Error("killed"); } }), /killed/);
  assert.ok(!existsSync(truthPath), "file never written");
  assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), OLD, "cache still holds the OLD validators");
  // normal path: the cache is updated only once the file exists
  let fileAtSet = false;
  const cache = { ...o.cache, set: (u: string, v: Validators) => { fileAtSet = existsSync(truthPath); o.cache.set(u, v); } };
  const r = await runTrumpFetch({ ...o, cache, fetcher: f });
  assert.equal(r.truth.data.length, 17);
  assert.ok(fileAtSet, "set() ran after truth-trump.json was written");
  assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), { [TRUTH_MIRROR]: { etag: '"v1"', lastModified: "Mon, 19 Oct 2026 14:30:00 GMT" } });
  assert.ok(!("validators" in JSON.parse(readFileSync(truthPath, "utf8"))), "validators are not part of truth-trump.json");
  assert.ok(!("validators" in r.truth));
});
