import { loadSources } from "../sources.ts";
import { Store } from "../store.ts";
import { pollOne } from "../ingest/pollOne.ts";

const dbPath = process.env.ALPHA_DB ?? "data/alpha-news.sqlite";
const store = new Store(dbPath);
const sources = loadSources().filter((s) => s.enabled || process.argv.includes("--all"));
const t0 = Date.now();
const results = await Promise.all(
  sources.map((s) => pollOne(s, store)),
);
console.table(results);
const ok = results.filter((r) => r.items > 0 || r.status === "304").length;
console.log(`polled ${sources.length} feeds in ${Date.now() - t0}ms: ${ok} ok, ${sources.length - ok} failed; inserted ${results.reduce((n, r) => n + r.inserted, 0)} new items → ${dbPath}`);
store.close();
