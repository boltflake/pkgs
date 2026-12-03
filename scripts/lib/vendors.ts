// Pins for packages not released on GitHub. Hashes come from the vendor's
// signed checksum manifest; nothing large is downloaded.
import { verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CODERABBIT, plausibleVersion } from "../../shared/sources.ts";
import { allInOrder, checksumsFor, fail, getBytes, getResponse, ROOT, sha256Hex, sri, SYSTEMS, type Asset, type Pin, type Released } from "./util.ts";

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

export type Resolver = (version: string | null, previous: Pin | null, auto?: Auto) =>
  Promise<{ version: string; assets: Record<string, Asset>; released?: Released }>;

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
  readKey: () => readFileSync(join(ROOT, CODERABBIT.keyPath), "utf8"),
};

const coderabbit: Resolver = async (version, _previous, auto) => {
  let movedAt: string | null = null;
  if (version === null) {
    const latest = await io.getResponse(`${CODERABBIT.baseUrl}/latest/VERSION`);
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

export const VENDORS: Record<string, Resolver> = {
  coderabbit,
};

export async function buildVendorPin(name: string, version: string | null, previous: Pin | null, auto?: Auto): Promise<Pin> {
  const resolver = VENDORS[name] ?? fail(`unknown vendor ${name}`);
  const { version: v, assets, released } = await resolver(version, previous, auto);
  const systems = Object.keys(assets).sort();
  if (systems.join() !== [...SYSTEMS].sort().join()) fail(`${name}: expected assets for ${SYSTEMS.join(", ")}, got ${systems.join(", ")}`);
  return { name, version: v, assets, ...(released ? { released } : {}) };
}
