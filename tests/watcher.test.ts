// The release watcher (watcher/src/watcher.ts) against a fake fetch and KV.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ROOT } from "../scripts/lib/util.ts";
import { BOAT, CODERABBIT, FREESTYLE, SAIL, SPRITE } from "../shared/sources.ts";
import { disabledWorkflow, health, HEARTBEAT_MS, KEY, MAX_BACKOFF_MS, run, type Env, type KV } from "../watcher/src/watcher.ts";

const t0 = new Date(Date.UTC(2026, 11, 3, 12, 1));
const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);

class FakeKV implements KV {
  data = new Map<string, string>();
  reads = 0;
  writes = 0;
  failWrites = false;
  async get(k: string) { this.reads++; return this.data.get(k) ?? null; }
  async put(k: string, v: string) {
    if (this.failWrites) throw new Error("quota");
    this.writes++;
    this.data.set(k, v);
  }
}
const env = (kv: FakeKV): Env => ({ STATE: kv, GITHUB_TOKEN: "t", HEALTH_TOKEN: "h", REPO: "boltflake/pkgs", CF_VERSION: { id: "v1" } });

/** The world: versions upstream, and how each URL answers. */
function world() {
  const w = {
    browser: "v0.45.0", complete: true, prerelease: false, boat: "1.0.112", coderabbit: "0.9.7",
    freestyle: "0.2.24" as string | number, sail: "0.23.0", sprite: "2026-12-02",
    channels: { "nixos-unstable": "a".repeat(40), "nixos-26.05": "b".repeat(40), "nixos-26.11": "c".repeat(40) } as Record<string, string>,
    /** Where the newest release's channel redirects (null: 404, not out yet). */
    release: "https://releases.nixos.org/nixos/26.11/nixos-26.11.838.ddb397fda8b2" as string | null,
    override: new Map<string, () => Response>(),
    calls: [] as string[],
    sent: { "update.yml": 0, "pages.yml": 0, "health.yml": 0 } as Record<string, number>,
  };
  const f = async (url: string, init?: RequestInit) => {
    w.calls.push(url);
    const o = w.override.get(url);
    if (o) return o();
    if (url === "https://api.github.com/graphql") {
      assert.equal((init?.headers as any)?.Authorization, "Bearer t");
      assert.match(JSON.parse(init!.body as string).query, /owner: "vercel-labs", name: "agent-browser".*agent-browser-linux-musl-arm64/);
      return Response.json({ data: { p0: { latestRelease: { tagName: w.browser, isDraft: false, isPrerelease: w.prerelease, a0: { totalCount: 1 }, a1: { totalCount: w.complete ? 1 : 0 } } } } });
    }
    const sent = /\/repos\/boltflake\/pkgs\/actions\/workflows\/([a-z.]+)\/dispatches$/.exec(url);
    if (sent) {
      assert.deepEqual([init?.method, (init?.headers as any)?.Authorization, init?.body], ["POST", "Bearer t", JSON.stringify({ ref: "main" })]);
      w.sent[sent[1]]++;
      return new Response(null, { status: 204 });
    }
    const channel = /^https:\/\/channels\.nixos\.org\/([^/]+)(\/git-revision)?$/.exec(url);
    if (channel?.[2]) return w.channels[channel[1]] ? new Response(`${w.channels[channel[1]]}\n`) : new Response("no", { status: 404 });
    if (channel && init?.method === "HEAD") return w.release ? new Response(null, { status: 302, headers: { location: w.release } }) : new Response("no", { status: 404 });
    if (url === BOAT.endpoint("linux-x64")) return Response.json({ channel: "prod", version: w.boat, tag: `boat-cli-v${w.boat}` });
    if (url === CODERABBIT.latest) return new Response(`${w.coderabbit}\n`);
    if (url === FREESTYLE.distTags) return Response.json({ beta: "0.2.0-beta.7", latest: w.freestyle });
    if (url === SAIL.latest) return new Response(`${w.sail}\n`);
    if (url === SPRITE.latest) return new Response(`${w.sprite}\n`);
    return new Response("no", { status: 404 });
  };
  return { w, f: f as (url: string, init?: RequestInit) => Promise<Response> };
}
const versions = (state: { entries: Record<string, { version: string }> }) => Object.fromEntries(Object.entries(state.entries).map(([k, e]) => [k, e.version]));

describe("release watcher", () => {
  it("records all eight upstreams at first sight and dispatches the update once", async () => {
    const kv = new FakeKV();
    const { w, f } = world();
    const { state, written } = await run(env(kv), t0, f);
    assert.ok(written);
    assert.deepEqual(versions(state), {
      "agent-browser": "0.45.0", boat: "1.0.112", coderabbit: "0.9.7", freestyle: "0.2.24", sail: "0.23.0", sprite: "2026-12-02",
      "nixos/nixos-unstable": "a".repeat(40), "nixos/nixos-26.11": "c".repeat(40),
    });
    assert.deepEqual([w.sent["update.yml"], state.dispatch.pending, state.deployed, state.polledBy], [1, false, "v1", "v1"]);
    assert.equal(kv.reads, 1);
    assert.equal(w.calls.length, 10, "one GraphQL query, boat, coderabbit, freestyle, sail, sprite, three NixOS requests and the dispatch");
  });

  it("writes nothing until the heartbeat when nothing is new", async () => {
    const kv = new FakeKV();
    const { w, f } = world();
    await run(env(kv), t0, f);
    for (let m = 1; m < 15; m++) assert.equal((await run(env(kv), at(m), f)).written, false);
    assert.ok((await run(env(kv), at(HEARTBEAT_MS / 60_000), f)).written);
    assert.deepEqual([kv.writes, w.sent["update.yml"]], [2, 1]);
  });

  it("dispatches on each new version and retries a failed dispatch", async () => {
    const kv = new FakeKV();
    const { w, f } = world();
    await run(env(kv), t0, f);
    w.boat = "1.0.113";
    const dispatch = "https://api.github.com/repos/boltflake/pkgs/actions/workflows/update.yml/dispatches";
    w.override.set(dispatch, () => new Response("down", { status: 502 }));
    const failed = await run(env(kv), at(1), f);
    assert.deepEqual([failed.state.entries.boat.version, failed.state.entries.boat.firstSeen, failed.state.dispatch.pending], ["1.0.113", at(1).toISOString(), true]);
    w.override.delete(dispatch);
    const next = await run(env(kv), at(2), f);
    assert.deepEqual([w.sent["update.yml"], next.state.dispatch.pending, next.state.entries.boat.firstSeen], [2, false, at(1).toISOString()]);
  });

  it("takes only plain coderabbit and boat releases", async () => {
    const kv = new FakeKV();
    const { w, f } = world();
    await run(env(kv), t0, f);
    // A nightly pointer is nothing new: the entry keeps the last release.
    w.coderabbit = "0.9.8-nightly.20261203";
    const nightly = await run(env(kv), at(1), f);
    assert.deepEqual([nightly.state.entries.coderabbit.version, nightly.state.sources.coderabbit.error, w.sent["update.yml"]], ["0.9.7", undefined, 1]);
    // Not a version at all, and a boat build that isn't X.Y.Z: parse errors.
    w.coderabbit = "<html>not found</html>";
    w.boat = "1.0.113-staging";
    const bad = await run(env(kv), at(2), f);
    assert.deepEqual([bad.state.sources.coderabbit.error?.kind, bad.state.sources.boat.error?.kind], ["parse", "parse"]);
    assert.deepEqual([bad.state.entries.boat.version, w.sent["update.yml"]], ["1.0.112", 1]);
    w.coderabbit = "0.9.8";
    assert.equal((await run(env(kv), at(3), f)).state.entries.coderabbit.version, "0.9.8");
    assert.equal(w.sent["update.yml"], 2);
  });

  it("takes only release versions from freestyle, sail and sprite", async () => {
    const kv = new FakeKV();
    const { w, f } = world();
    await run(env(kv), t0, f);
    // A prerelease on npm's latest tag is nothing new: the entry keeps the last release.
    w.freestyle = "0.3.0-beta.1";
    const pre = await run(env(kv), at(1), f);
    assert.deepEqual([pre.state.entries.freestyle.version, pre.state.sources.freestyle.error, w.sent["update.yml"]], ["0.2.24", undefined, 1]);
    // Not versions at all: parse errors, and nothing dispatched.
    w.freestyle = 42;
    w.sail = "<html>oops</html>";
    w.sprite = "latest";
    const bad = await run(env(kv), at(2), f);
    assert.deepEqual(["freestyle", "sail", "sprite"].map((s) => bad.state.sources[s].error?.kind), ["parse", "parse", "parse"]);
    assert.deepEqual([bad.state.entries.sail.version, bad.state.entries.sprite.version, w.sent["update.yml"]], ["0.23.0", "2026-12-02", 1]);
    w.freestyle = "0.2.25";
    w.sail = "0.23.1";
    w.sprite = "2026-12-09";
    const next = await run(env(kv), at(3), f);
    assert.deepEqual([next.state.entries.freestyle.version, next.state.entries.sail.version, next.state.entries.sprite.version], ["0.2.25", "0.23.1", "2026-12-09"]);
    assert.equal(w.sent["update.yml"], 2);
  });

  it("waits for a GitHub release's assets, and never takes a prerelease", async () => {
    const kv = new FakeKV();
    const { w, f } = world();
    await run(env(kv), t0, f);
    w.browser = "v0.46.0";
    w.complete = false;
    assert.equal((await run(env(kv), at(1), f)).state.entries["agent-browser"].version, "0.45.0");
    w.complete = true;
    w.prerelease = true;
    assert.equal((await run(env(kv), at(2), f)).state.entries["agent-browser"].version, "0.45.0");
    w.prerelease = false;
    assert.equal((await run(env(kv), at(3), f)).state.entries["agent-browser"].version, "0.46.0");
    assert.equal(w.sent["update.yml"], 2);
  });

  it("follows the newest NixOS release only once it is out of beta", async () => {
    const one = async (release: string | null) => {
      const { w, f } = world();
      w.release = release;
      return Object.keys((await run(env(new FakeKV()), t0, f)).state.entries).filter((k) => k.startsWith("nixos/")).sort();
    };
    assert.deepEqual(await one(null), ["nixos/nixos-26.05", "nixos/nixos-unstable"]);
    assert.deepEqual(await one("https://releases.nixos.org/nixos/26.11/nixos-26.11beta1.abc"), ["nixos/nixos-26.05", "nixos/nixos-unstable"]);
    const { w, f } = world();
    w.channels["nixos-unstable"] = "not a commit";
    const { state } = await run(env(new FakeKV()), t0, f);
    assert.deepEqual([state.sources.nixos.error?.kind, Object.keys(state.entries).some((k) => k.startsWith("nixos/")), state.polledBy], ["parse", false, null]);
  });

  it("sorts auth errors and rate limits, and caps a server's back-off", async () => {
    const kv = new FakeKV();
    const { w, f } = world();
    await run(env(kv), t0, f);
    w.override.set("https://api.github.com/graphql", () => new Response("no", { status: 401 }));
    const refused = await run(env(kv), at(1), f);
    assert.deepEqual([refused.state.sources.github.error?.kind, refused.written, refused.state.polledBy], ["auth", false, "v1"], "an error waits for the heartbeat to be saved");
    w.override.set("https://api.github.com/graphql", () => new Response("no", { status: 403, headers: { "retry-after": "86400" } }));
    const limited = await run(env(kv), at(2), f);
    assert.deepEqual([limited.state.sources.github.error?.kind, limited.state.sources.github.error?.since, limited.state.sources.github.retryAt, limited.written],
      ["rate-limit", at(2).toISOString(), new Date(at(2).getTime() + MAX_BACKOFF_MS).toISOString(), true],
      "a 403 with Retry-After is a rate limit; the day-long wait is cut to an hour and saved at once");
    const calls = w.calls.length;
    await run(env(kv), at(3), f);
    assert.ok(!w.calls.slice(calls).includes("https://api.github.com/graphql"), "not asked again during the back-off");
    w.override.set("https://api.github.com/graphql", () => Response.json({ errors: [{ type: "FORBIDDEN" }] }));
    assert.equal((await run(env(new FakeKV()), t0, f)).state.sources.github.error?.kind, "auth");
  });

  it("starts pages and health about hourly, only in runs that write anyway", async () => {
    const kv = new FakeKV();
    const { w, f } = world();
    for (let m = 0; m <= 24 * 60; m++) await run(env(kv), at(m), f);
    assert.ok(w.sent["pages.yml"] >= 22 && w.sent["pages.yml"] <= 25, `${w.sent["pages.yml"]} sends in a day`);
    assert.equal(w.sent["health.yml"], w.sent["pages.yml"]);
    assert.equal(kv.writes, 24 * 4 + 1, "the heartbeats only");
  });

  it("names a disabled workflow as an http error, not auth", async () => {
    const kv = new FakeKV();
    const { w, f } = world();
    await run(env(kv), t0, f);
    w.override.set("https://api.github.com/repos/boltflake/pkgs/actions/workflows/pages.yml/dispatches",
      () => Response.json({ message: "Cannot trigger a 'workflow_dispatch' on a disabled workflow" }, { status: 422 }));
    const { state } = await run(env(kv), at(15), f);
    assert.deepEqual([state.timed?.["pages.yml"].error?.kind, typeof state.timed?.["health.yml"].sent], ["http", "string"]);
    assert.ok(disabledWorkflow("Workflow is disabled") && !disabledWorkflow("Bad credentials"));
  });

  it("keeps polling and dispatching while KV writes fail, and stops when the read fails", async () => {
    const kv = new FakeKV();
    const { w, f } = world();
    kv.failWrites = true;
    assert.equal((await run(env(kv), t0, f)).written, false);
    assert.equal((await run(env(kv), at(1), f)).written, false);
    assert.deepEqual([w.sent["update.yml"], w.sent["pages.yml"]], [2, 0]);
    const broken = { ...env(kv), STATE: { get: async () => { throw new Error("unavailable"); }, put: async () => {} } };
    await assert.rejects(run(broken, at(2), f), /unavailable/);
    assert.equal(w.sent["update.yml"], 2);
  });

  it("answers /health only to GET with the token, reading no KV otherwise", async () => {
    const kv = new FakeKV();
    const { f } = world();
    await run(env(kv), t0, f);
    const reads = kv.reads;
    const ask = (init: RequestInit, path = "/health", e = env(kv)) => health(new Request(`https://w.example${path}`, init), e);
    for (const res of [await ask({}), await ask({ headers: { authorization: "Bearer x" } }), await ask({ headers: { authorization: "Bearer h" } }, "/"),
      await ask({ method: "POST", headers: { authorization: "Bearer h" } }), await ask({ headers: { authorization: "Bearer " } }, "/health", { ...env(kv), HEALTH_TOKEN: "" })]) {
      assert.equal(res.status, 404);
    }
    assert.equal(kv.reads, reads);
    const ok = await ask({ headers: { authorization: "Bearer h" } });
    const body = await ok.json() as any;
    assert.deepEqual([ok.status, body.deployed, body.state.polledBy, body.state.entries.boat.version], [200, "v1", "v1", "1.0.112"]);
    assert.deepEqual(body.state, JSON.parse(kv.data.get(KEY)!));
  });

  it("uses no Node-only API in the Worker or the module it shares with the scripts", () => {
    const files = [join(ROOT, "shared", "sources.ts"), ...readdirSync(join(ROOT, "watcher", "src")).map((f) => join(ROOT, "watcher", "src", f))];
    for (const file of files) {
      const code = readFileSync(file, "utf8");
      assert.doesNotMatch(code, /from\s+"node:|\bprocess\.|\bBuffer\b|\brequire\(/, file);
      for (const m of code.matchAll(/from\s+"([^"]+)"/g)) assert.match(m[1], /^\.\.?\/(\.\.\/shared\/sources|watcher)\.ts$/, `${file} imports ${m[1]}`);
    }
    const config = readFileSync(join(ROOT, "watcher", "wrangler.jsonc"), "utf8");
    assert.match(config, /"REPO": "boltflake\/pkgs"/);
    assert.match(config, /"id": "KV_NAMESPACE_ID"/, "never a real namespace ID");
  });
});
