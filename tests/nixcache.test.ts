import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compare, parseNarinfo, type Drv, type FetchNarinfo, type Show } from "../scripts/lib/nixcache.ts";

describe("nixcache", () => {
  it("parses References lines from narinfo", () => {
    const refs = parseNarinfo("StorePath: /nix/store/aaa-foo\nReferences: bbb-bar ccc-baz\nSig: x\n");
    assert.deepEqual(refs, ["/nix/store/bbb-bar", "/nix/store/ccc-baz"]);
  });

  it("detects newly uncached nixpkgs dependencies across a bump", async () => {
    const drvs = new Map<string, Drv>([
      ["/nix/store/a.drv", { name: "boat-1.0", outputs: { out: "/nix/store/a-out" }, inputs: { "/nix/store/dep1.drv": ["out"] }, fixed: false, hash: null, local: true }],
      ["/nix/store/dep1.drv", { name: "glibc-2.40", outputs: { out: "/nix/store/dep1-out" }, inputs: {}, fixed: false, hash: null, local: false }],
      ["/nix/store/b.drv", { name: "boat-1.0", outputs: { out: "/nix/store/b-out" }, inputs: { "/nix/store/dep2.drv": ["out"] }, fixed: false, hash: null, local: true }],
      ["/nix/store/dep2.drv", { name: "glibc-2.41", outputs: { out: "/nix/store/dep2-out" }, inputs: {}, fixed: false, hash: null, local: false }],
    ]);
    const show: Show = async (paths) => new Map(paths.map((p) => [p, drvs.get(p)!]));
    const narinfo: FetchNarinfo = async (path) =>
      path === "/nix/store/dep1-out" ? { status: "cached", references: [] } : { status: "missing" };

    const verdict = await compare({ "x86_64-linux": ["/nix/store/a.drv"] }, { "x86_64-linux": ["/nix/store/b.drv"] }, show, narinfo);
    assert.deepEqual(verdict.unknown, []);
    assert.deepEqual(verdict.missing, ["x86_64-linux: glibc-2.41"]);
  });
});
