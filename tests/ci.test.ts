import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { unfreeNames } from "../scripts/ci/cache.ts";
import { readJson, ROOT } from "../scripts/lib/util.ts";

describe("CI & repository invariants", () => {
  it("lists every composite action under .github/actions in dependabot.yml", () => {
    const dep = readFileSync(join(ROOT, ".github", "dependabot.yml"), "utf8");
    const actions = readdirSync(join(ROOT, ".github", "actions"));
    for (const a of actions) {
      assert.ok(dep.includes(`/.github/actions/${a}`), `dependabot.yml missing /.github/actions/${a}`);
    }
  });

  it("keeps ci/cache-allowlist.json disjoint from pkgs/unfree.nix", () => {
    const allowlist = readJson<string[]>(join(ROOT, "ci", "cache-allowlist.json"));
    const unfree = new Set(unfreeNames(readFileSync(join(ROOT, "pkgs", "unfree.nix"), "utf8")));
    for (const pkg of allowlist) {
      assert.equal(unfree.has(pkg), false, `${pkg} must not be on both cache-allowlist and pkgs/unfree.nix`);
    }
  });

  it("sets skipPush: true on cachix-action so cache.ts is the sole upload gate", () => {
    const wf = readFileSync(join(ROOT, ".github", "workflows", "update.yml"), "utf8");
    const idx = wf.indexOf("cachix/cachix-action@");
    assert.ok(idx >= 0, "update.yml should reference cachix/cachix-action");
    const block = wf.slice(idx, idx + 400);
    assert.match(block, /\bskipPush:\s*true\b/, "cachix-action must set skipPush: true");
  });
});
