import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checksumsFor, ROOT } from "../scripts/lib/util.ts";
import { resolveCoderabbitRelease, Skip, verifyCoderabbitSignature } from "../scripts/lib/vendors.ts";

const FIX = join(ROOT, "tests", "fixtures", "coderabbit");
const KEY = readFileSync(join(ROOT, "keys", "coderabbit-release.pem"), "utf8");
const VERSION = readFileSync(join(FIX, "VERSION"));
const SUMS = readFileSync(join(FIX, "SHA256SUMS"));
const SIG = readFileSync(join(FIX, "SHA256SUMS.sig"));

describe("coderabbit release verification", () => {
  it("verifies the real 0.9.7 signature and resolves expected asset hashes", () => {
    assert.equal(verifyCoderabbitSignature(SUMS, SIG, KEY), true);
    const resolved = resolveCoderabbitRelease("0.9.7", VERSION, SUMS, SIG, KEY, "Tue, 24 Nov 2026 11:09:17 GMT");
    assert.equal(resolved.version, "0.9.7");
    assert.deepEqual(resolved.assets, {
      "x86_64-linux": {
        url: "https://cli.coderabbit.ai/releases/0.9.7/coderabbit-linux-x64.zip",
        hash: "sha256-E4LYG2uYv73m56+9Upw6sfMVTLtsvfXYvrOIMYq1nFw=",
        checksumSource: "https://cli.coderabbit.ai/releases/0.9.7/SHA256SUMS",
      },
      "aarch64-linux": {
        url: "https://cli.coderabbit.ai/releases/0.9.7/coderabbit-linux-arm64.zip",
        hash: "sha256-MzgodMvbIBEJ6hQPS0HxQUNJHDoRZFjUcekmQKh+amc=",
        checksumSource: "https://cli.coderabbit.ai/releases/0.9.7/SHA256SUMS",
      },
    });
    assert.deepEqual(resolved.released, { at: "2026-11-24T11:09:17.000Z", kind: "published" });
  });

  it("extracts hashes from ./name lines in checksumsFor", () => {
    const text = SUMS.toString("utf8");
    assert.deepEqual(checksumsFor(text, "coderabbit-linux-x64.zip", false), [
      "1382d81b6b98bfbde6e7afbd529c3ab1f3154cbb6cbdf5d8beb388318ab59c5c",
    ]);
    assert.deepEqual(checksumsFor(text, "coderabbit-linux-arm64.zip", false), [
      "33382874cbdb201109ea140f4b41f14143491c3a116458d471e92640a87e6a67",
    ]);
  });

  it("rejects tampered SHA256SUMS with Skip(integrity)", () => {
    const tampered = Buffer.from(SUMS.toString("utf8").replace("0.9.7", "0.9.8") + "\n");
    assert.equal(verifyCoderabbitSignature(tampered, SIG, KEY), false);
    assert.throws(
      () => resolveCoderabbitRelease("0.9.7", VERSION, tampered, SIG, KEY),
      (err: unknown) => err instanceof Skip && err.kind === "integrity" && err.version === "0.9.7",
    );
  });

  it("rejects corrupted signature with Skip(integrity)", () => {
    const badSig = Buffer.from(SIG);
    badSig[badSig.length - 1] ^= 0xff;
    assert.throws(
      () => resolveCoderabbitRelease("0.9.7", VERSION, SUMS, badSig, KEY),
      (err: unknown) => err instanceof Skip && err.kind === "integrity",
    );
  });

  it("rejects nightly versions", () => {
    assert.throws(
      () => resolveCoderabbitRelease("0.9.2-nightly.main.20261102.268.1", VERSION, SUMS, SIG, KEY),
      /not a stable X\.Y\.Z/,
    );
  });

  it("rejects VERSION mismatch against requested version", () => {
    assert.throws(
      () => resolveCoderabbitRelease("0.9.8", VERSION, SUMS, SIG, KEY),
      (err: unknown) => err instanceof Skip && err.kind === "integrity",
    );
  });

  it("rejects VERSION bytes whose hash disagrees with signed SHA256SUMS", () => {
    const alteredVersion = Buffer.from("0.9.7\r\n");
    assert.throws(
      () => resolveCoderabbitRelease("0.9.7", alteredVersion, SUMS, SIG, KEY),
      (err: unknown) => err instanceof Skip && err.kind === "integrity",
    );
  });
});
