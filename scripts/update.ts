// Resolve upstream versions for every package and browser pin.
//
//   node scripts/update.ts [--write] [--out-dir=DIR] [--only=A,B] [--state=FILE] [--retry]
//
// Read-only by default: prints { observations, changes } to stdout without
// modifying versions/. Pass --write to update versions/*.json in place, or
// --out-dir=DIR to emit candidate files and observations.json for CI.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BOAT, compareVersions, GITHUB } from "../shared/sources.ts";
import { PINS as BROWSER_PINS, resolveBrowserPins, type Wait } from "./lib/browserpins.ts";
import { buildGithubPin } from "./lib/pin-github.ts";
import { currentPin, detailsOnly, fail, getJson, readJson, settleReleased, VERSIONS, writeJson, type FetchJson, type Pin } from "./lib/util.ts";
import { buildVendorPin, Skip, VENDORS } from "./lib/vendors.ts";

export const INCOMPLETE_GRACE_MS = 60 * 60 * 1000;

export interface Observation {
  kind: string;
  package: string | null;
  channel: string | null;
  version: string | null;
  detail: string;
}

export const obs = (
  kind: string,
  pkg: string | null = null,
  version: string | null = null,
  detail = "",
  channel: string | null = null,
): Observation => ({ kind, package: pkg, channel, version, detail });

export class Report {
  readonly observations: Observation[] = [];
  readonly pins = new Map<string, Pin>();
  readonly resolved = new Map<string, string>();
  readonly versionsDir: string;
  readonly now: Date;

  constructor(versionsDir = VERSIONS, now = new Date()) {
    this.versionsDir = versionsDir;
    this.now = now;
  }

  observe(o: Observation): void {
    this.observations.push(o);
  }

  candidate(pin: Pin, held: Set<string>, retry: boolean): void {
    const old = currentPin(pin.name, this.versionsDir);
    const cmp = old ? compareVersions(pin.version, old.version) : null;
    const movedBack = cmp !== null && cmp < 0;
    const settled = settleReleased(pin, old, this.now, movedBack);
    if (old && JSON.stringify(old) === JSON.stringify(settled)) {
      this.observe(obs("pass", pin.name, pin.version));
      return;
    }
    const key = `${pin.name}\0${settled.version}`;
    if (!retry && !detailsOnly(old, settled) && held.has(key)) {
      this.observe(obs("held", pin.name, settled.version, "an open issue holds this version"));
      return;
    }
    if (movedBack && old) {
      this.observe(obs("downgrade", pin.name, settled.version, `upstream moved back from ${old.version} to ${settled.version}`));
    }
    this.pins.set(pin.name, settled);
  }
}

export const ALL_PACKAGES = [
  "boat",
  ...Object.keys(GITHUB),
  ...Object.keys(VENDORS),
  ...Object.keys(BROWSER_PINS),
];

/** boat: the prod version from boat's own update endpoint, for both
 * platforms, then the GitHub release it names. Accepted only when both
 * platforms name the same plain X.Y.Z, with tag boat-cli-v<version> and
 * the expected download URL. A rollout in progress is `incomplete` for an
 * hour after the newer release was published, then `no-match` / error. */
export async function resolveBoat(
  report: Report,
  held: Set<string>,
  retry: boolean,
  now = new Date(),
  fetchJson: FetchJson = getJson,
): Promise<void> {
  const { repo, platforms, endpoint } = BOAT;
  const releaseOf = async (tag: string): Promise<any | null> => {
    try {
      const r = await fetchJson(`https://api.github.com/repos/${repo}/releases/tags/${tag}`);
      return r && !r.draft ? r : null;
    } catch (e: any) {
      if (/HTTP 404/.test(String(e?.message))) return null;
      throw e;
    }
  };
  const replies = await Promise.all(Object.entries(platforms).map(async ([system, platform]) => {
    const r = await fetchJson(endpoint(platform));
    const version = typeof r?.version === "string" ? r.version : "";
    if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`boat's ${platform} prod version is ${JSON.stringify(r?.version)}, not a plain X.Y.Z`);
    const tag = `boat-cli-v${version}`;
    if (r.tag !== tag) fail(`boat's ${platform} reply names tag ${JSON.stringify(r.tag)} for ${version}`);
    const url = `https://github.com/${repo}/releases/download/${tag}/boat-${platform}`;
    if (r.downloadUrl !== url) fail(`boat's ${platform} download URL is ${JSON.stringify(r.downloadUrl)}, not ${url}`);
    return { system, platform, version, tag };
  }));
  const versions = [...new Set(replies.map((r) => r.version))];
  const version = versions.length === 1 ? versions[0] : versions.sort((a, b) => compareVersions(b, a) ?? 0)[0];
  report.resolved.set("boat", version);
  try {
    const tags = [...new Set(replies.map((r) => r.tag))];
    const releases = await Promise.all(tags.map(releaseOf));
    const published = releases.map((r) => Date.parse(r?.published_at ?? "")).filter(Number.isFinite);
    const graceLeft = published.length > 0 && now.getTime() - Math.max(...published) <= INCOMPLETE_GRACE_MS;
    const rollout = (what: string) => {
      if (graceLeft) return report.observe(obs("incomplete", "boat", version, `${what}; checked again next run`));
      if (!published.length) fail(`${what}, and no published release to wait for`);
      report.observe(obs("no-match", "boat", version, `${what} more than an hour after the release`));
    };
    if (versions.length > 1) return rollout(`boat's platforms name different versions (${replies.map((r) => `${r.platform} ${r.version}`).join(", ")})`);
    const release = releases[0];
    if (!release) fail(`boat ${version}: no published release for ${tags[0]}`);
    const names = new Map<string, any>((release.assets ?? []).map((a: any) => [a?.name, a]));
    const missing = [
      ...replies.map((r) => `boat-${r.platform}`).filter((n) => !/^sha256:[0-9a-f]{64}$/.test(names.get(n)?.digest ?? "")),
      ...(names.has("SHA256SUMS") ? [] : ["SHA256SUMS"]),
    ];
    if (missing.length) {
      if (graceLeft) return rollout(`boat ${version}'s release is missing ${missing.join(", ")}`);
      fail(`boat ${version}'s release is missing ${missing.join(", ")}`);
    }
    const wanted = Object.fromEntries(replies.map((r) => [r.system, `boat-${r.platform}`]));
    const pin = await buildGithubPin("boat", repo, tags[0], wanted, {
      previous: currentPin("boat", report.versionsDir),
      release,
    });
    report.candidate(pin, held, retry);
  } catch (e: any) {
    report.observe(obs("resolve-failed", "boat", version, String(e?.message ?? e)));
  }
}

export async function resolveGithub(
  report: Report,
  name: string,
  held: Set<string>,
  retry: boolean,
  fetchJson: FetchJson = getJson,
): Promise<void> {
  const cfg = GITHUB[name] ?? fail(`unknown GitHub package ${name}`);
  try {
    const release = await fetchJson(`https://api.github.com/repos/${cfg.repo}/releases/latest`);
    const tag = typeof release?.tag_name === "string" ? release.tag_name : fail(`${cfg.repo}: latest release has no tag_name`);
    const pin = await buildGithubPin(name, cfg.repo, tag, cfg.wanted, {
      licenses: cfg.licenses,
      previous: currentPin(name, report.versionsDir),
      release,
    });
    report.resolved.set(name, pin.version);
    report.candidate(pin, held, retry);
  } catch (e: any) {
    report.observe(obs("resolve-failed", name, null, String(e?.message ?? e)));
  }
}

export async function resolveVendor(
  report: Report,
  name: string,
  held: Set<string>,
  retry: boolean,
): Promise<void> {
  try {
    const previous = currentPin(name, report.versionsDir);
    const pin = await buildVendorPin(name, null, previous, {
      held: (v) => !retry && held.has(`${name}\0${v}`),
    });
    report.resolved.set(name, pin.version);
    report.candidate(pin, held, retry);
  } catch (e: any) {
    if (e instanceof Skip) {
      report.observe(obs(e.kind, name, e.version, e.message));
      return;
    }
    report.observe(obs("resolve-failed", name, null, String(e?.message ?? e)));
  }
}

export async function update(opts: {
  wanted?: Set<string>;
  held?: Set<string>;
  waits?: Map<string, Wait>;
  retry?: boolean;
  versionsDir?: string;
  now?: Date;
} = {}): Promise<Report> {
  const wanted = opts.wanted ?? new Set(ALL_PACKAGES);
  const held = opts.held ?? new Set<string>();
  const waits = opts.waits ?? new Map<string, Wait>();
  const retry = opts.retry ?? false;
  const now = opts.now ?? new Date();
  const report = new Report(opts.versionsDir ?? VERSIONS, now);

  const tasks: Promise<void>[] = [];
  if (wanted.has("boat")) tasks.push(resolveBoat(report, held, retry, now));
  for (const name of Object.keys(GITHUB)) {
    if (wanted.has(name)) tasks.push(resolveGithub(report, name, held, retry));
  }
  for (const name of Object.keys(VENDORS)) {
    if (wanted.has(name)) tasks.push(resolveVendor(report, name, held, retry));
  }
  tasks.push(resolveBrowserPins(report, wanted, held, retry, now, waits));
  await Promise.all(tasks);
  return report;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
  const only = flag("only");
  const wanted = only ? new Set(only.split(",").filter(Boolean)) : new Set(ALL_PACKAGES);
  const stateFile = flag("state");
  const state = stateFile ? readJson<{ held?: string[]; waits?: Record<string, Wait> }>(stateFile) : null;
  const heldFile = flag("held");
  const held = new Set<string>([
    ...(state?.held ?? []),
    ...(heldFile ? readJson<string[]>(heldFile) : []),
  ]);
  const waitsFile = flag("waits");
  const waits = new Map<string, Wait>([
    ...Object.entries(state?.waits ?? {}),
    ...(waitsFile ? Object.entries(readJson<Record<string, Wait>>(waitsFile)) : []),
  ]);
  const retry = argv.includes("--retry");
  const write = argv.includes("--write");
  const outDir = flag("out-dir");

  const report = await update({ wanted, held, waits, retry });
  if (write) {
    for (const [name, pin] of report.pins) writeJson(join(VERSIONS, `${name}.json`), pin);
  }
  if (outDir) {
    mkdirSync(join(outDir, "candidate"), { recursive: true });
    for (const [name, pin] of report.pins) writeJson(join(outDir, "candidate", `${name}.json`), pin);
    writeJson(join(outDir, "observations.json"), { observations: report.observations });
  }
  const changes = Object.fromEntries([...report.pins.entries()].map(([n, p]) => [n, p.version]));
  console.log(JSON.stringify({ observations: report.observations, changes }, null, 2));
}
