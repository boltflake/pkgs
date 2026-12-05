// The status page's data (scripts/status.ts), its live view
// (scripts/status-live.ts), its reads (scripts/ci/status-reads.ts) and its
// HTML (scripts/status-page.ts).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { issuesOf, runsOf } from "../scripts/ci/status-reads.ts";
import { stateMarkerOf } from "../scripts/ci/issues.ts";
import type { Pin } from "../scripts/lib/util.ts";
import { readHealth } from "../scripts/lib/watcher-health.ts";
import { liveView } from "../scripts/status-live.ts";
import { badge, duration, page } from "../scripts/status-page.ts";
import { build, cacheOf, decide, identity, publishedAt, rowOf, timing, type Policy } from "../scripts/status.ts";

// Fixed synthetic pins so tests never break when versions/*.json advances.
const FIXTURE_PINS: Record<string, Pin & Record<string, any>> = {
  "agent-browser": {
    name: "agent-browser",
    version: "0.45.0",
    tag: "v0.45.0",
    released: { at: "2026-11-25T20:44:03.000Z", kind: "published" },
    assets: {
      "x86_64-linux": { url: "https://github.com/vercel-labs/agent-browser/releases/download/v0.45.0/agent-browser-linux-musl-x64", hash: "sha256-0" },
    },
  },
  boat: {
    name: "boat",
    version: "1.0.112",
    tag: "boat-cli-v1.0.112",
    released: { at: "2026-11-29T07:24:21.000Z", kind: "published" },
    assets: {
      "x86_64-linux": { url: "https://github.com/ariana-dot-dev/agent-server/releases/download/boat-cli-v1.0.112/boat-linux-x64", hash: "sha256-0" },
    },
  },
  "browser-stable": {
    name: "browser-stable",
    version: "ddb397fda8b255035d717e1d2b9170f57a8edfc7",
    channel: "nixos-26.11",
    rev: "ddb397fda8b255035d717e1d2b9170f57a8edfc7",
    chromium: "158.0.8127.88",
    released: { at: "2026-12-02T14:42:42.933Z", kind: "seen" },
    browsers: {
      chromium: { version: "158.0.8127.88", unavailable: {} },
      "google-chrome": { version: "158.0.8127.107", unavailable: {} },
    },
    assets: {},
  },
  "browser-unstable": {
    name: "browser-unstable",
    version: "58d0d3e9d527ca7263be6a45d1f86eacdc700dab",
    channel: "nixos-unstable",
    rev: "58d0d3e9d527ca7263be6a45d1f86eacdc700dab",
    chromium: "158.0.8127.88",
    released: { at: "2026-11-28T06:36:38.257Z", kind: "seen" },
    browsers: {
      chromium: { version: "158.0.8127.88", unavailable: {} },
      "google-chrome": { version: "158.0.8127.88", unavailable: {} },
    },
    assets: {},
  },
  coderabbit: {
    name: "coderabbit",
    version: "0.9.7",
    released: { at: "2026-11-24T11:09:17.000Z", kind: "published" },
    assets: {},
  },
};
const pin = (name: string): Pin => structuredClone(FIXTURE_PINS[name]);
const NAMES = ["agent-browser", "boat", "browser-stable", "browser-unstable", "coderabbit"];
const policy: Policy = { allowlist: ["boat", "agent-browser"], unfree: ["coderabbit"], cache: null };
const now = new Date(Date.UTC(2026, 11, 3, 12, 0));
const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
const health = (entries: Record<string, [string, number]>, sources: Record<string, unknown> = {}) => readHealth({
  state: { written: ago(1), sources, dispatch: { pending: false },
    entries: Object.fromEntries(Object.entries(entries).map(([k, [version, min]]) => [k, { version, firstSeen: ago(min) }])) },
}, now);

describe("status page data", () => {
  it("says each package's license and cache, and never offers coderabbit from a cache", () => {
    const rows = NAMES.map((n) => rowOf(pin(n), { at: "2026-12-01T00:00:00.000Z", commit: "c".repeat(40), added: false }, policy));
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    assert.deepEqual([by.boat.license, by.boat.cache, by.boat.gap], ["free", "binary cache not enabled yet", 146139]);
    assert.equal(rowOf(pin("boat"), { at: "2026-12-01T00:00:00.000Z", commit: "c".repeat(40), added: true }, policy).gap, null, "a pin's first commit is no delivery");
    assert.equal(by["browser-unstable"].license, null);
    assert.deepEqual([by.coderabbit.license, by.coderabbit.cache], ["unfree", "never in a binary cache: downloaded from the vendor"]);
    assert.equal(rowOf(pin("boat"), null, { ...policy, cache: "boltflake-pkgs.cachix.org" }).cache, "cached at boltflake-pkgs.cachix.org");
    // Unfree wins over a mistaken allowlist entry.
    assert.match(rowOf(pin("coderabbit"), null, { ...policy, allowlist: ["coderabbit"], cache: "x.cachix.org" }).cache, /^never/);
    const browsers = by["browser-unstable"].browsers!;
    assert.deepEqual(browsers.map((b) => b.name), ["ungoogled-chromium", "chromium", "google-chrome"]);
    assert.match(browsers[2].cache, /unfree, never cached/);
    assert.equal(by["browser-unstable"].version, "nixos-unstable");
    assert.equal(by.boat.notes, "https://github.com/ariana-dot-dev/agent-server/releases/tag/boat-cli-v1.0.112");
  });

  it("reads the cache's address from lib/cache.nix only when a key is set", () => {
    assert.equal(cacheOf('rec {\n  name = "boltflake-pkgs";\n  publicKey = null;\n}'), null);
    assert.equal(cacheOf('rec {\n  name = "boltflake-pkgs";\n  publicKey = "boltflake-pkgs.cachix.org-1:abc=";\n}'), "boltflake-pkgs.cachix.org");
  });

  it("measures the release-to-main gap, and leaves an impossible one unknown", () => {
    const released = { at: "2026-11-29T07:24:21.000Z", kind: "published" as const };
    assert.deepEqual(timing(released, { at: "2026-11-29T08:00:21.000Z" }), { released, gap: 2160 });
    assert.deepEqual(timing(released, { at: "2026-11-29T07:00:00.000Z" }), { released: null, gap: null });
    assert.deepEqual(timing(undefined, { at: "2026-11-29T08:00:00.000Z" }), { released: null, gap: null });
    assert.deepEqual([duration(2160), duration(3 * 3600 + 5 * 60), duration(52 * 3600)], ["36 min", "3 h 5 min", "2 d 4 h"]);
  });

  it("dates a version from the first commit of its present stay on main", () => {
    const dir = mkdtempSync(join(tmpdir(), "status-"));
    const g = (args: string[], date?: string) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", ...args],
      { encoding: "utf8", env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } }).trim();
    try {
      g(["init", "-q", "-b", "main"]);
      mkdirSync(join(dir, "versions"));
      const commit = (file: string, value: unknown, day: number) => {
        writeFileSync(join(dir, "versions", file), JSON.stringify(value));
        g(["add", "."]);
        g(["commit", "-q", "-m", "x"], `2026-12-0${day}T00:00:00Z`);
        return g(["rev-parse", "HEAD"]);
      };
      const browsers = (rev: string, chromium: string) => ({ name: "browser-unstable", version: rev, channel: "nixos-unstable", rev, chromium, assets: {} });
      commit("boat.json", { name: "boat", version: "1.0.111", assets: {} }, 1);
      const second = commit("boat.json", { name: "boat", version: "1.0.112", assets: {} }, 2);
      commit("boat.json", { name: "boat", version: "1.0.112", assets: {}, tag: "a detail" }, 3);
      const first = commit("browser-unstable.json", browsers("a".repeat(40), "158.0"), 4);
      commit("browser-unstable.json", browsers("b".repeat(40), "158.0"), 5);
      const run = <T>(fn: () => T): T => {
        const cwd = process.cwd();
        process.chdir(dir);
        try { return fn(); } finally { process.chdir(cwd); }
      };
      assert.deepEqual(run(() => publishedAt("HEAD", "boat", "1.0.112")), { at: "2026-12-02T00:00:00.000Z", commit: second, added: false });
      // A browser pin's weekly move with the same browsers is the same stay.
      assert.deepEqual(run(() => publishedAt("HEAD", "browser-unstable", identity(browsers("b".repeat(40), "158.0") as any))), { at: "2026-12-04T00:00:00.000Z", commit: first, added: true });
      assert.equal(run(() => publishedAt("HEAD", "coderabbit", "0.9.7")), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds the same site from the same data, and deploys only what changed", () => {
    const rows = NAMES.map((n) => rowOf(pin(n), null, policy));
    const live = liveView(NAMES.map(pin), health({ boat: ["1.0.112", 5] }), [], [], "boltflake/pkgs");
    const built = build(rows, live);
    assert.deepEqual(build(rows, live), built);
    assert.deepEqual(Object.keys(built.files).sort(), ["badges/agent-browser.svg", "badges/boat.svg", "badges/coderabbit.svg", "index.html", "status.json"]);
    assert.deepEqual(JSON.parse(built.files["status.json"]), built.status);
    assert.deepEqual(decide(built.status, null, false), { deploy: true, fail: false });
    assert.deepEqual(decide(built.status, built.status, false), { deploy: false, fail: false });
    const plain = build(rows, null);
    assert.equal(plain.status.releaseDigest, built.status.releaseDigest);
    assert.deepEqual(decide(plain.status, built.status, false), { deploy: true, fail: false }, "before the watcher exists the plain view is the site");
    assert.deepEqual(decide(plain.status, built.status, true), { deploy: false, fail: true }, "an outage doesn't flip the site to the plain view");
    const moved = build([rowOf({ ...pin("boat"), version: "1.0.113" }, null, policy), ...rows.slice(1)], null);
    assert.deepEqual(decide(moved.status, built.status, true), { deploy: true, fail: false }, "a new pin deploys even during one");
  });
});

describe("status page live view", () => {
  const pins = NAMES.map(pin);
  const state = (h: ReturnType<typeof health>, runs: any[] = [], issues: any[] = []) => liveView(pins, h, runs, issues, "boltflake/pkgs")!.states;
  const open = (number: number, kind: string, pkg: string, version: string | null = null, channel: string | null = null) => ({ number, kind, package: pkg, channel, version });

  it("is absent without a fresh watcher reply", () => {
    assert.equal(liveView(pins, null, [], [], "boltflake/pkgs"), null);
    assert.equal(readHealth({ state: { written: ago(31), entries: {}, sources: {}, dispatch: {} } }, now), null);
  });

  it("walks a release from found through testing to up to date, or held", () => {
    assert.deepEqual(state(health({ boat: ["1.0.112", 5] })).boat, { state: "up-to-date" });
    assert.deepEqual(state(health({})).boat, { state: "not-checked" });
    assert.deepEqual(state(health({ boat: ["1.0.113", 5] }, { boat: { error: { kind: "http", message: "x", since: ago(1) } } })).boat, { state: "not-checked" },
      "a failing source's entry may be old");
    const seen = health({ boat: ["1.0.113", 5] });
    assert.deepEqual(state(seen).boat, { state: "found", version: "1.0.113", reason: "waiting for the next run", since: ago(5),
      link: "https://github.com/ariana-dot-dev/agent-server/releases/tag/boat-cli-v1.0.113" });
    assert.equal(state(seen, [{ id: 7, created: ago(30), status: "in_progress" }]).boat.reason, "queued for the next run");
    assert.deepEqual(state(seen, [{ id: 8, created: ago(4), status: "in_progress" }]).boat,
      { state: "testing", version: "1.0.113", since: ago(4), link: "https://github.com/boltflake/pkgs/actions/runs/8" });
    const held = state(seen, [{ id: 8, created: ago(4), status: "in_progress" }], [open(3, "test-failed", "boat", "1.0.113"), open(4, "test-failed", "coderabbit", "0.9.8")]);
    assert.deepEqual(held.boat, { state: "held", version: "1.0.113", reason: "tests failed", since: ago(5), link: "https://github.com/boltflake/pkgs/issues/3" });
    assert.equal(state(seen, [], [open(3, "test-failed", "boat", "1.0.111")]).boat.state, "found", "an issue about another version holds nothing");
  });

  it("shows a browser pin as up to date unless an issue holds it, with its failing optional browsers", () => {
    const h = health({ "nixos/nixos-unstable": ["f".repeat(40), 5] });
    assert.deepEqual(state(h)["browser-unstable"], { state: "up-to-date" });
    const issues = [open(5, "browser-waiting", "browser-unstable"), open(6, "browser-failed", "browser-stable", null, "google-chrome@aarch64-linux")];
    const live = liveView(pins, h, [], issues, "boltflake/pkgs")!;
    assert.deepEqual(live.states["browser-unstable"], { state: "held", reason: "waiting for Chromium or Chrome", link: "https://github.com/boltflake/pkgs/issues/5" });
    assert.deepEqual(live.states["browser-stable"], { state: "up-to-date" }, "a failing optional browser holds nothing");
    assert.deepEqual(live.variants, { "browser-stable": [{ browser: "google-chrome", system: "aarch64-linux", link: "https://github.com/boltflake/pkgs/issues/6" }] });
  });

  it("keeps only validated runs and issues from GitHub's replies", () => {
    const run = (o: object) => ({ id: 1, status: "in_progress", created_at: "2026-12-03T11:00:00Z", head_branch: "main", display_title: "update", ...o });
    assert.deepEqual(runsOf({ workflow_runs: [run({}), run({ id: 2, status: "completed" }), run({ id: 3, display_title: "update (dry run)" }),
      run({ id: 4, head_branch: "x" }), run({ id: "5" }), run({ id: 6, status: "queued", created_at: "2026-12-03T11:30:00Z" }), run({ id: 7, created_at: "soon" })] }),
      [{ id: 6, created: "2026-12-03T11:30:00.000Z", status: "queued" }, { id: 1, created: "2026-12-03T11:00:00.000Z", status: "in_progress" }]);
    assert.deepEqual(runsOf("no"), []);
    const body = (s: object) => `x\n${stateMarkerOf(s as any)}\n`;
    assert.deepEqual(issuesOf([
      { number: 2, body: body({ kind: "test-failed", package: "boat", channel: null, version: "1.0.113" }) },
      { number: 1, body: body({ kind: "browser-failed", package: "browser-stable", channel: "google-chrome@aarch64-linux", version: "a".repeat(40) }) },
      { number: 3, body: body({ kind: "<script>", package: "boat", channel: null, version: null }) },
      { number: 4, body: "a person's issue" },
      { number: 5, body: body({ kind: "integrity", package: "<b>", channel: "a b", version: "1 <i>" }) },
    ]), [
      { number: 1, kind: "browser-failed", package: "browser-stable", channel: "google-chrome@aarch64-linux", version: "a".repeat(40) },
      { number: 2, kind: "test-failed", package: "boat", channel: null, version: "1.0.113" },
      { number: 5, kind: "integrity", package: null, channel: null, version: null },
    ]);
  });
});

describe("status page HTML", () => {
  it("escapes every value and links the state to its run or issue", () => {
    const row = { name: "boat <b>", version: '1.0 "x"', notes: "https://example.org/?a=1&b=2", released: { at: "2026-11-29T07:24:21.000Z", kind: "published" as const },
      published: { at: "2026-11-29T08:00:21.000Z", commit: "c".repeat(40), added: false }, gap: 2160, license: "free" as const, cache: "cached at <cache>" };
    const live = { checked: "2026-12-03T11:59:00.000Z", variants: {},
      states: { "boat <b>": { state: "testing" as const, version: "1.1&", link: "https://example.org/run/1" } } };
    const html = page([row], live, "boltflake/pkgs");
    assert.match(html, /<h2><a href="https:\/\/example\.org\/\?a=1&amp;b=2">boat &lt;b&gt;<\/a><\/h2>/);
    assert.match(html, /1\.0 &quot;x&quot; · <span class="state testing"><a href="https:\/\/example\.org\/run\/1">testing 1\.1&amp;<\/a>/);
    assert.match(html, /released <time datetime="2026-11-29T07:24:21\.000Z">2026-11-29 07:24 UTC<\/time>.*packaged 36 min after the release/);
    assert.match(html, /Free · cached at &lt;cache&gt;/);
    assert.match(html, /Upstream last checked <time datetime="2026-12-03T11:59:00\.000Z">/);
    assert.doesNotMatch(html, /<script|<b>|<cache>/);
    assert.equal(html, page([row], live, "boltflake/pkgs"));
    assert.match(page([row], null, "boltflake/pkgs"), /No live reading of upstream/);
  });

  it("lists a browser pin's browsers with what is unavailable or failing", () => {
    const p = pin("browser-stable") as any;
    const row = rowOf({ ...p, browsers: { ...p.browsers, chromium: { ...p.browsers.chromium, unavailable: { "aarch64-linux": "not cached" } } } }, null, policy);
    const live = { checked: "2026-12-03T11:59:00.000Z", states: {}, variants: { "browser-stable": [{ browser: "google-chrome", system: "x86_64-linux", link: "https://example.org/issues/6" }] } };
    const html = page([row], live, "boltflake/pkgs");
    assert.match(html, /<li>ungoogled-chromium 158\.0\.8127\.88 · from cache\.nixos\.org<\/li>/);
    assert.match(html, /<li>chromium 158\.0\.8127\.88 · from cache\.nixos\.org · unavailable on aarch64-linux<\/li>/);
    assert.match(html, /<li>google-chrome [0-9.]+ · unfree, never cached: downloaded from Google · <a href="https:\/\/example\.org\/issues\/6">failing on x86_64-linux<\/a><\/li>/);
  });

  it("draws a badge wide enough for its text", () => {
    const svg = badge("agent-browser", "0.45.0");
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="20" role="img" aria-label="agent-browser: 0\.45\.0">/);
    assert.ok(Number(/width="(\d+)"/.exec(svg)![1]) > Number(/width="(\d+)"/.exec(badge("boat", "1"))![1]));
  });
});
