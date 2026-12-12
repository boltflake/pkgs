// Pins for packages not released on GitHub. Hashes come from the vendor's
// checksum manifest (signed, for coderabbit) or the npm registry's integrity;
// nothing large is downloaded.
import { verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CODERABBIT, FREESTYLE, plausibleVersion, plainVersion, SAIL, SPRITE, spriteVersion } from "../../shared/sources.ts";
import { checkNpmVersion, dependenciesOf, engineOk, optionalPeersOf, resolveTree, type Registry, type VersionDoc } from "./npm.ts";
import { allInOrder, checksumsFor, fail, getBytes, getResponse, request, ROOT, run, sha256Hex, sri, SYSTEMS, type Asset, type Module, type Pin, type Released } from "./util.ts";

/** How the updater calls a resolver; pin.ts (by hand) passes none. */
export interface Auto {
  /** True if an open issue holds this version (and this isn't a retry). */
  held: (version: string) => boolean;
}

/** A resolver found nothing to pin and says why, without downloading. */
export class Skip extends Error {
  kind: "held" | "integrity";
  version: string;
  constructor(kind: "held" | "integrity", version: string, detail: string) {
    super(detail);
    this.kind = kind;
    this.version = version;
  }
}

export interface Resolved {
  version: string;
  assets: Record<string, Asset>;
  released?: Released;
  /** An npm package's license and dependency tree (scripts/lib/npm.ts). */
  license?: string;
  modules?: Record<string, Module>;
}

export type Resolver = (version: string | null, previous: Pin | null, auto?: Auto) => Promise<Resolved>;

export function checkVersion(v: string | null | undefined): string {
  if (!v || plausibleVersion(v) !== v) fail(`unexpected version string ${JSON.stringify(v)}`);
  return v;
}

/** The one SHA-256 a checksum file gives for `asset`: a bare hash (if bare),
 * or "<hash>  <name>" lines (with optional "./" prefix). Missing or
 * conflicting entries are an error. */
export function checksumFromFile(text: string, asset: string, bare = false): string {
  const matches = checksumsFor(text, asset, bare);
  if (new Set(matches).size !== 1) fail(`checksum file has ${matches.length ? "conflicting" : "no"} entries for ${asset}`);
  return matches[0];
}

/** An HTTP date ("Mon, 23 Nov 2026 21:34:39 GMT") as ISO, or null when it
 * isn't one: it must read back the same, so "31 Feb" isn't 3 March. */
export const httpDate = (s: string | null) => {
  const d = new Date(s ? Date.parse(s) : NaN);
  return Number.isFinite(d.getTime()) && d.toUTCString() === s ? d.toISOString() : null;
};

/** Verify CodeRabbit's ECDSA P-256 / SHA-256 DER signature over SHA256SUMS. */
export function verifyCoderabbitSignature(sumsBytes: Buffer, sigBytes: Buffer, publicKeyPem: string): boolean {
  try {
    return verify("sha256", sumsBytes, publicKeyPem, sigBytes);
  } catch {
    return false;
  }
}

/** Parse and verify a CodeRabbit release from fetched VERSION, SHA256SUMS,
 * and SHA256SUMS.sig bytes. Pure apart from the public key PEM argument, so
 * unit tests can exercise every failure mode offline. */
export function resolveCoderabbitRelease(
  v: string,
  versionBytes: Buffer,
  sumsBytes: Buffer,
  sigBytes: Buffer,
  publicKeyPem: string,
  movedAt: string | null = null,
): { version: string; assets: Record<string, Asset>; released?: Released } {
  if (!/^\d+\.\d+\.\d+$/.test(v)) fail(`coderabbit version ${JSON.stringify(v)} is not a stable X.Y.Z release`);
  if (!verifyCoderabbitSignature(sumsBytes, sigBytes, publicKeyPem)) {
    throw new Skip("integrity", v, `coderabbit ${v}: SHA256SUMS signature failed verification against ${CODERABBIT.keyPath}`);
  }
  const versionText = versionBytes.toString("utf8").trim();
  if (versionText !== v) {
    throw new Skip("integrity", v, `coderabbit ${v}: ${v}/VERSION says ${JSON.stringify(versionText)}`);
  }
  const sumsText = sumsBytes.toString("utf8");
  const expectedVersionHash = checksumFromFile(sumsText, "VERSION", false);
  const actualVersionHash = sha256Hex(versionBytes);
  if (actualVersionHash !== expectedVersionHash) {
    throw new Skip("integrity", v, `coderabbit ${v}: VERSION hash ${actualVersionHash} doesn't match signed SHA256SUMS (${expectedVersionHash})`);
  }
  const base = `${CODERABBIT.baseUrl}/${v}`;
  const checksumSource = `${base}/SHA256SUMS`;
  const assets: Record<string, Asset> = {};
  for (const [system, file] of Object.entries(CODERABBIT.platforms)) {
    const hex = checksumFromFile(sumsText, file, false);
    assets[system] = {
      url: `${base}/${file}`,
      hash: sri("sha256", hex),
      checksumSource,
    };
  }
  const published = httpDate(movedAt);
  const released: Released | undefined = published ? { at: published, kind: "published" } : undefined;
  return { version: v, assets, ...(released ? { released } : {}) };
}

/** Indirection so tests can replace network fetches and key reads. */
export const io = {
  getResponse,
  getBytes,
  /** JSON, asking for a content type (npm's abbreviated metadata). */
  getJson: async (url: string, accept?: string): Promise<any> => JSON.parse((await request(url, { accept })).toString("utf8")),
  readKey: () => readFileSync(join(ROOT, CODERABBIT.keyPath), "utf8"),
  /** The version of Node the flake's nixpkgs packages (freestyle runs on it). */
  nodeVersion: () => run("nix", ["eval", "--raw", "--inputs-from", ROOT, "nixpkgs#nodejs.version"], { cwd: ROOT, timeout: 5 * 60_000 }),
};

const coderabbit: Resolver = async (version, _previous, auto) => {
  let movedAt: string | null = null;
  if (version === null) {
    const latest = await io.getResponse(CODERABBIT.latest);
    version = latest.body.toString("utf8").trim();
    movedAt = latest.headers.get("last-modified");
  }
  const v = version.trim();
  if (!/^\d+\.\d+\.\d+$/.test(v)) fail(`coderabbit version ${JSON.stringify(v)} is not a stable X.Y.Z release`);
  if (auto && auto.held(v)) throw new Skip("held", v, "an open issue holds this version");
  const base = `${CODERABBIT.baseUrl}/${v}`;
  const [versionBytes, sumsBytes, sigBytes] = await allInOrder([
    io.getBytes(`${base}/VERSION`),
    io.getBytes(`${base}/SHA256SUMS`),
    io.getBytes(`${base}/SHA256SUMS.sig`),
  ]);
  return resolveCoderabbitRelease(v, versionBytes, sumsBytes, sigBytes, io.readKey(), movedAt);
};

/** The stable pointer's version and when it moved (Last-Modified), or the
 * version asked for. */
async function pointer(url: string, version: string | null): Promise<{ version: string; movedAt: string | null }> {
  if (version !== null) return { version: version.trim(), movedAt: null };
  const latest = await io.getResponse(url);
  return { version: latest.body.toString("utf8").trim(), movedAt: latest.headers.get("last-modified") };
}

/** Sail CLI: stable.txt names the release; each target's tarball hash comes
 * from its `.sha256` sidecar (a bare hash). The CLI ships no license file;
 * its license is the one PyPI's `sail` wheels of the same version declare,
 * which must still be Apache-2.0, as pkgs/sail/package.nix says, and there
 * must be such a wheel for each Linux target. That the wheels carry the same
 * binary was checked by hand for 0.23.0, not per release: it would mean
 * downloading them. */
export async function resolveSail(version: string | null, auto?: Auto): Promise<Resolved> {
  const { version: v, movedAt } = await pointer(SAIL.latest, version);
  if (plainVersion(v) !== v) fail(`sail version ${JSON.stringify(v)} is not a stable X.Y.Z release`);
  if (auto && auto.held(v)) throw new Skip("held", v, "an open issue holds this version");
  const systems = Object.entries(SAIL.platforms);
  const pypi = await io.getJson(SAIL.pypi(v));
  const home = String(pypi?.info?.project_urls?.Homepage ?? "");
  if (pypi?.info?.name !== "sail" || pypi?.info?.version !== v || !/^https:\/\/([a-z0-9-]+\.)*sailresearch\.com(\/|$)/.test(home)) {
    fail(`sail ${v}: ${SAIL.pypi(v)} is not Sail Research's sail ${v}`);
  }
  const license = pypi.info.license_expression;
  if (license !== "Apache-2.0") fail(`sail ${v}: PyPI says its license is ${JSON.stringify(license)}, not Apache-2.0; review pkgs/sail/package.nix`);
  const wheels = (Array.isArray(pypi.urls) ? pypi.urls : []).filter((u: any) => u?.packagetype === "bdist_wheel").map((u: any) => String(u.filename));
  for (const arch of ["x86_64", "aarch64"]) {
    if (!wheels.some((f: string) => f.startsWith(`sail-${v}-`) && /manylinux/.test(f) && f.endsWith(`_${arch}.whl`))) fail(`sail ${v}: PyPI has no Linux ${arch} wheel for the license to come from`);
  }
  const sums = await allInOrder(systems.map(([, file]) => io.getBytes(`${SAIL.baseUrl}/v${v}/${file}.sha256`)));
  const assets: Record<string, Asset> = {};
  for (const [i, [system, file]] of systems.entries()) {
    const url = `${SAIL.baseUrl}/v${v}/${file}`;
    assets[system] = { url, hash: sri("sha256", checksumFromFile(sums[i].toString("utf8"), file, true)), checksumSource: `${url}.sha256` };
  }
  const published = httpDate(movedAt);
  return { version: v, assets, ...(published ? { released: { at: published, kind: "published" as const } } : {}) };
}

/** Sprite CLI: the release channel's pointer names the version, and that
 * version's manifest.json each platform's binary, its SHA-256 and where it's
 * downloaded from (which must be sprites.dev's own versioned URL). */
export async function resolveSprite(version: string | null, auto?: Auto): Promise<Resolved> {
  const { version: v } = await pointer(SPRITE.latest, version);
  if (spriteVersion(v) !== v) fail(`sprite version ${JSON.stringify(v)} is not a release date (YYYY-MM-DD)`);
  if (auto && auto.held(v)) throw new Skip("held", v, "an open issue holds this version");
  const manifestUrl = SPRITE.manifest(v);
  let m: any;
  try {
    m = JSON.parse((await io.getBytes(manifestUrl)).toString("utf8"));
  } catch (e: any) {
    fail(`sprite ${v}: ${manifestUrl}: ${e?.message ?? e}`);
  }
  if (m?.name !== "sprite" || m?.version !== v) fail(`sprite ${v}: the manifest is for ${JSON.stringify(m?.name)} ${JSON.stringify(m?.version)}`);
  const assets: Record<string, Asset> = {};
  for (const [system, platform] of Object.entries(SPRITE.platforms)) {
    const p = m.platforms?.[platform];
    if (!p) fail(`sprite ${v}: the manifest has no ${platform} build`);
    if (p.hash !== "sha256" || !/^[0-9a-f]{64}$/.test(p.digest ?? "")) fail(`sprite ${v}: ${platform} has no sha256 digest`);
    if (p.path !== "sprite") fail(`sprite ${v}: ${platform}'s binary is ${JSON.stringify(p.path)}, not sprite`);
    const url = `${SPRITE.baseUrl}/${v}/sprite-${platform}`;
    const urls = (Array.isArray(p.providers) ? p.providers : []).map((x: any) => x?.url);
    if (!urls.includes(url)) fail(`sprite ${v}: ${platform} isn't offered at ${url} (${JSON.stringify(urls)})`);
    assets[system] = { url, hash: sri("sha256", p.digest), checksumSource: manifestUrl };
  }
  const at = typeof m.released_at === "string" && Number.isFinite(Date.parse(m.released_at)) ? new Date(m.released_at).toISOString() : null;
  return { version: v, assets, ...(at ? { released: { at, kind: "published" as const } } : {}) };
}

const ABBREVIATED = "application/vnd.npm.install-v1+json";

/** The npm registry through io: abbreviated metadata for picking versions,
 * each picked version's own document for its license, scripts and dist. */
export const npmRegistry = (base: string): Registry => ({
  packument: (name) => io.getJson(`${base}/${name}`, ABBREVIATED),
  version: (name, version) => io.getJson(`${base}/${name}/${version}`),
});

/** freestyle: the npm `latest` tag, a plain X.Y.Z only, with its tarball and
 * its dependency tree pinned (scripts/lib/npm.ts). The tree is resolved when
 * a version is first pinned and kept while the version stays, so a pin moves
 * with freestyle's releases, not with its dependencies', unless nixpkgs'
 * Node moves past what a package in it supports. Versions are picked for the
 * Node the flake's nixpkgs packages, which runs it, so both systems get the
 * same files. */
export async function resolveFreestyle(version: string | null, previous: Pin | null, auto?: Auto): Promise<Resolved> {
  const { name, registry } = FREESTYLE;
  const doc = await io.getJson(`${registry}/${name}`);
  const v = (version ?? doc?.["dist-tags"]?.latest ?? "").trim();
  if (plainVersion(v) !== v) fail(`freestyle version ${JSON.stringify(v)} is not a stable X.Y.Z release`);
  if (auto && auto.held(v)) throw new Skip("held", v, "an open issue holds this version");
  const own: VersionDoc = doc?.versions?.[v] ?? fail(`freestyle ${v} isn't on the registry`);
  const { url, hash, license } = checkNpmVersion(registry, name, v, own);
  const deps = dependenciesOf(own);
  const node = io.nodeVersion();
  if (!engineOk(`freestyle@${v}`, own, node)) fail(`freestyle ${v} needs Node ${JSON.stringify(own.engines?.node)}; nixpkgs has ${node}`);
  // The pinned tree stays while every package in it still runs on nixpkgs'
  // Node; when one doesn't (Node moved), the tree is resolved again.
  const runs = (m: Module) => engineOk(`${m.url}`, { engines: { node: m.engines } }, node);
  const kept = previous && previous.version === v && previous.license === license && Object.values(previous.modules ?? {}).every(runs)
    ? previous.modules : undefined;
  const modules = kept ?? await resolveTree(registry, deps, npmRegistry(registry), node, optionalPeersOf(own));
  const assets = Object.fromEntries(SYSTEMS.map((s) => [s, { url, hash }]));
  const t = doc?.time?.[v];
  const at = typeof t === "string" && Number.isFinite(Date.parse(t)) ? new Date(t).toISOString() : null;
  return { version: v, assets, license, modules, ...(at ? { released: { at, kind: "published" as const } } : {}) };
}

export const VENDORS: Record<string, Resolver> = {
  coderabbit,
  freestyle: (version, previous, auto) => resolveFreestyle(version, previous, auto),
  sail: (version, _previous, auto) => resolveSail(version, auto),
  sprite: (version, _previous, auto) => resolveSprite(version, auto),
};

export async function buildVendorPin(name: string, version: string | null, previous: Pin | null, auto?: Auto): Promise<Pin> {
  const resolver = VENDORS[name] ?? fail(`unknown vendor ${name}`);
  const { version: v, assets, released, license, modules } = await resolver(version, previous, auto);
  const systems = Object.keys(assets).sort();
  if (systems.join() !== [...SYSTEMS].sort().join()) fail(`${name}: expected assets for ${SYSTEMS.join(", ")}, got ${systems.join(", ")}`);
  return { name, version: v, assets, ...(license ? { license } : {}), ...(modules ? { modules } : {}), ...(released ? { released } : {}) };
}
