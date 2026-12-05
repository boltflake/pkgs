// The status page's live view: each pin's state, from the watcher's /health,
// the unfinished update runs and the open issues. Pure: the reads happen in
// pages.yml (the runs and issues in a job without secrets, status-reads.ts).
//
// First match wins: up to date, held, testing, found, not checked.
import type { OpenIssue, Run } from "./ci/status-reads.ts";
import { OPTIONAL } from "./lib/browserpins.ts";
import { releaseNotes, type Pin } from "./lib/util.ts";
import type { Health } from "./lib/watcher-health.ts";

export type StateName = "up-to-date" | "testing" | "held" | "found" | "not-checked";
export interface PinState {
  state: StateName;
  /** The version being tested, held or found. */
  version?: string;
  /** Held only: why, in a few plain words. */
  reason?: string;
  /** Found only: what the version is waiting for, in a few plain words. */
  wait?: string;
  /** When the watcher first saw the version (the run's creation, when testing). */
  since?: string;
  /** The run (testing), the issue (held) or upstream's release notes (found). */
  link?: string;
}
/** An optional browser failing its report-only smoke (a browser-failed issue). */
export interface Variant { browser: string; system: string; link: string }
export interface Live {
  /** The watcher's heartbeat. */
  checked: string;
  states: Record<string, PinState>;
  /** The browser pins' failing optional browsers, by pin. */
  variants: Record<string, Variant[]>;
}

const HOLDS = ["test-failed", "no-match", "integrity", "resolve-failed"];
const BROWSER_HOLDS = [...HOLDS, "browser-waiting", "bump-waiting"];
const WORDS: Record<string, string> = {
  "test-failed": "tests failed",
  "no-match": "no matching release",
  integrity: "signature or checksum check failed",
  "resolve-failed": "couldn't read upstream",
  "browser-waiting": "waiting for Chromium or Chrome",
  "bump-waiting": "waiting for cache.nixos.org",
};
export const isBrowserPin = (pin: Pin): pin is Pin & { channel: string } => typeof (pin as any).channel === "string";

/** Upstream's release notes for another version of a GitHub pin: its tag
 * with the version swapped, when the tag holds the version. */
function notesFor(pin: Pin, version: string): string | undefined {
  const notes = releaseNotes(pin);
  if (!notes || !pin.tag?.includes(pin.version)) return undefined;
  return notes.replace(encodeURIComponent(pin.tag), encodeURIComponent(pin.tag.replace(pin.version, version)));
}

/** Every pin's state, or null without a usable watcher reply. */
export function liveView(pins: Pin[], health: Health | null, runs: Run[], issues: OpenIssue[], repo: string): Live | null {
  if (!health) return null;
  const issueUrl = (n: number) => `https://github.com/${repo}/issues/${n}`;
  const states: Record<string, PinState> = {};
  const variants: Record<string, Variant[]> = {};
  for (const pin of pins) {
    const about = issues.filter((i) => i.package === pin.name);
    if (isBrowserPin(pin)) {
      // A browser pin follows a NixOS channel on the updater's schedule, so
      // the watcher has no version for it: current unless an issue holds it.
      const hold = about.find((i) => BROWSER_HOLDS.includes(i.kind));
      states[pin.name] = hold ? { state: "held", reason: WORDS[hold.kind], link: issueUrl(hold.number) } : { state: "up-to-date" };
      const failing = about.flatMap((i): Variant[] => {
        const [browser, system] = (i.channel ?? "").split("@");
        return i.kind === "browser-failed" && (OPTIONAL as readonly string[]).includes(browser) && system ? [{ browser, system, link: issueUrl(i.number) }] : [];
      });
      if (failing.length) variants[pin.name] = failing;
      continue;
    }
    const seen = health.readings[pin.name];
    if (!seen) states[pin.name] = { state: "not-checked" };
    else if (seen.version === pin.version) states[pin.name] = { state: "up-to-date" };
    else {
      const hold = HOLDS.flatMap((k) => about.filter((i) => i.kind === k && (i.version === null || i.version === seen.version)))[0];
      // A run made since the watcher saw the version has read it (or will).
      const run = runs.find((r) => Date.parse(r.created) >= Date.parse(seen.firstSeen));
      const link = notesFor(pin, seen.version);
      states[pin.name] = hold ? { state: "held", version: seen.version, reason: WORDS[hold.kind], since: seen.firstSeen, link: issueUrl(hold.number) }
        : run ? { state: "testing", version: seen.version, since: run.created, link: `https://github.com/${repo}/actions/runs/${run.id}` }
        : { state: "found", version: seen.version, wait: runs.length ? "queued for the next run" : "waiting for the next run", since: seen.firstSeen, ...(link ? { link } : {}) };
    }
  }
  return { checked: health.checked, states, variants };
}
