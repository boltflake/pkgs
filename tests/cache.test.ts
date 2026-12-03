import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chromeLike, plan, unfreeNames, type Runner } from "../scripts/ci/cache.ts";

const BOAT_OUT = "/nix/store/00000000000000000000000000000001-boat-1.0.112";
const AB_OUT = "/nix/store/00000000000000000000000000000002-agent-browser-0.45.0";
const CR_OUT = "/nix/store/00000000000000000000000000000003-coderabbit-0.9.7";
const CR_SRC = "/nix/store/00000000000000000000000000000004-coderabbit-linux-x64.zip";
const CHROME_OUT = "/nix/store/00000000000000000000000000000005-google-chrome-158.0.8127.88";

const baseInfo = {
  boat: { free: true, out: BOAT_OUT, drv: "/nix/store/aaa-boat.drv", srcs: [] },
  "agent-browser": { free: true, out: AB_OUT, drv: "/nix/store/bbb-ab.drv", srcs: [] },
  coderabbit: { free: false, out: CR_OUT, drv: "/nix/store/ccc-cr.drv", srcs: [CR_SRC] },
};

const baseManifest = {
  boat: { path: BOAT_OUT, narHash: "sha256-boat" },
  "agent-browser": { path: AB_OUT, narHash: "sha256-ab" },
};

function makeRunner(closure: string[], overrides: Record<string, string> = {}): Runner {
  return (_cmd, args) => {
    if (args[0] === "eval") return JSON.stringify(baseInfo);
    if (args[0] === "build") return "";
    if (args[0] === "path-info" && args[1] === "--json") {
      return JSON.stringify([
        { path: BOAT_OUT, narHash: overrides.boat ?? "sha256-boat" },
        { path: AB_OUT, narHash: overrides["agent-browser"] ?? "sha256-ab" },
      ]);
    }
    if (args[0] === "path-info" && args[1] === "--recursive") return closure.join("\n");
    throw new Error(`unexpected nix args: ${args.join(" ")}`);
  };
}

describe("cache.ts allowlist & unfree safety", () => {
  it("parses pkgs/unfree.nix strings", () => {
    assert.deepEqual(unfreeNames('# comment "ignored"\n[\n  "coderabbit"\n]\n'), ["coderabbit"]);
  });

  it("matches google-chrome outputs and .deb store paths", () => {
    assert.equal(chromeLike(CHROME_OUT), true);
    assert.equal(chromeLike("/nix/store/00000000000000000000000000000005-google-chrome-stable_158.0_amd64.deb"), true);
    assert.equal(chromeLike(BOAT_OUT), false);
  });

  it("plans push for free allowlisted packages matching manifest", () => {
    const res = plan(baseManifest, ["boat", "agent-browser"], ["coderabbit"], "x86_64-linux", makeRunner([BOAT_OUT, AB_OUT]));
    assert.deepEqual(res.paths, [BOAT_OUT, AB_OUT]);
    assert.deepEqual(res.observations, []);
  });

  it("refuses to push if an unfree package is on the allowlist", () => {
    const res = plan(baseManifest, ["boat", "coderabbit"], ["coderabbit"], "x86_64-linux", makeRunner([BOAT_OUT, CR_OUT]));
    assert.deepEqual(res.paths, []);
    assert.equal(res.observations[0].kind, "update-failed");
  });

  it("refuses to push on narHash mismatch (nondeterministic)", () => {
    const res = plan(baseManifest, ["boat", "agent-browser"], ["coderabbit"], "x86_64-linux", makeRunner([BOAT_OUT, AB_OUT], { boat: "sha256-other" }));
    assert.deepEqual(res.paths, []);
    assert.equal(res.observations[0].kind, "nondeterministic");
  });

  it("refuses to push if closure contains coderabbit output, source, or google-chrome", () => {
    for (const bad of [CR_OUT, CR_SRC, CHROME_OUT]) {
      const res = plan(baseManifest, ["boat", "agent-browser"], ["coderabbit"], "x86_64-linux", makeRunner([BOAT_OUT, AB_OUT, bad]));
      assert.deepEqual(res.paths, []);
      assert.equal(res.observations[0].kind, "update-failed");
    }
  });
});
