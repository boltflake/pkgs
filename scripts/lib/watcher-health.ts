// Reading the watcher's /health reply ({deployed, state}; see
// watcher/src/watcher.ts), for health.yml's checks and the status page.
// Pure.
import { GITHUB } from "../../shared/sources.ts";

/** A heartbeat older than this is no evidence the watcher runs. */
export const STALE_MS = 30 * 60_000;
/** A heartbeat may run this far ahead of our clock and still count. */
export const SKEW_MS = 5 * 60_000;

/** The watcher source that reads ENTRY. */
export const sourceOf = (entry: string) => (entry.startsWith("nixos/") ? "nixos" : entry in GITHUB ? "github" : entry);
/** The pin ENTRY stands for, or null: a NixOS channel's revision (nixos/...)
 * only starts a run, as the browser pins move on the updater's schedule. */
export const pinOf = (entry: string): string | null => (entry.includes("/") ? null : entry);

export interface Failing { name: string; kind: string; message: string; since: string; timed?: true }
export interface Health {
  /** The heartbeat: when the watcher last saved its state. */
  checked: string;
  /** The fresh readings, by pin: entries of a failing source may be old, so
   * they're left out. */
  readings: Record<string, { version: string; firstSeen: string }>;
  /** Every source, the update dispatch and the timed sends now failing. */
  failing: Failing[];
}

/** The reply as health.yml and the status page use it, or null when it
 * holds no state with a valid heartbeat no older than STALE_MS. */
export function readHealth(body: any, now: Date): Health | null {
  const s = body?.state;
  const at = Date.parse(s?.written ?? "");
  const t = now.getTime();
  if (!s || typeof s !== "object" || !Number.isFinite(at) || at > t + SKEW_MS || t - at > STALE_MS) return null;
  const failure = (name: string, e: any, timed?: true): Failing[] =>
    e && typeof e === "object" ? [{ name, kind: String(e.kind), message: String(e.message), since: String(e.since), ...(timed ? { timed } : {}) }] : [];
  const failing = [
    ...Object.entries<any>(s.sources ?? {}).flatMap(([name, v]) => failure(name, v?.error)),
    ...failure("dispatch", s.dispatch?.error),
    ...Object.entries<any>(s.timed ?? {}).flatMap(([name, v]) => failure(name, v?.error, true)),
  ];
  const broken = new Set(failing.filter((f) => !f.timed).map((f) => f.name));
  const readings: Health["readings"] = {};
  for (const [entry, value] of Object.entries<any>(s.entries ?? {})) {
    const pin = pinOf(entry);
    if (!pin || broken.has(sourceOf(entry)) || typeof value?.version !== "string" || !Number.isFinite(Date.parse(value?.firstSeen ?? ""))) continue;
    readings[pin] = { version: value.version, firstSeen: new Date(Date.parse(value.firstSeen)).toISOString() };
  }
  return { checked: new Date(at).toISOString(), readings, failing };
}
