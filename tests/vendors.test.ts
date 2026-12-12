// The sail, sprite and freestyle resolvers (scripts/lib/vendors.ts) against
// fake upstreams: what each pins, and what each refuses.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { Report } from "../scripts/update.ts";
import { tarballUrl } from "../scripts/lib/npm.ts";
import { sri, type Pin } from "../scripts/lib/util.ts";
import { buildVendorPin, io, Skip } from "../scripts/lib/vendors.ts";
import { compareVersions, FREESTYLE, SAIL, SPRITE } from "../shared/sources.ts";

const real = { ...io };
afterEach(() => Object.assign(io, real));

/** Serve these URLs (a string body, or JSON), with optional headers; 404
 * otherwise. nixpkgs' Node is `node` (asking for it is recorded as "node"). */
function serve(routes: Record<string, unknown>, headers: Record<string, Record<string, string>> = {}, node = "24.22.3") {
  const asked: string[] = [];
  io.nodeVersion = () => {
    asked.push("node");
    return node;
  };
  const body = (url: string) => {
    asked.push(url);
    if (!Object.hasOwn(routes, url)) throw new Error(`GET ${url}: HTTP 404`);
    const r = routes[url];
    return Buffer.from(typeof r === "string" ? r : JSON.stringify(r));
  };
  io.getBytes = async (url) => body(url);
  io.getResponse = async (url) => ({ body: body(url), headers: new Headers(headers[url] ?? {}) });
  io.getJson = async (url) => JSON.parse(body(url).toString("utf8"));
  return asked;
}

const HEX = (c: string) => c.repeat(64);
const never = { held: () => false };

describe("sail resolver", () => {
  const pypi = (v: string, edit: (info: any) => void = () => {}) => {
    const info: any = { name: "sail", version: v, license_expression: "Apache-2.0", project_urls: { Homepage: "https://app.sailresearch.com" } };
    const urls = ["manylinux2014_x86_64.manylinux_2_17_x86_64", "manylinux2014_aarch64.manylinux_2_17_aarch64", "macosx_11_0_arm64"]
      .map((p) => ({ packagetype: "bdist_wheel", filename: `sail-${v}-cp39-abi3-${p}.whl` }));
    const doc = { info, urls };
    edit(doc);
    return doc;
  };
  const routes = (v = "0.23.0", sums: Record<string, string> = {}, info?: (doc: any) => void) => ({
    [SAIL.latest]: `${v}\n`,
    [SAIL.pypi(v)]: pypi(v, info),
    [`${SAIL.baseUrl}/v${v}/sail-x86_64-unknown-linux-gnu.tar.gz.sha256`]: sums.x ?? `${HEX("a")}\n`,
    [`${SAIL.baseUrl}/v${v}/sail-aarch64-unknown-linux-gnu.tar.gz.sha256`]: sums.a ?? `${HEX("b")}  sail-aarch64-unknown-linux-gnu.tar.gz\n`,
  });

  it("pins each target's tarball from its .sha256 sidecar, released when the pointer moved", async () => {
    serve(routes(), { [SAIL.latest]: { "last-modified": "Mon, 07 Dec 2026 07:44:35 GMT" } });
    const pin = await buildVendorPin("sail", null, null, never);
    assert.deepEqual(pin, {
      name: "sail",
      version: "0.23.0",
      assets: {
        "x86_64-linux": {
          url: "https://cli.sailresearch.com/v0.23.0/sail-x86_64-unknown-linux-gnu.tar.gz",
          hash: sri("sha256", HEX("a")),
          checksumSource: "https://cli.sailresearch.com/v0.23.0/sail-x86_64-unknown-linux-gnu.tar.gz.sha256",
        },
        "aarch64-linux": {
          url: "https://cli.sailresearch.com/v0.23.0/sail-aarch64-unknown-linux-gnu.tar.gz",
          hash: sri("sha256", HEX("b")),
          checksumSource: "https://cli.sailresearch.com/v0.23.0/sail-aarch64-unknown-linux-gnu.tar.gz.sha256",
        },
      },
      released: { at: "2026-12-07T07:44:35.000Z", kind: "published" },
    });
  });

  it("refuses a pointer that isn't a plain release, a held version, and a bad sidecar", async () => {
    serve({ [SAIL.latest]: "0.24.0-rc.1\n" });
    await assert.rejects(buildVendorPin("sail", null, null, never), /not a stable X\.Y\.Z/);
    const asked = serve(routes());
    await assert.rejects(buildVendorPin("sail", null, null, { held: (v) => v === "0.23.0" }), (e: unknown) => e instanceof Skip && e.kind === "held");
    assert.deepEqual(asked, [SAIL.latest], "nothing else asked for a held version");
    serve(routes("0.23.0", { x: "not a hash\n" }));
    await assert.rejects(buildVendorPin("sail", null, null, never), /no entries/);
    serve(routes("0.23.0", { a: `${HEX("c")}  sail-x86_64-unknown-linux-gnu.tar.gz\n` }));
    await assert.rejects(buildVendorPin("sail", null, null, never), /no entries for sail-aarch64/);
  });

  it("stops unless PyPI's sail of that version still declares Apache-2.0", async () => {
    const bad: [(doc: any) => void, RegExp][] = [
      [(d) => { d.info.license_expression = "LicenseRef-Proprietary"; }, /"LicenseRef-Proprietary", not Apache-2.0/],
      [(d) => { delete d.info.license_expression; }, /undefined, not Apache-2.0/],
      [(d) => { d.info.project_urls.Homepage = "https://sail.example"; }, /not Sail Research's sail/],
      [(d) => { d.info.version = "0.22.0"; }, /not Sail Research's sail/],
      [(d) => { d.urls = d.urls.filter((u: any) => !u.filename.includes("aarch64")); }, /no Linux aarch64 wheel/],
      [(d) => { d.urls = []; }, /no Linux x86_64 wheel/],
    ];
    for (const [edit, message] of bad) {
      serve(routes("0.23.0", {}, edit));
      await assert.rejects(buildVendorPin("sail", null, null, never), message);
    }
    const { [SAIL.pypi("0.23.0")]: _, ...unpublished } = routes();
    serve(unpublished);
    await assert.rejects(buildVendorPin("sail", null, null, never), /HTTP 404/);
  });
});

describe("sprite resolver", () => {
  const manifest = (v: string, edit: (m: any) => void = () => {}) => {
    const m: any = {
      name: "sprite",
      version: v,
      released_at: "2026-12-02T21:45:59Z",
      platforms: Object.fromEntries(["linux-x86_64", "linux-aarch64", "macos-aarch64"].map((p, i) => [p, {
        hash: "sha256", digest: HEX(String(i + 1)), path: "sprite", providers: [{ url: `${SPRITE.baseUrl}/${v}/sprite-${p}` }],
      }])),
    };
    edit(m);
    return { [SPRITE.latest]: `${v}\n`, [SPRITE.manifest(v)]: m };
  };

  it("pins each Linux binary from the release's manifest", async () => {
    serve(manifest("2026-12-02"));
    const pin = await buildVendorPin("sprite", null, null, never);
    assert.deepEqual(pin, {
      name: "sprite",
      version: "2026-12-02",
      assets: {
        "x86_64-linux": { url: "https://sprites.dev/dl/client/2026-12-02/sprite-linux-x86_64", hash: sri("sha256", HEX("1")), checksumSource: SPRITE.manifest("2026-12-02") },
        "aarch64-linux": { url: "https://sprites.dev/dl/client/2026-12-02/sprite-linux-aarch64", hash: sri("sha256", HEX("2")), checksumSource: SPRITE.manifest("2026-12-02") },
      },
      released: { at: "2026-12-02T21:45:59.000Z", kind: "published" },
    });
  });

  it("refuses a manifest that doesn't match what the installer would fetch", async () => {
    const bad: [string, (m: any) => void, RegExp][] = [
      ["2026-12-02", (m) => { m.version = "2026-12-01"; }, /manifest is for/],
      ["2026-12-02", (m) => { delete m.platforms["linux-aarch64"]; }, /no linux-aarch64 build/],
      ["2026-12-02", (m) => { m.platforms["linux-x86_64"].hash = "md5"; }, /no sha256 digest/],
      ["2026-12-02", (m) => { m.platforms["linux-x86_64"].path = "../sprite"; }, /binary is/],
      ["2026-12-02", (m) => { m.platforms["linux-x86_64"].providers = [{ url: "https://elsewhere.example/sprite" }]; }, /isn't offered at/],
    ];
    for (const [v, edit, message] of bad) {
      serve(manifest(v, edit));
      await assert.rejects(buildVendorPin("sprite", null, null, never), message);
    }
    serve({ [SPRITE.latest]: "<html></html>" });
    await assert.rejects(buildVendorPin("sprite", null, null, never), /not a release date/);
    serve({ [SPRITE.latest]: "2026-12-03\n" });
    await assert.rejects(buildVendorPin("sprite", null, null, never), /HTTP 404/);
  });

  it("takes a version by hand, with a same-day rebuild", async () => {
    serve(manifest("2026-12-02.1"));
    assert.equal((await buildVendorPin("sprite", "2026-12-02.1", null)).version, "2026-12-02.1");
  });

  it("orders release dates, so a move back is a downgrade", () => {
    assert.ok(compareVersions("2026-11-20", "2026-12-02")! < 0);
    assert.ok(compareVersions("2026-12-02.1", "2026-12-02")! > 0);
    assert.ok(compareVersions("2026-12-02.10", "2026-12-02.9")! > 0);
    assert.equal(compareVersions("2026-12-02", "2026-12-02"), 0);
    assert.equal(compareVersions("2026-12-02", "1.2.3"), null);
    const dir = mkdtempSync(join(tmpdir(), "sprite-test-"));
    try {
      const pin = (version: string): Pin => ({ name: "sprite", version, assets: { "x86_64-linux": { url: `${SPRITE.baseUrl}/${version}/sprite-linux-x86_64`, hash: sri("sha256", HEX("1")) } } });
      writeFileSync(join(dir, "sprite.json"), `${JSON.stringify(pin("2026-12-02"), null, 2)}\n`);
      const report = new Report(dir, new Date("2026-12-12T00:00:00.000Z"));
      report.candidate(pin("2026-12-01"), new Set(), false);
      assert.deepEqual(report.observations.map((o) => o.kind), ["downgrade"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("freestyle resolver", () => {
  const REG = FREESTYLE.registry;
  const integrity = (c: string) => `sha512-${c.repeat(86)}==`;
  const doc = (name: string, version: string, deps: Record<string, string> = {}, extra: object = {}) => ({
    name, version, license: "MIT", dependencies: deps, dist: { tarball: tarballUrl(REG, name, version), integrity: integrity("A") }, ...extra,
  });
  const upstream = (latest: string, ownExtra: object = {}) => ({
    [`${REG}/freestyle`]: {
      "dist-tags": { latest, beta: "0.3.0-beta.1" },
      versions: { "0.2.24": doc("freestyle", "0.2.24", { ws: "^8.0.0" }, ownExtra), "0.3.0-beta.1": doc("freestyle", "0.3.0-beta.1") },
      time: { "0.2.24": "2026-11-22T21:57:44.206Z" },
    },
    [`${REG}/ws`]: { "dist-tags": { latest: "8.23.1" }, versions: { "8.23.1": doc("ws", "8.23.1") } },
    [`${REG}/ws/8.23.1`]: doc("ws", "8.23.1"),
  });

  it("pins the latest release with its dependency tree, the same files for both systems", async () => {
    serve(upstream("0.2.24"));
    const pin = await buildVendorPin("freestyle", null, null, never);
    const asset = { url: `${REG}/freestyle/-/freestyle-0.2.24.tgz`, hash: integrity("A") };
    assert.deepEqual(pin, {
      name: "freestyle",
      version: "0.2.24",
      assets: { "x86_64-linux": asset, "aarch64-linux": asset },
      license: "MIT",
      modules: { "node_modules/ws": { version: "8.23.1", url: `${REG}/ws/-/ws-8.23.1.tgz`, hash: integrity("A"), license: "MIT" } },
      released: { at: "2026-11-22T21:57:44.206Z", kind: "published" },
    });
  });

  it("keeps the pinned tree while the version stays", async () => {
    const previous: Pin = {
      name: "freestyle", version: "0.2.24", assets: {}, license: "MIT",
      modules: { "node_modules/ws": { version: "8.18.0", url: `${REG}/ws/-/ws-8.18.0.tgz`, hash: integrity("B"), license: "MIT" } },
    };
    const asked = serve(upstream("0.2.24"));
    const pin = await buildVendorPin("freestyle", null, previous, never);
    assert.deepEqual(pin.modules, previous.modules);
    assert.deepEqual(asked, [`${REG}/freestyle`, "node"], "no dependency looked up again");
  });

  it("resolves the tree again when nixpkgs' Node no longer runs a package in it", async () => {
    const previous: Pin = {
      name: "freestyle", version: "0.2.24", assets: {}, license: "MIT",
      modules: { "node_modules/ws": { version: "8.30.0", url: `${REG}/ws/-/ws-8.30.0.tgz`, hash: integrity("B"), license: "MIT", engines: ">=26" } },
    };
    serve(upstream("0.2.24"), {}, "24.22.3");
    const pin = await buildVendorPin("freestyle", null, previous, never);
    assert.equal(pin.modules?.["node_modules/ws"].version, "8.23.1");
    serve(upstream("0.2.24"), {}, "26.13.1");
    assert.deepEqual((await buildVendorPin("freestyle", null, previous, never)).modules, previous.modules, "kept while Node runs it");
  });

  it("refuses a prerelease on the latest tag, a held version, and a package it can't pin", async () => {
    serve(upstream("0.3.0-beta.1"));
    await assert.rejects(buildVendorPin("freestyle", null, null, never), /not a stable X\.Y\.Z/);
    const asked = serve(upstream("0.2.24"));
    await assert.rejects(buildVendorPin("freestyle", null, null, { held: () => true }), (e: unknown) => e instanceof Skip && e.kind === "held");
    assert.deepEqual(asked, [`${REG}/freestyle`]);
    serve(upstream("0.2.24", { scripts: { postinstall: "node x.js" } }));
    await assert.rejects(buildVendorPin("freestyle", null, null, never), /install scripts/);
    serve(upstream("0.2.24", { license: "UNLICENSED" }));
    await assert.rejects(buildVendorPin("freestyle", null, null, never), /license "UNLICENSED"/);
    serve(upstream("0.2.24", { engines: { node: ">=26" } }));
    await assert.rejects(buildVendorPin("freestyle", null, null, never), /needs Node ">=26"; nixpkgs has 24\.22\.3/);
  });

  it("picks dependencies for nixpkgs' Node", async () => {
    const routes: Record<string, unknown> = upstream("0.2.24");
    routes[`${REG}/ws`] = { "dist-tags": { latest: "8.23.1" }, versions: { "8.20.0": doc("ws", "8.20.0"), "8.23.1": doc("ws", "8.23.1", {}, { engines: { node: ">=26.0.0" } }) } };
    routes[`${REG}/ws/8.20.0`] = doc("ws", "8.20.0");
    serve(routes, {}, "24.22.3");
    assert.equal((await buildVendorPin("freestyle", null, null, never)).modules?.["node_modules/ws"].version, "8.20.0");
    serve(routes, {}, "26.13.1");
    assert.equal((await buildVendorPin("freestyle", null, null, never)).modules?.["node_modules/ws"].version, "8.23.1");
  });
});
