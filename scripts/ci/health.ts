// The hourly backstop's checks (health.yml): is the watcher alive, can it
// still authenticate, and has every version it saw reached main?
//
//   node scripts/ci/health.ts HEALTH_JSON_OR_ERROR_FILE
//
// Reads the watcher's /health reply (or, if fetching it failed, a file whose
// content is the error), the pins in versions/ and the open issues, and
// prints {observations} for issues.ts:
//   watcher-stalled  no reply, a heartbeat older than 30 minutes, or a
//                    source, the dispatch or a timed send (pages.yml,
//                    health.yml) failing for over 6 hours
//   watcher-alive    valid heartbeat and nothing failing for over 6 hours
//   watcher-auth     GitHub, the dispatch or a timed send reports an auth
//                    error (a 401, or a 403 that isn't a rate limit)
//   watcher-auth-ok  valid heartbeat and no auth error
//   update-lag       a version the watcher saw over 2 hours ago isn't on
//                    main, and no open issue about that package explains it
//   lag-ok           the package is on the watcher's version, or an open
//                    lag issue is now explained or superseded by a newer version
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readJson, VERSIONS } from "../lib/util.ts";
import { readHealth } from "../lib/watcher-health.ts";
import { obs, type Observation } from "../update.ts";
import { client } from "./gh.ts";
import { LABEL, parseStateComment, type IssueState } from "./issues.ts";

export const STUCK_MS = 6 * 60 * 60_000;
/** Long enough for a run that waited behind another to test and publish. */
export const LAG_MS = 2 * 60 * 60_000;
/** The issues that explain why a version isn't on main. */
const EXPLAINS = new Set(["test-failed", "integrity", "no-match", "resolve-failed"]);

export function assess(reply: any, error: string | null, pins: Record<string, string>, issues: IssueState[], now: Date): Observation[] {
  const t = now.getTime();
  const h = error === null ? readHealth(reply, now) : null;
  // Nothing else in a missing or stale reply can be trusted.
  if (!h) return [obs("watcher-stalled", null, null, error !== null ? `/health: ${error}` : "no valid heartbeat in the last 30 minutes")];
  const out: Observation[] = [];
  const auth = h.failing.filter((f) => f.kind === "auth" && (f.name === "github" || f.name === "dispatch" || f.timed));
  const stuck = h.failing.filter((f) => t - Date.parse(f.since) > STUCK_MS);
  if (auth.length) out.push(obs("watcher-auth", null, null, auth.map((f) => `${f.name}: ${f.message}`).sort().join("; ")));
  else out.push(obs("watcher-auth-ok"));
  if (stuck.length) out.push(obs("watcher-stalled", null, null, `failing for over 6 hours: ${stuck.map((f) => f.name).sort().join(", ")}`));
  else out.push(obs("watcher-alive"));

  const explained = (pkg: string, version: string) => issues.some((i) =>
    (i.kind === "update-failed" && i.package === null)
    || (i.package === pkg && EXPLAINS.has(i.kind) && (i.version === null || i.version === version)));
  for (const [pkg, { version, firstSeen }] of Object.entries(h.readings)) {
    if (!(pkg in pins)) continue;
    if (pins[pkg] === version) out.push(obs("lag-ok", pkg, version));
    else if (t - Date.parse(firstSeen) > LAG_MS && !explained(pkg, version)) {
      out.push(obs("update-lag", pkg, version, `the watcher saw ${version} at ${firstSeen}; main has ${pins[pkg]}`));
    } else if (issues.some((i) => i.kind === "update-lag" && i.package === pkg && (i.version !== version || explained(pkg, version)))) {
      // A lag issue about a version upstream has moved past, or that another
      // issue now explains, is over (a newer unexplained version opens its own).
      out.push(obs("lag-ok", pkg, version));
    }
  }
  return out;
}

/** A fetch error as one stable line, so the same failure reads the same
 * every hour (curl puts elapsed times in its messages). */
export const errorLine = (text: string) =>
  (text.trim().split("\n")[0] || "no reply").replace(/\d+ (milli)?seconds?/g, "the time limit").slice(0, 300);

if (import.meta.main) {
  const [file] = process.argv.slice(2);
  if (!file) {
    console.error("usage: health.ts HEALTH_JSON_OR_ERROR_FILE");
    process.exit(2);
  }
  const text = existsSync(file) ? readFileSync(file, "utf8") : "no reply";
  let reply: any = null;
  let error: string | null = null;
  try {
    reply = JSON.parse(text);
  } catch {
    error = errorLine(text);
  }
  const pins = Object.fromEntries(readdirSync(VERSIONS).filter((f) => f.endsWith(".json"))
    .map((f) => [f.slice(0, -5), readJson<{ version: string }>(join(VERSIONS, f)).version]));
  const issues = (await client(false).listIssues(LABEL)).flatMap((i) => parseStateComment(i.body) ?? []);
  console.log(JSON.stringify({ observations: assess(reply, error, pins, issues, new Date()) }, null, 2));
}
