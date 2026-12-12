// Where each package's releases come from, shared by the updater and tests.
// Pure data and string helpers: no Node-only APIs.

/** GitHub-released packages: the repo and the asset each system needs. */
export const GITHUB: Record<string, { repo: string; wanted: Record<string, string>; licenses?: string[] }> = {
  // The musl builds are static; the glibc ones would need patching.
  "agent-browser": {
    repo: "vercel-labs/agent-browser",
    wanted: {
      "x86_64-linux": "agent-browser-linux-musl-x64",
      "aarch64-linux": "agent-browser-linux-musl-arm64",
    },
  },
};

/** A pin's version from its release tag ("v1.2.3", "boat-cli-v1.0.112"). */
export const versionOfTag = (tag: string) => tag.replace(/^(boat-cli-|rust-)?v/, "");

/** The vendors' own version pointers (the updater's resolvers read the same). */
export const VENDOR_URLS = {
  boat: "https://boat.dev/api/boat/cli/version",
  coderabbit: "https://cli.coderabbit.ai/releases",
  sail: "https://cli.sailresearch.com",
  sprite: "https://sprites.dev/dl/client",
  npm: "https://registry.npmjs.org",
  pypi: "https://pypi.org/pypi",
} as const;

/** boat (boat.dev's sandbox CLI): its own update endpoint names the prod
 * version per platform, and the files are GitHub release assets. Its tags
 * mix prod, staging and region builds, so the tag list is never used. */
export const BOAT = {
  repo: "ariana-dot-dev/agent-server",
  platforms: { "x86_64-linux": "linux-x64", "aarch64-linux": "linux-arm64" } as Record<string, string>,
  endpoint: (platform: string) => `${VENDOR_URLS.boat}?platform=${platform}&channel=prod`,
};

/** CodeRabbit CLI: version pointer + signed SHA256SUMS manifest on
 * cli.coderabbit.ai. */
export const CODERABBIT = {
  baseUrl: VENDOR_URLS.coderabbit,
  platforms: {
    "x86_64-linux": "coderabbit-linux-x64.zip",
    "aarch64-linux": "coderabbit-linux-arm64.zip",
  } as Record<string, string>,
  keyPath: "keys/coderabbit-release.pem",
  /** The pointer to the newest release: a bare version, sometimes a nightly's. */
  latest: `${VENDOR_URLS.coderabbit}/latest/VERSION`,
};

/** Sail CLI (Sail Research's Sailboxes): the stable pointer, and per release
 * a glibc tarball per target with a bare-hash `.sha256` sidecar (published
 * before the pointer moves, says the vendor's installer). */
export const SAIL = {
  baseUrl: VENDOR_URLS.sail,
  latest: `${VENDOR_URLS.sail}/stable.txt`,
  /** PyPI's record of the `sail` wheel, which declares the license. */
  pypi: (version: string) => `${VENDOR_URLS.pypi}/sail/${version}/json`,
  platforms: {
    "x86_64-linux": "sail-x86_64-unknown-linux-gnu.tar.gz",
    "aarch64-linux": "sail-aarch64-unknown-linux-gnu.tar.gz",
  } as Record<string, string>,
};

/** Sprite CLI (Fly.io Sprites): the release channel's pointer, and per
 * release a manifest.json naming each platform's static binary and its
 * SHA-256. */
export const SPRITE = {
  baseUrl: VENDOR_URLS.sprite,
  latest: `${VENDOR_URLS.sprite}/latest`,
  manifest: (version: string) => `${VENDOR_URLS.sprite}/${version}/manifest.json`,
  platforms: { "x86_64-linux": "linux-x86_64", "aarch64-linux": "linux-aarch64" } as Record<string, string>,
};

/** A sprite release version: its date (YYYY-MM-DD), with an optional `.N`
 * for a second build that day; or null. */
export const spriteVersion = (v: unknown): string | null =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}(\.\d+)?$/.test(v.trim()) ? v.trim() : null;

/** freestyle (Freestyle's VM CLI): an npm package, pinned with its dependency
 * tree. `distTags` is the small document the watcher polls. */
export const FREESTYLE = {
  name: "freestyle",
  registry: VENDOR_URLS.npm,
  distTags: `${VENDOR_URLS.npm}/-/package/freestyle/dist-tags`,
};

/** A version string as a vendor may publish it, or null. */
export const plausibleVersion = (v: unknown): string | null =>
  typeof v === "string" && /^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(v.trim()) ? v.trim() : null;

/** A plain X.Y.Z release version, or null: the only kind boat, coderabbit,
 * sail and freestyle are pinned at (a nightly or a prerelease isn't one). */
export const plainVersion = (v: unknown): string | null =>
  typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v.trim()) ? v.trim() : null;

/** Compare two dotted-numeric versions, or two of sprite's release dates
 * (YYYY-MM-DD[.N]); null if they aren't both one kind. */
export function compareVersions(a: string, b: string): number | null {
  const dates = spriteVersion(a) !== null && spriteVersion(b) !== null;
  const pa = (dates ? a.replaceAll("-", ".") : a).split("."), pb = (dates ? b.replaceAll("-", ".") : b).split(".");
  if (!pa.every((x) => /^\d+$/.test(x)) || !pb.every((x) => /^\d+$/.test(x))) return null;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = Number(pa[i] ?? 0) - Number(pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** NixOS channels, for agent-browser's browser pins (scripts/lib/browserpins.ts).
 * Releases are YY.05 and YY.11. */
export const NIXOS_UNSTABLE = "nixos-unstable";
export const channelUrl = (channel: string) => `https://channels.nixos.org/${channel}`;

/** The release after nixos-YY.05 is nixos-YY.11, after YY.11 (YY+1).05. */
export function nextRelease(channel: string): string {
  const m = /^nixos-(\d\d)\.(05|11)$/.exec(channel);
  if (!m) throw new Error(`not a NixOS release channel: ${channel}`);
  return m[2] === "05" ? `nixos-${m[1]}.11` : `nixos-${String(Number(m[1]) + 1).padStart(2, "0")}.05`;
}

/** The release before it. */
export function previousRelease(channel: string): string {
  const m = /^nixos-(\d\d)\.(05|11)$/.exec(channel);
  if (!m) throw new Error(`not a NixOS release channel: ${channel}`);
  return m[2] === "11" ? `nixos-${m[1]}.05` : `nixos-${String(Number(m[1]) - 1).padStart(2, "0")}.11`;
}

/** The newest release whose month has come (it may still be in beta). */
export function latestRelease(now: Date): string {
  const yy = now.getUTCFullYear() % 100, month = now.getUTCMonth() + 1;
  const pad = (n: number) => String(n).padStart(2, "0");
  return month >= 11 ? `nixos-${pad(yy)}.11` : month >= 5 ? `nixos-${pad(yy)}.05` : `nixos-${pad(yy - 1)}.11`;
}

/** Released: the channel redirects to a target without "beta" (during the
 * beta it redirects to nixos-YY.MMbeta...; before, it's a 404). */
export const isReleased = (status: number, location: string | null) =>
  status >= 300 && status < 400 && !!location && !/beta/i.test(location.split("/").pop() ?? "");
