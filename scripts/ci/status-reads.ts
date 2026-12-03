// The status page's reads that need no secret (pages.yml's `live` job): the
// unfinished update runs on main and the open automation issues, as one line
// of validated JSON for the build job.
//
//   node scripts/ci/status-reads.ts OUT_JSON
//
// Everything kept is a number or matches a fixed pattern, so nothing an
// issue's body or a run's title says reaches the page as written.
import { writeFileSync } from "node:fs";
import { fail, request } from "../lib/util.ts";
import { client, type Issue } from "./gh.ts";
import { LABEL, parseStateComment } from "./issues.ts";

/** An unfinished update run. */
export interface Run { id: number; created: string; status: string }
/** An open automation issue: what it is about (scripts/ci/issues.ts). */
export interface OpenIssue { number: number; kind: string; package: string | null; channel: string | null; version: string | null }
export interface Reads { runs: Run[]; issues: OpenIssue[] }

const word = (v: unknown, pattern: RegExp): string | null => (typeof v === "string" && pattern.test(v) ? v : null);

/** The unfinished real update runs in GitHub's reply (a dry run's title says
 * so, update.yml's run-name), newest first. */
export function runsOf(doc: any): Run[] {
  const runs: Run[] = [];
  for (const r of Array.isArray(doc?.workflow_runs) ? doc.workflow_runs : []) {
    const status = word(r?.status, /^[a-z_]{1,20}$/);
    const at = Date.parse(r?.created_at ?? "");
    if (!Number.isSafeInteger(r?.id) || !status || status === "completed" || !Number.isFinite(at)) continue;
    if (r.head_branch !== "main" || /dry run/.test(String(r.display_title ?? ""))) continue;
    runs.push({ id: r.id, created: new Date(at).toISOString(), status });
  }
  return runs.sort((a, b) => b.created.localeCompare(a.created) || b.id - a.id);
}

export function issuesOf(issues: Pick<Issue, "number" | "body">[]): OpenIssue[] {
  const out: OpenIssue[] = [];
  for (const i of issues) {
    const s = parseStateComment(i.body);
    const kind = word(s?.kind, /^[a-z][a-z-]{0,40}$/);
    if (!s || !kind || !Number.isSafeInteger(i.number)) continue;
    out.push({
      number: i.number,
      kind,
      package: word(s.package, /^[a-z][a-z0-9-]{0,40}$/),
      channel: word(s.channel, /^[a-z0-9][a-z0-9@_.-]{0,60}$/),
      version: word(s.version, /^[0-9A-Za-z][0-9A-Za-z.+-]{0,80}$/),
    });
  }
  return out.sort((a, b) => a.number - b.number);
}

if (import.meta.main) {
  const [out] = process.argv.slice(2);
  if (!out) {
    console.error("usage: status-reads.ts OUT_JSON");
    process.exit(2);
  }
  const repo = process.env.GITHUB_REPOSITORY ?? fail("GITHUB_REPOSITORY is not set");
  const runs = JSON.parse((await request(`https://api.github.com/repos/${repo}/actions/workflows/update.yml/runs?branch=main&per_page=30`)).toString("utf8"));
  const reads: Reads = { runs: runsOf(runs), issues: issuesOf(await client(false).listIssues(LABEL)) };
  writeFileSync(out, `${JSON.stringify(reads)}\n`);
}
