import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { isReleased, nextRelease, previousRelease } from "../shared/sources.ts";
import { io, optionalOf, resolvePin, WAIT_MS, type ChannelPin } from "../scripts/lib/browserpins.ts";
import { writeJson } from "../scripts/lib/util.ts";
import { Report } from "../scripts/update.ts";

const REV_OLD = "a".repeat(40);
const REV_NEW = "b".repeat(40);
const NOW = new Date("2026-12-01T12:00:00.000Z");

describe("NixOS release channel helpers", () => {
  it("steps forward and backward between .05 and .11 releases", () => {
    assert.equal(nextRelease("nixos-26.05"), "nixos-26.11");
    assert.equal(nextRelease("nixos-26.11"), "nixos-27.05");
    assert.equal(previousRelease("nixos-26.11"), "nixos-26.05");
    assert.equal(previousRelease("nixos-27.05"), "nixos-26.11");
  });

  it("distinguishes released channels from beta redirects", () => {
    assert.equal(isReleased(302, "https://releases.nixos.org/nixos/26.11/nixos-26.11.123.abc"), true);
    assert.equal(isReleased(302, "https://releases.nixos.org/nixos/26.11/nixos-26.11beta123.abc"), false);
    assert.equal(isReleased(404, null), false);
  });
});

describe("optionalOf & resolvePin", () => {
  it("reports evaluation errors per optional browser without failing the other", () => {
    const res = optionalOf({
      "x86_64-linux": {
        chromium: { version: "158.0.0.1", out: "/nix/store/aaa-chromium-158.0.0.1" },
        "google-chrome": null,
        deb: null,
      },
      "aarch64-linux": {
        chromium: { version: "158.0.0.1", out: "/nix/store/bbb-chromium-158.0.0.1" },
        "google-chrome": null,
        deb: null,
      },
    });
    assert.equal("error" in res.chromium, false);
    assert.equal("error" in res["google-chrome"], true);
  });

  it("holds up to 3 days when optional browser is unavailable, then moves marked unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bp-test-"));
    const saved = { ...io };
    try {
      const cur: ChannelPin = {
        name: "browser-unstable",
        version: REV_OLD,
        assets: {},
        channel: "nixos-unstable",
        rev: REV_OLD,
        narHash: "sha256-old",
        chromium: "157.0.0.1",
        outPaths: { "x86_64-linux": "/nix/store/00000000000000000000000000000001-ungoogled", "aarch64-linux": "/nix/store/00000000000000000000000000000002-ungoogled" },
        browsers: {
          chromium: { version: "157.0.0.1", outPaths: { "x86_64-linux": "/nix/store/00000000000000000000000000000003-chromium", "aarch64-linux": "/nix/store/00000000000000000000000000000004-chromium" } },
          "google-chrome": { version: "157.0.0.1", outPaths: { "x86_64-linux": "/nix/store/00000000000000000000000000000005-chrome", "aarch64-linux": "/nix/store/00000000000000000000000000000006-chrome" } },
        },
      };
      writeJson(join(dir, "browser-unstable.json"), cur);

      io.rev = async () => REV_NEW;
      io.prefetch = async () => "sha256-new";
      io.fileAge = () => 1000;
      io.evaluate = async () => ({
        version: "158.0.0.1",
        outPaths: { "x86_64-linux": "/nix/store/00000000000000000000000000000011-ungoogled", "aarch64-linux": "/nix/store/00000000000000000000000000000012-ungoogled" },
      });
      io.evaluateOptional = async () => ({
        chromium: { version: "158.0.0.1", outPaths: { "x86_64-linux": "/nix/store/00000000000000000000000000000013-chromium", "aarch64-linux": "/nix/store/00000000000000000000000000000014-chromium" } },
        "google-chrome": {
          version: "158.0.0.1",
          outPaths: { "x86_64-linux": "/nix/store/00000000000000000000000000000015-chrome", "aarch64-linux": "/nix/store/00000000000000000000000000000016-chrome" },
          assets: {
            "x86_64-linux": { url: "https://example.invalid/amd64.deb", hash: "sha256-x" },
            "aarch64-linux": { url: "https://example.invalid/arm64.deb", hash: "sha256-y" },
          },
        },
      });
      io.narinfo = async () => ({ status: "cached", references: [] });
      io.head = async (url) => (url.includes("arm64") ? "missing" : "ok");

      // Within the 3-day window: waits, proposes no pin.
      const report1 = new Report(dir, NOW);
      await resolvePin(report1, "browser-unstable", new Set(), false, NOW);
      assert.equal(report1.pins.size, 0);
      assert.ok(report1.observations.some((o) => o.kind === "browser-waiting"));

      // Transient cache miss on ungoogled-chromium while a wait is active must
      // NOT emit browsers-ready (which would close the wait issue and reset the clock).
      io.narinfo = async () => ({ status: "missing" });
      const reportMiss = new Report(dir, NOW);
      const almostExpired = new Date(NOW.getTime() - WAIT_MS + 3600_000).toISOString();
      await resolvePin(reportMiss, "browser-unstable", new Set(), false, NOW, new Map([["browser-unstable", { since: almostExpired, from: REV_OLD }]]));
      assert.equal(reportMiss.observations.some((o) => o.kind === "browsers-ready"), false);
      io.narinfo = async () => ({ status: "cached", references: [] });

      // Past the 3-day window: moves and marks arm64 google-chrome unavailable.
      const expired = new Date(NOW.getTime() - WAIT_MS - 1000).toISOString();
      const report2 = new Report(dir, NOW);
      await resolvePin(report2, "browser-unstable", new Set(), false, NOW, new Map([["browser-unstable", { since: expired, from: REV_OLD }]]));
      const next = report2.pins.get("browser-unstable") as ChannelPin;
      assert.ok(next);
      assert.equal(next.rev, REV_NEW);
      assert.ok(next.browsers?.["google-chrome"].unavailable?.["aarch64-linux"]);
      assert.equal(next.browsers?.["google-chrome"].unavailable?.["x86_64-linux"], undefined);
    } finally {
      Object.assign(io, saved);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
