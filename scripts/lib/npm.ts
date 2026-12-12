// npm packages pinned with their whole dependency tree, resolved by npm's
// rules (npm-pick-manifest, then Arborist's placement): for each dependency
// the `latest` tag if it satisfies the range, isn't deprecated and runs on
// the packaged Node, else the newest release that does best on those (never
// a prerelease); placed as high in node_modules as it can go without
// conflicting with another version or breaking a package that already
// resolves to one. Every tarball is pinned by the registry's sha512
// integrity, so Nix fetches exactly what was resolved. Anything this doesn't
// model (install scripts, platform-specific packages, bundled or required
// peer dependencies, a published shrinkwrap, a dependency or engines.node
// that isn't a semver range, a license that isn't known free) and anything
// npm would only warn about (a package that doesn't run on the packaged Node,
// an installed optional peer outside its range) stops the resolve rather
// than being pinned wrongly, as does a conflict npm would settle by
// replacing a version already placed rather than nesting another.
import { fail, type Module } from "./util.ts";

// ---- Versions and ranges (node-semver's grammar, release versions only) ----

type Triple = [number, number, number];

/** A plain release version X.Y.Z (build metadata ignored), or null for a
 * prerelease or anything else. */
export function releaseOf(v: string): Triple | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

const cmp = (a: Triple, b: Triple) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

type Op = "<" | "<=" | ">" | ">=" | "=";
interface Comparator { op: Op; v: Triple }

const PART = String.raw`(?:\d+|[xX*])`;
// A prerelease in a range isn't supported: it would need prerelease
// ordering, and only release versions are ever picked.
const PARTIAL = new RegExp(String.raw`^v?(${PART})(?:\.(${PART})(?:\.(${PART})(?:\+[0-9A-Za-z.-]+)?)?)?$`);

/** A partial version: its numbers, up to the first wildcard or missing part. */
function partial(text: string, range: string): number[] {
  const m = PARTIAL.exec(text);
  if (!m) fail(`unsupported version range ${JSON.stringify(range)}`);
  const parts: number[] = [];
  for (const p of m.slice(1, 4)) {
    if (p === undefined || /^[xX*]$/.test(p)) break;
    parts.push(Number(p));
  }
  return parts;
}

const fill = (p: number[]): Triple => [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];
/** The first version past every version the partial covers. */
const after = (p: number[]): Triple => (p.length === 1 ? [p[0] + 1, 0, 0] : [p[0], p[1] + 1, 0]);

function desugar(token: string, range: string): Comparator[] {
  const m = /^(<=|>=|<|>|=|~|\^)?(.*)$/.exec(token)!;
  const op = m[1] ?? "";
  const p = partial(m[2], range);
  const exact = p.length === 3;
  switch (op) {
    case "":
    case "=":
      if (p.length === 0) return [];
      return exact ? [{ op: "=", v: fill(p) }] : [{ op: ">=", v: fill(p) }, { op: "<", v: after(p) }];
    case ">=":
      return p.length ? [{ op: ">=", v: fill(p) }] : [];
    case ">":
      if (p.length === 0) return [{ op: "<", v: [0, 0, 0] }];
      return exact ? [{ op: ">", v: fill(p) }] : [{ op: ">=", v: after(p) }];
    case "<":
      return [{ op: "<", v: fill(p) }];
    case "<=":
      if (p.length === 0) return [];
      return exact ? [{ op: "<=", v: fill(p) }] : [{ op: "<", v: after(p) }];
    case "~":
      if (p.length === 0) return [];
      return [{ op: ">=", v: fill(p) }, { op: "<", v: p.length === 1 ? [p[0] + 1, 0, 0] : [p[0], p[1] + 1, 0] }];
    case "^": {
      if (p.length === 0) return [];
      const [M, mi, pa] = p;
      const upper: Triple = M > 0 || p.length === 1 ? [M + 1, 0, 0]
        : mi > 0 || p.length === 2 ? [0, mi + 1, 0]
        : [0, 0, pa + 1];
      return [{ op: ">=", v: fill(p) }, { op: "<", v: upper }];
    }
  }
  fail(`unsupported version range ${JSON.stringify(range)}`);
}

/** A range as alternatives (`||`) of comparator sets. */
export function parseRange(range: string): Comparator[][] {
  if (typeof range !== "string") fail(`unsupported version range ${JSON.stringify(range)}`);
  return range.split("||").map((alt) => {
    const text = alt.trim().replace(/(<=|>=|<|>|=|~|\^)\s+/g, "$1");
    if (text === "" || text === "*") return [];
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
    if (hyphen) {
      const lo = partial(hyphen[1], range), hi = partial(hyphen[2], range);
      return [
        ...(lo.length ? [{ op: ">=" as Op, v: fill(lo) }] : []),
        ...(hi.length === 0 ? [] : hi.length === 3 ? [{ op: "<=" as Op, v: fill(hi) }] : [{ op: "<" as Op, v: after(hi) }]),
      ];
    }
    return text.split(/\s+/).flatMap((t) => desugar(t, range));
  });
}

const test = (v: Triple, c: Comparator) => {
  const d = cmp(v, c.v);
  return c.op === "=" ? d === 0 : c.op === "<" ? d < 0 : c.op === "<=" ? d <= 0 : c.op === ">" ? d > 0 : d >= 0;
};

/** Whether a release version is in the range (a prerelease never is). */
export function satisfies(version: string, range: string): boolean {
  const v = releaseOf(version);
  return !!v && parseRange(range).some((set) => set.every((c) => test(v, c)));
}

/** What picking a version looks at in the registry's abbreviated metadata. */
export interface Candidate {
  deprecated?: unknown;
  engines?: { node?: unknown };
}

/** Whether a version runs on Node `node`, as npm judges it (engines.node; a
 * missing one does). An engines.node this can't parse stops the resolve. */
export function engineOk(what: string, doc: Candidate | undefined, node: string): boolean {
  const range = doc?.engines?.node;
  if (range === undefined || range === null || range === "") return true;
  if (typeof range !== "string") return false;
  try {
    parseRange(range);
  } catch {
    fail(`${what}: engines.node ${JSON.stringify(range)} is not a range this resolver models`);
  }
  return satisfies(node, range);
}

/** npm's choice for a range (npm-pick-manifest): the `latest` tag when it
 * satisfies it, isn't deprecated and runs on Node `node`; else, of the
 * release versions that satisfy it, the newest that is neither deprecated nor
 * too new for Node, then one that runs on Node, then one that isn't
 * deprecated, then any. Null when none satisfies the range. */
export function pick(versions: Record<string, Candidate>, range: string, latest: string | undefined, node: string, name = "package"): string | null {
  const good = (v: string) => !versions[v]?.deprecated && engineOk(`${name}@${v}`, versions[v], node);
  if (latest && Object.hasOwn(versions, latest) && satisfies(latest, range) && good(latest)) return latest;
  const newest = Object.keys(versions).filter((v) => satisfies(v, range)).sort((a, b) => cmp(releaseOf(b)!, releaseOf(a)!));
  // Each test runs only until it's met, so engines.node is read only for the
  // versions npm would weigh.
  return newest.find(good)
    ?? newest.find((v) => engineOk(`${name}@${v}`, versions[v], node))
    ?? newest.find((v) => !versions[v]?.deprecated)
    ?? newest[0] ?? null;
}

// ---- The registry ----

/** Licenses a dependency may carry (SPDX), all free; Nix maps each with
 * lib.getLicenseFromSpdxId. Anything else stops the resolve for a person to
 * look at. */
export const FREE_LICENSES = new Set([
  "0BSD", "Apache-2.0", "BlueOak-1.0.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "ISC", "MIT", "MIT-0", "Unlicense",
]);

const NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/** A registry's view of one package version (abbreviated or full document). */
export interface VersionDoc {
  name?: string;
  version?: string;
  license?: unknown;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  bundleDependencies?: unknown;
  bundledDependencies?: unknown;
  hasInstallScript?: boolean;
  _hasShrinkwrap?: boolean;
  scripts?: Record<string, string>;
  gypfile?: boolean;
  os?: unknown;
  cpu?: unknown;
  libc?: unknown;
  engines?: { node?: unknown };
  deprecated?: unknown;
  dist?: { tarball?: string; integrity?: string };
}

export interface Registry {
  /** The package's abbreviated metadata: its versions (with their
   * deprecation and engines) and dist-tags. */
  packument(name: string): Promise<{ versions: Record<string, VersionDoc>; "dist-tags"?: Record<string, string> }>;
  /** One version's full document (license, scripts, dist). */
  version(name: string, version: string): Promise<VersionDoc>;
}

export const tarballUrl = (registry: string, name: string, version: string) =>
  `${registry}/${name}/-/${name.split("/").pop()}-${version}.tgz`;

/** What Nix needs of one version, after checking it's something this
 * resolver can pin: a free license, a sha512 integrity on the registry's own
 * tarball URL, no install scripts, no platform limits, nothing bundled, and no
 * peer dependency that npm would install (an optional one is left out, as npm
 * does). */
export function checkNpmVersion(registry: string, name: string, version: string, doc: VersionDoc): Module {
  const what = `${name}@${version}`;
  if (doc?.name !== name || doc?.version !== version) fail(`${what}: the registry's document is for ${doc?.name}@${doc?.version}`);
  const license = typeof doc.license === "string" ? doc.license : null;
  if (!license || !FREE_LICENSES.has(license)) fail(`${what}: license ${JSON.stringify(doc.license)} is not one of ${[...FREE_LICENSES].join(", ")}`);
  const url = tarballUrl(registry, name, version);
  if (doc.dist?.tarball !== url) fail(`${what}: tarball ${JSON.stringify(doc.dist?.tarball)}, not ${url}`);
  const hash = doc.dist?.integrity ?? "";
  if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(hash)) fail(`${what}: no sha512 integrity (${JSON.stringify(doc.dist?.integrity)})`);
  const scripts = Object.keys(doc.scripts ?? {}).filter((s) => ["preinstall", "install", "postinstall"].includes(s));
  if (doc.hasInstallScript || doc.gypfile || scripts.length) fail(`${what}: has install scripts (${scripts.join(", ") || "native build"})`);
  for (const key of ["os", "cpu", "libc"] as const) {
    if (doc[key] !== undefined && !(Array.isArray(doc[key]) && (doc[key] as unknown[]).length === 0)) fail(`${what}: limited to some platforms (${key})`);
  }
  for (const key of ["bundleDependencies", "bundledDependencies"] as const) {
    const b = doc[key];
    if (b !== undefined && b !== false && !(Array.isArray(b) && b.length === 0)) fail(`${what}: bundles dependencies`);
  }
  const required = Object.keys(doc.peerDependencies ?? {}).filter((p) => !doc.peerDependenciesMeta?.[p]?.optional);
  if (required.length) fail(`${what}: needs peer dependencies ${required.join(", ")}`);
  // npm resolves such a package's dependencies from the shrinkwrap it ships.
  // The registry leaves the flag out when it doesn't know (older versions),
  // so pkgs/freestyle/package.nix also looks in every unpacked package.
  if (doc._hasShrinkwrap) fail(`${what}: ships an npm-shrinkwrap.json`);
  const engines = doc.engines?.node;
  return { version, url, hash, license, ...(typeof engines === "string" && engines !== "" ? { engines } : {}) };
}

/** A version's optional peer dependencies: npm doesn't install them, but
 * one that is there for another reason must be a version they accept. */
export function optionalPeersOf(doc: VersionDoc): Record<string, string> {
  const peers = Object.entries(doc.peerDependencies ?? {}).filter(([p]) => doc.peerDependenciesMeta?.[p]?.optional);
  for (const [name, range] of peers) {
    if (!NAME.test(name)) fail(`bad peer dependency name ${JSON.stringify(name)}`);
    parseRange(range);
  }
  return Object.fromEntries(peers);
}

/** Dependencies npm installs for a version: dependencies and optional ones
 * (an optional entry wins, as in npm), by name. */
export function dependenciesOf(doc: VersionDoc): Record<string, string> {
  const deps = { ...(doc.dependencies ?? {}), ...(doc.optionalDependencies ?? {}) };
  for (const [name, range] of Object.entries(deps)) {
    if (!NAME.test(name)) fail(`bad dependency name ${JSON.stringify(name)}`);
    parseRange(range);
  }
  return deps;
}

/** The parent location of a node_modules path ("" is the package itself). */
const parentOf = (loc: string) => {
  const i = loc.lastIndexOf("/node_modules/");
  return i < 0 ? "" : loc.slice(0, i);
};
const under = (loc: string, name: string) => (loc ? `${loc}/node_modules/${name}` : `node_modules/${name}`);

export const MAX_MODULES = 500;

/** The dependency tree of a package whose own dependencies are `deps` (and
 * optional peers `peers`), by node_modules path under the package's
 * directory, for Node `node`: every package in it must run there. Breadth
 * first, names in order, so the result doesn't depend on the order replies
 * arrive in. */
export async function resolveTree(registryUrl: string, deps: Record<string, string>, registry: Registry, node: string, peers: Record<string, string> = {}): Promise<Record<string, Module>> {
  if (!releaseOf(node)) fail(`node version ${JSON.stringify(node)} is not X.Y.Z`);
  const placed = new Map<string, Module>();
  // Each package's dependencies, the package itself at "".
  const needs = new Map<string, Record<string, string>>([["", deps]]);
  const optional = new Map<string, Record<string, string>>([["", peers]]);
  const queue: { loc: string; deps: Record<string, string> }[] = [{ loc: "", deps }];
  /** The levels Node searches from `loc` for a package, nearest first. */
  const chain = (loc: string) => {
    const levels = [loc];
    while (levels[levels.length - 1] !== "") levels.push(parentOf(levels[levels.length - 1]));
    return levels;
  };
  /** Where Node finds `name` from `loc`, or null. */
  const nearest = (loc: string, name: string) => chain(loc).map((l) => under(l, name)).find((t) => placed.has(t)) ?? null;
  /** Whether putting `version` of `name` at level `l` leaves every package
   * that would then find it, and found a version it accepts, still content. */
  const fits = (l: string, name: string, version: string) => {
    for (const [p, wants] of needs) {
      if (!Object.hasOwn(wants, name) || !(p === l || l === "" || p.startsWith(`${l}/node_modules/`))) continue;
      const range = wants[name];
      const found = nearest(p, name);
      // Something nearer than `l` still shadows it for this package.
      if (found && found.length > under(l, name).length) continue;
      if (found && satisfies(placed.get(found)!.version, range) && !satisfies(version, range)) return false;
    }
    return true;
  };
  while (queue.length) {
    const { loc, deps } = queue.shift()!;
    for (const name of Object.keys(deps).sort()) {
      if (!NAME.test(name)) fail(`bad dependency name ${JSON.stringify(name)}`);
      const range = deps[name];
      // Node resolves from the nearest node_modules up: reuse what that finds
      // if it satisfies.
      const found = nearest(loc, name);
      if (found && satisfies(placed.get(found)!.version, range)) continue;
      const meta = await registry.packument(name);
      const version = pick(meta?.versions ?? {}, range, meta?.["dist-tags"]?.latest, node, name);
      if (!version) fail(`${name}: no release satisfies ${JSON.stringify(range)}`);
      // npm would install it anyway, with a warning; this doesn't.
      if (!engineOk(`${name}@${version}`, meta?.versions?.[version], node)) fail(`${name}: no release satisfying ${JSON.stringify(range)} runs on Node ${node}`);
      // Else go up from the dependent while nothing of that name is there
      // and no package below would be broken, and place it at the highest.
      let target = under(loc, name);
      for (const l of chain(loc).slice(1)) {
        const there = under(l, name);
        if (placed.has(there)) {
          // npm replaces a version that every package using it would take
          // this one instead of (then re-resolves what that drops), rather
          // than nesting; that isn't modeled, so stop.
          const users = [...needs].filter(([p, wants]) => Object.hasOwn(wants, name) && nearest(p, name) === there);
          if (users.every(([, wants]) => satisfies(version, wants[name]))) {
            fail(`${name}: npm would replace ${there}@${placed.get(there)!.version} with ${version}, which this resolver doesn't model`);
          }
          break;
        }
        if (!fits(l, name, version)) break;
        target = there;
      }
      if (placed.has(target)) fail(`${name}: two versions at ${target}`);
      const doc = await registry.version(name, version);
      placed.set(target, checkNpmVersion(registryUrl, name, version, doc));
      if (placed.size > MAX_MODULES) fail(`more than ${MAX_MODULES} packages in the dependency tree`);
      const own = dependenciesOf(doc);
      needs.set(target, own);
      optional.set(target, optionalPeersOf(doc));
      queue.push({ loc: target, deps: own });
    }
  }
  for (const [loc, wants] of optional) {
    for (const [name, range] of Object.entries(wants)) {
      const found = nearest(loc, name);
      if (found && !satisfies(placed.get(found)!.version, range)) {
        fail(`${found}@${placed.get(found)!.version} isn't the ${JSON.stringify(range)} that ${loc || "the package"} takes as an optional peer`);
      }
    }
  }
  return Object.fromEntries([...placed.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
