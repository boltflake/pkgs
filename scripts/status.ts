// The status page (pages.yml): for every pin on `main`, its version, when
// upstream released it (and what kind of time that is), when boltflake/pkgs
// published it, and the gap between the two; plus a shields.io endpoint
// badge per package, and, with the live reads, each pin's state
// (status-live.ts). The page itself is status-page.ts.
//
//   node scripts/status.ts OUT_DIR [REF] [--health FILE --reads FILE] [--site FILE]
//
// Reads the pins, their history, and the cache policy at REF (default HEAD)
// from git, and the watcher's /health reply and the live job's reads
// (status-reads.ts) when given. Writes OUT_DIR/index.html,
// OUT_DIR/status.json, OUT_DIR/live.json and OUT_DIR/badges/<package>.json,
// and prints {digest, live, deploy, fail} as one line of JSON. Nothing
// written depends on the clock, which only decides whether the watcher's
// reply is fresh enough to use.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { compareVersions } from "../shared/sources.ts";
import { unfreeNames } from "./ci/cache.ts";
import type { Reads } from "./ci/status-reads.ts";
import { OPTIONAL } from "./lib/browserpins.ts";
import { git, releaseNotes, shownVersion, type Pin, type Released } from "./lib/util.ts";
import { readHealth } from "./lib/watcher-health.ts";
import { isBrowserPin, liveView, type Live } from "./status-live.ts";
import { html, KIND, median, type DeliveryFigure } from "./status-page.ts";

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

/** One of a browser pin's browsers. */
export interface Browser { name: string; version: string | null; unavailable: string[]; cache: string }

export type Counted = true | "added" | "re-added" | "returned" | "older";

/** A delivery as status.json lists it. */
export interface Delivery {
  version: string;
  shown: string;
  published: { at: string; commit: string };
  released: Released | null;
  gap: number | null;
}

export interface Row {
  name: string;
  version: string;
  released: Released | null;
  published: { at: string; commit: string } | null;
  /** Seconds from the release to the publish; null when unknown or negative. */
  gap: number | null;
  /** The upstream release page, when the pin has one. */
  notes: string | null;
  /** true when the version shown is a delivery, or why it isn't. */
  counted: Counted;
  /** The package's 10 latest deliveries, newest first. */
  history: Delivery[];
  /** Null for a browser pin: its browsers have their own. */
  license: "free" | "unfree" | null;
  /** The binary cache, in a few plain words. */
  cache: string;
  /** The browser pins only: ungoogled-chromium (the default) first, and the
   * NixOS channel they come from. */
  browsers?: Browser[];
  channel?: string;
}

/** One stay of a package on `main`: consecutive first-parent commits in
 * which it has the same version (see `identity`). */
export interface Stay {
  name: string;
  /** What's compared: the shown version, or a browser pin's browsers. */
  identity: string;
  /** The pin at the stay's last commit, and at its first. */
  pin: Pin;
  first: Pin;
  /** Its first commit: when it reached `main`. */
  published: { at: string; commit: string };
  released: Released | null;
  /** Seconds from the release to the publish (null: not known). */
  gap: number | null;
  /** true for a delivery, or why it isn't one. */
  counted: Counted;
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

/** A pin's version for telling stays apart: a browser pin (a nixpkgs
 * revision that moves at least weekly) is its browsers' versions only. */
export function identity(pin: Pin): string {
  if (!isBrowserPin(pin)) return shownVersion(pin);
  const p = pin as any;
  return [p.chromium, ...OPTIONAL.map((b) => p.browsers?.[b]?.version ?? "")].join(" ");
}

/** A release time the page can use, and the gap to a publish; a time that
 * doesn't parse, a kind this page doesn't know, or one after the publish is
 * unknown. */
export function timing(r: Released | undefined, published: { at: string } | null): { released: Released | null; gap: number | null } {
  if (!r || !Number.isFinite(Date.parse(r.at)) || !Object.hasOwn(KIND, r.kind)) return { released: null, gap: null };
  if (!published) return { released: r, gap: null };
  const ms = Date.parse(published.at) - Date.parse(r.at);
  return ms >= 0 ? { released: r, gap: Math.round(ms / 1000) } : { released: null, gap: null };
}

/** Blob contents by id, read in one `git cat-file --batch`. */
function readBlobs(ids: string[]): Map<string, string> {
  const unique = [...new Set(ids)];
  const map = new Map<string, string>();
  if (!unique.length) return map;
  const buf = execFileSync("git", ["cat-file", "--batch"], { input: `${unique.join("\n")}\n`, maxBuffer: 1 << 30 });
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(10, at);
    const [id, type, size] = buf.subarray(at, nl).toString("utf8").split(" ");
    if (type === "missing" || size === undefined) {
      at = nl + 1;
      continue;
    }
    const start = nl + 1, end = start + Number(size);
    map.set(id, buf.subarray(start, end).toString("utf8"));
    at = end + 1;
  }
  return map;
}

/** Every package's stays at REF, oldest first, from one walk of `main`'s
 * first-parent history of the pins directly in versions/. */
export function stays(ref = "HEAD"): Map<string, Stay[]> {
  const log = git("log", "--first-parent", "--diff-merges=first-parent", "--root", "--reverse", "--no-renames", "--raw", "--no-abbrev",
    "-z", "--format=%x01%H %cI", ref, "--", ":(glob)versions/*.json");
  const commits: { commit: string; at: string; changes: { blob: string; status: string; path: string }[] }[] = [];
  const tokens = log.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].replace(/^\n/, "");
    if (t.startsWith("\x01")) {
      const [commit, at] = t.slice(1).split(" ");
      commits.push({ commit, at: new Date(at).toISOString(), changes: [] });
    } else if (t.startsWith(":") && commits.length && i + 1 < tokens.length) {
      const meta = t.split(" ");
      commits.at(-1)!.changes.push({ blob: meta[3], status: meta[4], path: tokens[++i] });
    }
  }
  const blobs = readBlobs(commits.flatMap((c) => c.changes.filter((x) => x.status !== "D").map((x) => x.blob)));

  const out = new Map<string, Stay[]>();
  const files = new Map<string, Pin>();
  const gone = new Set<string>();
  const byName = () => {
    const m = new Map<string, Pin>();
    for (const path of [...files.keys()].sort()) {
      const pin = files.get(path)!;
      if (!m.has(pin.name)) m.set(pin.name, pin);
    }
    return m;
  };
  for (const c of commits) {
    const before = new Set(byName().keys());
    for (const x of c.changes) {
      files.delete(x.path);
      if (x.status === "D") continue;
      try {
        const pin = JSON.parse(blobs.get(x.blob) ?? "");
        if (typeof pin?.name === "string" && typeof pin.version === "string") files.set(x.path, pin);
      } catch {
        // Not a pin: as if the file weren't there.
      }
    }
    const present = byName();
    for (const name of before) if (!present.has(name)) gone.add(name);
    for (const [name, pin] of present) {
      const list = out.get(name) ?? [];
      const last = list.at(-1);
      const id = identity(pin);
      if (last && !gone.has(name) && last.identity === id) {
        last.pin = pin;
        continue;
      }
      const counted: Counted = !last ? "added" : gone.has(name) ? "re-added"
        : list.some((s) => s.identity === id) ? "returned"
        : (compareVersions(shownVersion(pin), shownVersion(last.pin)) ?? 0) < 0 ? "older" : true;
      gone.delete(name);
      list.push({ name, identity: id, pin, first: pin, published: { at: c.at, commit: c.commit }, released: null, gap: null, counted });
      out.set(name, list);
    }
  }
  for (const list of out.values()) {
    for (const s of list) {
      Object.assign(s, timing((isBrowserPin(s.pin) ? s.first : s.pin).released, s.published));
    }
  }
  return out;
}

/** The pins at REF, by file name. */
export function pinsAt(ref = "HEAD"): { path: string; pin: Pin }[] {
  const files = git("ls-tree", "--name-only", ref, "versions/").split("\n").filter((f) => f.endsWith(".json")).sort();
  return files.map((path) => ({ path, pin: JSON.parse(git("show", `${ref}:${path}`)) as Pin }));
}

const deliveryOf = (s: Stay): Delivery => ({
  version: s.first.version,
  shown: shownVersion(s.first),
  published: s.published,
  released: s.released,
  gap: s.gap,
});

export function rowOf(pin: Pin, stay: Stay | null, history: Delivery[], policy: Policy): Row {
  const unfree = policy.unfree.includes(pin.name);
  const browser = isBrowserPin(pin);
  const cache = browser ? "Browsers come from nixpkgs, not from this flake's cache"
    : unfree ? "never in a binary cache: downloaded from the vendor"
    : !policy.allowlist.includes(pin.name) ? "not cached"
    : policy.cache ? `cached at ${policy.cache}` : "binary cache not enabled yet";
  const published = stay?.published ?? null;
  const { released, gap } = stay ? { released: stay.released, gap: stay.gap } : timing(pin.released, null);
  return {
    name: pin.name,
    version: shownVersion(pin),
    released,
    published,
    gap,
    notes: browser ? `https://github.com/NixOS/nixpkgs/tree/${(pin as any).rev}` : releaseNotes(pin),
    counted: stay?.counted ?? "added",
    history,
    license: browser ? null : unfree ? "unfree" : "free",
    cache,
    ...(browser ? { browsers: browsersOf(pin), channel: pin.channel } : {}),
  };
}

export function policyAt(ref = "HEAD"): Policy {
  const at = (path: string) => git("show", `${ref}:${path}`);
  return {
    allowlist: JSON.parse(at("ci/cache-allowlist.json")),
    unfree: unfreeNames(at("pkgs/unfree.nix")),
    cache: cacheOf(at("lib/cache.nix")),
  };
}

export function rows(ref = "HEAD", all = stays(ref), policy = policyAt(ref)): Row[] {
  return pinsAt(ref).map(({ pin }) => {
    const list = all.get(pin.name) ?? [];
    const now = list.at(-1) ?? null;
    const history = list.filter((s) => s.counted === true).slice(-10).reverse().map(deliveryOf);
    return rowOf(pin, now, history, policy);
  });
}

/** The median delivery over upstream releases in the 30 days up to the
 * newest stay start of any package: a release counts when it has an exact
 * release time and its delivery isn't negative. Null with fewer than 5. */
export function medianDelivery(all: Map<string, Stay[]>): DeliveryFigure | null {
  const starts = [...all.values()].flat().map((s) => Date.parse(s.published.at));
  if (!starts.length) return null;
  const until = Math.max(...starts), since = until - 30 * 86400e3;
  const gaps: number[] = [];
  for (const list of all.values()) {
    for (const s of list) {
      if (s.counted !== true) continue;
      const publish = Date.parse(s.published.at);
      if (publish < since || publish > until) continue;
      if (s.released?.kind !== "published") continue;
      const ms = publish - Date.parse(s.released.at);
      if (ms < 0) continue;
      gaps.push(ms / 1000);
    }
  }
  if (gaps.length < 5) return null;
  return { median: median(gaps), count: gaps.length, since: new Date(since).toISOString(), until: new Date(until).toISOString() };
}

/** A shields.io endpoint badge for one package. */
export function badge(row: Row): { schemaVersion: 1; label: string; message: string; color: string } {
  let color = "lightgrey";
  if (row.gap !== null && row.released && row.counted === true) {
    if (row.released.kind !== "published") color = "blue";
    else color = row.gap < 3600 ? "brightgreen" : row.gap < 6 * 3600 ? "yellow" : "red";
  }
  return { schemaVersion: 1, label: row.name, message: row.channel ?? row.version, color };
}

/** SHA-256 over every file but status.json, sorted by name, each as
 * name\0length\0bytes, then status.json without its digest, the same way. */
export function digest(files: Record<string, string | Buffer>, status: unknown): string {
  const h = createHash("sha256");
  const add = (name: string, text: string | Buffer) => {
    const bytes = typeof text === "string" ? Buffer.from(text, "utf8") : text;
    h.update(`${name}\0${bytes.length}\0`);
    h.update(bytes);
  };
  for (const name of Object.keys(files).sort()) add(name, files[name]);
  add("status.json", JSON.stringify(status));
  return h.digest("hex");
}

/** The id of the data a page shows: SHA-256 of status.json's content
 * without its `id`, its `digest` and `live.checked`. The page carries it, so
 * an open tab can tell when the site has newer data; a rebuild that only
 * moves the check time keeps it (the tab takes that time in place). */
export const dataId = (status: Record<string, any>) => {
  const { id: _id, digest: _digest, ...rest } = status;
  const live = rest.live ? { ...rest.live, checked: undefined } : rest.live;
  return createHash("sha256").update(JSON.stringify({ ...rest, live })).digest("hex");
};

export interface Built {
  files: Record<string, string>;
  status: { packages: Row[]; live: Live | null; delivery: DeliveryFigure | null; id: string; digest: string };
}

export function buildSite(list: Row[], live: Live | null, delivery: DeliveryFigure | null = null, repo = REPO): Built {
  const base = { packages: list, live, delivery };
  const id = dataId(base);
  const files: Record<string, string> = {
    "index.html": html(list, repo, live, id, delivery),
    "live.json": `${JSON.stringify({ id, checked: live?.checked ?? null })}\n`,
  };
  for (const r of list) files[`badges/${r.name}.json`] = `${JSON.stringify(badge(r))}\n`;
  const statusBase = { ...base, id };
  const d = digest(files, statusBase);
  const status = { ...statusBase, digest: d };
  files["status.json"] = `${JSON.stringify(status, null, 2)}\n`;
  return { files, status };
}

/** Whether to deploy what was built, against the live site's status.json
 * (null when it couldn't be read: then deploy). Nothing changed: no. The
 * live reads were expected but failed, and the pins are as on the site: no,
 * and the run fails, so a passing outage doesn't flip the site to the plain
 * view and back. */
export function decide(built: { digest: string; packages: Row[]; delivery?: DeliveryFigure | null }, site: any, liveFailed: boolean): { deploy: boolean; fail: boolean } {
  if (!site || typeof site !== "object") return { deploy: true, fail: false };
  const pinned = (s: any) => JSON.stringify({ packages: s?.packages, delivery: s?.delivery });
  if (liveFailed && pinned(site) === pinned(built)) return { deploy: false, fail: true };
  return { deploy: site.digest !== built.digest, fail: false };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { health: { type: "string" }, reads: { type: "string" }, site: { type: "string" } } });
  const [out, ref = "HEAD"] = positionals;
  if (!out) {
    console.error("usage: status.ts OUT_DIR [REF] [--health FILE --reads FILE] [--site FILE]");
    process.exit(2);
  }
  const json = (file: string | undefined): any => {
    try {
      return JSON.parse(readFileSync(file ?? "", "utf8"));
    } catch {
      return null;
    }
  };
  const all = stays(ref);
  const list = rows(ref, all, policyAt(ref));
  const pins = pinsAt(ref).map((p) => p.pin);
  const expected = !!(values.health || values.reads);
  const reads: Reads | null = json(values.reads);
  const health = expected ? readHealth(json(values.health), new Date()) : null;
  const live = health && Array.isArray(reads?.runs) && Array.isArray(reads?.issues) ? liveView(pins, health, reads.runs, reads.issues, REPO) : null;
  const prevSite = json(values.site);
  const built = buildSite(list, live, medianDelivery(all), REPO);
  rmSync(join(out, "badges"), { recursive: true, force: true });
  for (const [name, text] of Object.entries(built.files)) {
    mkdirSync(dirname(join(out, name)), { recursive: true });
    writeFileSync(join(out, name), text);
  }
  console.log(JSON.stringify({ digest: built.status.digest, live: live !== null, ...decide(built.status, prevSite, expected && !live) }));
}
