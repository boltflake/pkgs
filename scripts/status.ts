// The status page (pages.yml): for every pin on main, its version, when
// upstream released it, when it reached main and the gap between the two,
// its license and binary cache; with the live reads, each pin's state
// (status-live.ts). The page itself is status-page.ts.
//
//   node scripts/status.ts OUT_DIR [REF] [--health FILE --reads FILE] [--site FILE]
//
// Reads the pins, their history and the cache's settings at REF (default
// HEAD) from git. Writes OUT_DIR/index.html, OUT_DIR/status.json and
// OUT_DIR/badges/<package>.svg, and prints {digest, deploy, fail, live} as
// one line of JSON: whether to deploy against the live site's status.json
// (--site; see decide()). Nothing written depends on the clock, which only
// decides whether the watcher's reply is fresh enough to use.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { unfreeNames } from "./ci/cache.ts";
import type { Reads } from "./ci/status-reads.ts";
import { OPTIONAL } from "./lib/browserpins.ts";
import { git, releaseNotes, sha256Hex, shownVersion, tryRun, type Pin, type Released } from "./lib/util.ts";
import { readHealth } from "./lib/watcher-health.ts";
import { isBrowserPin, liveView, type Live } from "./status-live.ts";
import { badge, page, type Browser, type Row } from "./status-page.ts";

export const REPO = "boltflake/pkgs";

/** What decides each row's license and cache line, as REF has it. */
export interface Policy {
  /** The packages the cache job may push (ci/cache-allowlist.json). */
  allowlist: string[];
  /** The flake's unfree packages (pkgs/unfree.nix). */
  unfree: string[];
  /** The public cache's address, or null while lib/cache.nix has no key. */
  cache: string | null;
}

/** The cache's address from lib/cache.nix's text, or null without a key. */
export function cacheOf(text: string): string | null {
  const name = /^\s*name\s*=\s*"([a-z0-9-]+)"\s*;/m.exec(text)?.[1];
  return name && /^\s*publicKey\s*=\s*"[^"]+"\s*;/m.test(text) ? `${name}.cachix.org` : null;
}

/** A pin's version for telling its stays on main apart: a browser pin (a
 * nixpkgs revision that moves at least weekly) is its browsers' versions. */
export function identity(pin: Pin): string {
  if (!isBrowserPin(pin)) return pin.version;
  const p = pin as any;
  return [p.chromium, ...OPTIONAL.map((b) => p.browsers?.[b]?.version ?? "")].join(" ");
}

export function browsersOf(pin: any): Browser[] {
  return [
    { name: "ungoogled-chromium", version: typeof pin.chromium === "string" ? pin.chromium : null, unavailable: [], cache: "from cache.nixos.org" },
    ...OPTIONAL.map((name): Browser => {
      const b = pin.browsers?.[name];
      return {
        name,
        version: typeof b?.version === "string" ? b.version : null,
        unavailable: Object.keys(b?.unavailable ?? {}).sort(),
        cache: name === "google-chrome" ? "unfree, never cached: downloaded from Google" : "from cache.nixos.org",
      };
    }),
  ];
}

/** A release time the page can use, and the gap to the publish; a time that
 * doesn't parse, or one after the publish, is unknown. */
export function timing(r: Released | undefined, published: { at: string; added?: boolean } | null): { released: Released | null; gap: number | null } {
  if (!r || !Number.isFinite(Date.parse(r.at))) return { released: null, gap: null };
  if (!published || published.added) return { released: r, gap: null };
  const ms = Date.parse(published.at) - Date.parse(r.at);
  return ms >= 0 ? { released: r, gap: Math.round(ms / 1000) } : { released: null, gap: null };
}

export function rowOf(pin: Pin, published: Row["published"], policy: Policy): Row {
  const unfree = policy.unfree.includes(pin.name);
  const browser = isBrowserPin(pin);
  const cache = browser ? "Browsers come from nixpkgs, not from this flake's cache"
    : unfree ? "never in a binary cache: downloaded from the vendor"
    : !policy.allowlist.includes(pin.name) ? "not cached"
    : policy.cache ? `cached at ${policy.cache}` : "binary cache not enabled yet";
  return {
    name: pin.name,
    version: browser ? pin.channel : shownVersion(pin),
    notes: browser ? `https://github.com/NixOS/nixpkgs/tree/${(pin as any).rev}` : releaseNotes(pin),
    ...timing(pin.released, published),
    published,
    license: browser ? null : unfree ? "unfree" : "free",
    cache,
    ...(browser ? { browsers: browsersOf(pin) } : {}),
  };
}

/** The first commit of NAME's present stay on REF's first-parent history:
 * the oldest of the newest commits whose pin has the same identity. `added`
 * unless an older commit had another version. */
export function publishedAt(ref: string, name: string, id: string): Row["published"] {
  const path = `versions/${name}.json`;
  const log = tryRun("git", ["log", "--first-parent", "--format=%H %cI", ref, "--", path]);
  let found: Row["published"] = null;
  for (const line of log.status === 0 ? log.stdout.split("\n").filter(Boolean) : []) {
    const [commit, at] = line.split(" ");
    const shown = tryRun("git", ["show", `${commit}:${path}`]);
    let same = false;
    try {
      same = shown.status === 0 && identity(JSON.parse(shown.stdout)) === id;
    } catch {
      // Not a pin: the stay began after it.
    }
    if (!same) return found && { ...found, added: false };
    found = { at: new Date(at).toISOString(), commit, added: true };
  }
  return found;
}

export interface Built { files: Record<string, string>; status: { packages: Row[]; live: Live | null; releaseDigest: string; digest: string } }

/** Every file of the site. `releaseDigest` covers what git says (the rows);
 * `digest` everything written. */
export function build(rows: Row[], live: Live | null, repo = REPO): Built {
  const files: Record<string, string> = { "index.html": page(rows, live, repo) };
  for (const r of rows) if (!r.browsers) files[`badges/${r.name}.svg`] = badge(r.name, r.version);
  const releaseDigest = sha256Hex(JSON.stringify(rows));
  const digest = sha256Hex(JSON.stringify([Object.keys(files).sort().map((k) => [k, files[k]]), rows, live]));
  const status = { packages: rows, live, releaseDigest, digest };
  files["status.json"] = `${JSON.stringify(status, null, 2)}\n`;
  return { files, status };
}

/** Whether to deploy what was built, against the live site's status.json
 * (null when it couldn't be read: then deploy). The live reads were
 * expected but failed, and the pins are as on the site: no, and the run
 * fails, so a passing outage doesn't flip the site to the plain view and
 * back. Nothing changed: no. */
export function decide(built: Built["status"], site: any, liveFailed: boolean): { deploy: boolean; fail: boolean } {
  if (!site || typeof site !== "object") return { deploy: true, fail: false };
  if (liveFailed && site.releaseDigest === built.releaseDigest) return { deploy: false, fail: true };
  return { deploy: site.digest !== built.digest, fail: false };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { health: { type: "string" }, reads: { type: "string" }, site: { type: "string" } } });
  const [out, ref = "HEAD"] = positionals;
  if (!out) {
    console.error("usage: status.ts OUT_DIR [REF] [--health FILE --reads FILE] [--site FILE]");
    process.exit(2);
  }
  const at = (path: string) => git("show", `${ref}:${path}`);
  const json = (file: string | undefined): any => {
    try {
      return JSON.parse(readFileSync(file ?? "", "utf8"));
    } catch {
      return null;
    }
  };
  const policy: Policy = { allowlist: JSON.parse(at("ci/cache-allowlist.json")), unfree: unfreeNames(at("pkgs/unfree.nix")), cache: cacheOf(at("lib/cache.nix")) };
  // The packages, then the browser pins they use.
  const pins = git("ls-tree", "--name-only", ref, "versions/").split("\n").filter((f) => f.endsWith(".json")).map((f) => JSON.parse(at(f)) as Pin)
    .sort((a, b) => Number(isBrowserPin(a)) - Number(isBrowserPin(b)) || a.name.localeCompare(b.name));
  const rows = pins.map((pin) => rowOf(pin, publishedAt(ref, pin.name, identity(pin)), policy));
  const expected = !!(values.health || values.reads);
  const reads: Reads | null = json(values.reads);
  const health = expected ? readHealth(json(values.health), new Date()) : null;
  const live = health && Array.isArray(reads?.runs) && Array.isArray(reads?.issues) ? liveView(pins, health, reads.runs, reads.issues, REPO) : null;
  const built = build(rows, live);
  rmSync(join(out, "badges"), { recursive: true, force: true });
  for (const [name, text] of Object.entries(built.files)) {
    mkdirSync(dirname(join(out, name)), { recursive: true });
    writeFileSync(join(out, name), text);
  }
  console.log(JSON.stringify({ digest: built.status.digest, live: live !== null, ...decide(built.status, json(values.site), expected && !live) }));
}
