// Derive updater state (held versions, active browser wait clocks, and
// browser variant retest scopes) from open `automation` GitHub issues.
//
//   node scripts/ci/state.ts
import type { Wait } from "../lib/browserpins.ts";
import { client, type Issue } from "./gh.ts";
import { LABEL, parseStateComment } from "./issues.ts";

export const HOLD_KINDS = new Set(["test-failed", "integrity", "no-match"]);

export interface UpdaterState {
  held: string[];
  waits: Record<string, Wait>;
  retest: string[];
}

export function parseUpdaterState(issues: Pick<Issue, "body">[]): UpdaterState {
  const held = new Set<string>();
  const waits: Record<string, Wait> = {};
  const retest = new Set<string>();
  for (const issue of issues) {
    const s = parseStateComment(issue.body);
    if (!s) continue;
    if (HOLD_KINDS.has(s.kind) && s.package && s.version) {
      held.add(`${s.package}\0${s.version}`);
    }
    if (s.kind === "browser-waiting" && s.package && s.since) {
      waits[s.package] = { since: s.since, from: s.version ?? null };
    }
    if (s.kind === "browser-failed" && s.package) {
      retest.add(s.package);
    }
  }
  return {
    held: [...held].sort(),
    waits,
    retest: [...retest].sort(),
  };
}

if (import.meta.main) {
  const gh = client();
  const issues = await gh.listIssues(LABEL);
  console.log(JSON.stringify(parseUpdaterState(issues), null, 2));
}
