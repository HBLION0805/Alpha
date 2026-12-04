/** node scripts/schedule-gate.ts <job> [--now ISO]  → prints "RUN <reason>" (exit 0) or "SKIP <reason>" (exit 3). Used by scripts/job.sh. */
import { gate } from "./lib/gate.ts";
const a = process.argv.slice(2), job = a[0] ?? "", i = a.indexOf("--now");
const g = gate(job, i >= 0 ? new Date(a[i + 1] ?? "") : new Date());
console.log(`${g.run ? "RUN" : "SKIP"} ${g.reason}`);
process.exit(g.run ? 0 : job && g.reason.startsWith("unknown") ? 2 : 3);
