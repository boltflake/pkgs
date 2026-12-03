import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { probeProblems } from "../scripts/agent-browser-smoke.ts";
import { argsFor, buildOutcome, madeByBranch, observationsOf } from "../scripts/ci/variants.ts";

describe("agent-browser smoke probe & variants", () => {
  it("validates Chromium vs Google Chrome brand, version, and Widevine", () => {
    const chromeOut = JSON.stringify(JSON.stringify({
      brands: ["Chromium", "Google Chrome"],
      full: [{ brand: "Google Chrome", version: "158.0.8127.88" }],
      widevine: true,
    }));
    assert.deepEqual(probeProblems(chromeOut, { brand: "chrome", version: "158.0.8127.88", widevine: true }), []);
    assert.ok(probeProblems(chromeOut, { brand: "chromium", version: "158.0.8127.88", widevine: false }).length > 0);
  });

  it("computes variant args from changed pins and retest list", () => {
    assert.deepEqual(argsFor(["boat"], []), []);
    assert.deepEqual(argsFor(["agent-browser"], []), ["--pins=browser-stable,browser-unstable"]);
    assert.deepEqual(argsFor(["browser-stable"], []), ["--pins=browser-stable"]);
    assert.deepEqual(argsFor([], ["browser-unstable"]), ["--pins=browser-unstable"]);
  });

  it("classifies 404/410 downloads as fail and transient network issues as none", () => {
    assert.equal(buildOutcome(1, "error: unable to download ... HTTP error 404").outcome, "fail");
    assert.equal(buildOutcome(1, "error: Could not resolve host").outcome, "none");
    assert.equal(buildOutcome(100, "builder failed").outcome, "fail");
  });

  it("attributes failures to branch unless parent also failed", () => {
    assert.equal(madeByBranch(null), true);
    assert.equal(madeByBranch({ outcome: "pass" }), true);
    assert.equal(madeByBranch({ outcome: "none" }), true);
    assert.equal(madeByBranch({ outcome: "fail" }), false);
  });

  it("filters observations to matching published tree and valid scopes", () => {
    const tree = "a".repeat(40);
    const rev = "b".repeat(40);
    const obs = observationsOf([
      { scope: "browser-unstable", browser: "chromium", system: "x86_64-linux", tree, rev, outcome: "pass", detail: "" },
      { scope: "browser-unstable", browser: "google-chrome", system: "aarch64-linux", tree, rev, outcome: "fail", detail: "404" },
      { scope: "browser-unstable", browser: "chromium", system: "x86_64-linux", tree: "c".repeat(40), rev, outcome: "fail", detail: "wrong tree" },
    ], tree);
    assert.equal(obs.length, 2);
    assert.equal(obs[0].kind, "browser-ok");
    assert.equal(obs[0].channel, "chromium@x86_64-linux");
    assert.equal(obs[1].kind, "browser-failed");
    assert.equal(obs[1].channel, "google-chrome@aarch64-linux");
  });
});
