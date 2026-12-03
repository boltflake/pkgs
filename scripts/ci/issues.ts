// Open, update, and close operational GitHub issues from CI observations.
//
//   node scripts/ci/issues.ts FILE...
import { readFileSync } from "node:fs";
import type { Observation } from "../update.ts";
import { client, type Client } from "./gh.ts";

export const LABEL = "automation";

export const PROBLEM_KINDS = new Set([
  "resolve-failed",
  "integrity",
  "no-match",
  "test-failed",
  "downgrade",
  "nondeterministic",
  "update-failed",
  "bump-waiting",
  "browser-waiting",
  "browser-failed",
  "tooling-outdated",
  "watcher-stalled",
  "watcher-auth",
  "update-lag",
]);

export interface IssueState {
  kind: string;
  package: string | null;
  channel: string | null;
  version: string | null;
  since?: string;
}

export const keyOf = (o: Pick<Observation, "kind" | "package" | "channel">) =>
  [o.kind, o.package ?? "-", o.channel ?? "-"].join(":");

export const markerOf = (key: string) => `<!-- boltflake-key:${key} -->`;
export const stateMarkerOf = (state: IssueState) => `<!-- boltflake-state:${JSON.stringify(state)} -->`;

export function parseKey(body: string): string | null {
  return /<!-- boltflake-key:([^\s]+) -->/.exec(body)?.[1] ?? null;
}

export function parseStateComment(body: string): IssueState | null {
  const raw = /<!-- boltflake-state:(\{[^\n]*\}) -->/.exec(body)?.[1];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof parsed.kind === "string") return parsed as IssueState;
  } catch { /* ignore malformed comment */ }
  return null;
}

/** Strip the trailing Run URL line so identical ongoing problems do not
 * trigger an issue PATCH on every hourly run. */
export const normalizeBody = (body: string) => body.replace(/\n\nRun: [^\n]+\s*$/, "").trim();

/** Whether a clearing observation `clearer` resolves an open issue whose
 * structured state is `open`. */
export function clears(clearer: Observation, open: IssueState): boolean {
  switch (clearer.kind) {
    case "pass":
      return open.package === clearer.package
        && open.channel === clearer.channel
        && (open.kind === "resolve-failed" || open.kind === "integrity" || open.kind === "no-match");
    case "test-passed":
      if (open.kind === "update-failed" && open.package === null && open.channel === null) return true;
      return open.package === clearer.package
        && (open.kind === "test-failed" || open.kind === "resolve-failed" || open.kind === "integrity" || open.kind === "no-match");
    case "cache-ok":
      return open.channel === clearer.channel
        && (open.kind === "nondeterministic" || (open.kind === "update-failed" && open.package === null));
    case "browsers-ready":
      return open.kind === "browser-waiting" && open.package === clearer.package;
    case "on-main":
      return open.kind === "bump-waiting" && open.package === clearer.package;
    case "browser-ok":
      return open.kind === "browser-failed" && open.package === clearer.package && open.channel === clearer.channel;
    case "tooling-ok":
      return open.kind === "tooling-outdated" && open.package === clearer.package;
    case "watcher-alive":
      return open.kind === "watcher-stalled";
    case "watcher-auth-ok":
      return open.kind === "watcher-auth";
    case "lag-ok":
      return open.kind === "update-lag" && open.package === clearer.package;
    default:
      return false;
  }
}

/** Merge multiple problem observations that share the same issue key (for
 * example x86_64-linux and aarch64-linux both reporting test-failed for the
 * same release) into one deterministic entry so reconciliation creates at
 * most one issue per key and never oscillates its body between runs. */
function coalesceProblems(observations: Observation[]): Map<string, Observation> {
  const grouped = new Map<string, { base: Observation; details: Set<string> }>();
  for (const o of observations) {
    if (!PROBLEM_KINDS.has(o.kind)) continue;
    const key = keyOf(o);
    let g = grouped.get(key);
    if (!g) {
      g = { base: { ...o }, details: new Set() };
      grouped.set(key, g);
    } else if (o.version && (!g.base.version || o.version > g.base.version)) {
      g.base.version = o.version;
    }
    if (o.detail) g.details.add(o.detail);
  }
  const merged = new Map<string, Observation>();
  for (const [key, { base, details }] of grouped.entries()) {
    const detail = [...details].sort().join("\n\n");
    merged.set(key, { ...base, detail });
  }
  return merged;
}

export async function reconcileIssues(
  observations: Observation[],
  gh: Client,
  opts: { now?: Date; runUrl?: string } = {},
): Promise<void> {
  const now = opts.now ?? new Date();
  const runUrl = opts.runUrl ? `\n\nRun: ${opts.runUrl}` : "";
  const open = await gh.listIssues(LABEL);
  const byKey = new Map<string, { number: number; body: string; state: IssueState }[]>();
  for (const issue of open) {
    const key = parseKey(issue.body);
    if (!key) continue;
    const [kind, pkg, ch] = key.split(":");
    const state = parseStateComment(issue.body) ?? {
      kind,
      package: pkg === "-" ? null : pkg,
      channel: ch === "-" ? null : ch,
      version: null,
    };
    const list = byKey.get(key) ?? [];
    list.push({ number: issue.number, body: issue.body, state });
    byKey.set(key, list);
  }

  const problems = coalesceProblems(observations);
  const active = new Set<string>(problems.keys());
  for (const [key, o] of problems.entries()) {
    const existingList = byKey.get(key) ?? [];
    const existing = existingList[0];
    // Preserve the original wait start timestamp while waiting on the same
    // base revision so the 3-day browser wait clock advances across runs.
    const since = o.kind === "browser-waiting"
      ? (existing?.state.since && existing.state.version === o.version ? existing.state.since : now.toISOString())
      : undefined;
    const state: IssueState = {
      kind: o.kind,
      package: o.package,
      channel: o.channel,
      version: o.version,
      ...(since ? { since } : {}),
    };
    const title = `[${o.kind}] ${o.package ?? "pkgs"}${o.channel ? ` (${o.channel})` : ""}${o.version ? ` ${o.version}` : ""}`;
    const body = `${markerOf(key)}\n${stateMarkerOf(state)}\n\n${o.detail || o.kind}${runUrl}\n`;
    if (!existing) await gh.createIssue(title, body, [LABEL]);
    else if (normalizeBody(existing.body) !== normalizeBody(body)) await gh.updateIssue(existing.number, body);
  }

  const closed = new Set<number>();
  for (const o of observations) {
    for (const [key, entries] of byKey.entries()) {
      if (active.has(key)) continue;
      for (const entry of entries) {
        if (closed.has(entry.number)) continue;
        if (clears(o, entry.state)) {
          closed.add(entry.number);
          await gh.closeIssue(entry.number, `Resolved by ${o.kind}${runUrl}`);
        }
      }
    }
  }
}

async function main(files: string[]): Promise<void> {
  const observations: Observation[] = [];
  for (const f of files) {
    try {
      const doc = JSON.parse(readFileSync(f, "utf8"));
      if (Array.isArray(doc?.observations)) observations.push(...doc.observations);
    } catch { /* skip unreadable file */ }
  }
  const gh = client();
  await reconcileIssues(observations, gh, { runUrl: process.env.RUN_URL });
  console.log(JSON.stringify({ processed: observations.length, dryRun: gh.actions }, null, 2));
}

if (import.meta.main) await main(process.argv.slice(2));
