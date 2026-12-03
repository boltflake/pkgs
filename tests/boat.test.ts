import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Report, resolveBoat } from "../scripts/update.ts";

const NOW = new Date("2026-12-01T12:00:00.000Z");
const reply = (platform: string, version: string) => ({
  version,
  tag: `boat-cli-v${version}`,
  downloadUrl: `https://github.com/ariana-dot-dev/agent-server/releases/download/boat-cli-v${version}/boat-${platform}`,
});

describe("resolveBoat", () => {
  it("reports incomplete when platforms disagree within the 1h rollout grace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boat-test-"));
    try {
      const report = new Report(dir, NOW);
      const fetchJson = async (url: string) => {
        if (url.includes("platform=linux-x64")) return reply("linux-x64", "1.0.113");
        if (url.includes("platform=linux-arm64")) return reply("linux-arm64", "1.0.112");
        if (url.endsWith("/tags/boat-cli-v1.0.113")) return { published_at: "2026-12-01T11:45:00.000Z", assets: [] };
        if (url.endsWith("/tags/boat-cli-v1.0.112")) return { published_at: "2026-11-29T07:24:21.000Z", assets: [] };
        throw new Error(`unexpected ${url}`);
      };
      await resolveBoat(report, new Set(), false, NOW, fetchJson);
      assert.equal(report.pins.size, 0);
      assert.equal(report.observations.length, 1);
      assert.equal(report.observations[0].kind, "incomplete");
      assert.equal(report.observations[0].version, "1.0.113");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports no-match when platforms still disagree after the 1h rollout grace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boat-test-"));
    try {
      const report = new Report(dir, NOW);
      const fetchJson = async (url: string) => {
        if (url.includes("platform=linux-x64")) return reply("linux-x64", "1.0.113");
        if (url.includes("platform=linux-arm64")) return reply("linux-arm64", "1.0.112");
        if (url.endsWith("/tags/boat-cli-v1.0.113")) return { published_at: "2026-12-01T09:00:00.000Z", assets: [] };
        if (url.endsWith("/tags/boat-cli-v1.0.112")) return { published_at: "2026-11-29T07:24:21.000Z", assets: [] };
        throw new Error(`unexpected ${url}`);
      };
      await resolveBoat(report, new Set(), false, NOW, fetchJson);
      assert.equal(report.pins.size, 0);
      assert.equal(report.observations[0].kind, "no-match");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports incomplete when SHA256SUMS is still uploading within grace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boat-test-"));
    try {
      const report = new Report(dir, NOW);
      const digest = "sha256:" + "a".repeat(64);
      const fetchJson = async (url: string) => {
        if (url.includes("platform=linux-x64")) return reply("linux-x64", "1.0.113");
        if (url.includes("platform=linux-arm64")) return reply("linux-arm64", "1.0.113");
        if (url.endsWith("/tags/boat-cli-v1.0.113")) {
          return {
            published_at: "2026-12-01T11:50:00.000Z",
            assets: [
              { name: "boat-linux-x64", digest },
              { name: "boat-linux-arm64", digest },
            ],
          };
        }
        throw new Error(`unexpected ${url}`);
      };
      await resolveBoat(report, new Set(), false, NOW, fetchJson);
      assert.equal(report.observations[0].kind, "incomplete");
      assert.match(report.observations[0].detail, /SHA256SUMS/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects non-semver staging versions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boat-test-"));
    try {
      const report = new Report(dir, NOW);
      const fetchJson = async (url: string) => {
        if (url.includes("platform=linux-x64")) return { version: "1.0.113-staging.1", tag: "boat-cli-v1.0.113-staging.1", downloadUrl: "" };
        return reply("linux-arm64", "1.0.113");
      };
      await assert.rejects(() => resolveBoat(report, new Set(), false, NOW, fetchJson), /not a plain X\.Y\.Z/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
