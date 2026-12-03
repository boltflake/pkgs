import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Client, Issue } from "../scripts/ci/gh.ts";
import { LABEL, normalizeBody, reconcileIssues } from "../scripts/ci/issues.ts";
import { parseUpdaterState } from "../scripts/ci/state.ts";
import { obs } from "../scripts/update.ts";

function fakeClient(initial: Issue[] = []): { gh: Client; issues: Issue[]; calls: string[] } {
  const issues = initial.map((i) => ({ ...i }));
  const calls: string[] = [];
  let nextNum = Math.max(0, ...issues.map((i) => i.number)) + 1;
  const gh: Client = {
    actions: null,
    dispatch: async () => {},
    commitStatus: async () => {},
    listIssues: async () => issues.filter((i) => i.state === "open"),
    createIssue: async (title, body, labels) => {
      calls.push(`create:${title}`);
      issues.push({ number: nextNum++, title, body, labels, state: "open" });
    },
    updateIssue: async (number, body) => {
      calls.push(`update:${number}`);
      const item = issues.find((i) => i.number === number);
      if (item) item.body = body;
    },
    closeIssue: async (number) => {
      calls.push(`close:${number}`);
      const item = issues.find((i) => i.number === number);
      if (item) item.state = "closed";
    },
  };
  return { gh, issues, calls };
}

describe("issues reconciliation and state parsing", () => {
  it("preserves browser-waiting since timestamp across runs and avoids no-op updates on RUN_URL change", async () => {
    const { gh, issues, calls } = fakeClient();
    const t0 = new Date("2026-12-01T00:00:00.000Z");
    const t1 = new Date("2026-12-02T00:00:00.000Z");
    const rev = "a".repeat(40);

    await reconcileIssues([obs("browser-waiting", "browser-unstable", rev, "waiting on chrome")], gh, {
      now: t0,
      runUrl: "https://github.com/boltflake/pkgs/actions/runs/1",
    });
    assert.equal(calls.length, 1);
    assert.equal(issues.length, 1);

    const state1 = parseUpdaterState(issues);
    assert.deepEqual(state1.waits["browser-unstable"], { since: t0.toISOString(), from: rev });

    // Second run 24h later with a different RUN_URL: must NOT PATCH the issue, and must keep original `since`.
    await reconcileIssues([obs("browser-waiting", "browser-unstable", rev, "waiting on chrome")], gh, {
      now: t1,
      runUrl: "https://github.com/boltflake/pkgs/actions/runs/2",
    });
    assert.equal(calls.length, 1);
    const state2 = parseUpdaterState(issues);
    assert.deepEqual(state2.waits["browser-unstable"], { since: t0.toISOString(), from: rev });
  });

  it("extracts held versions from test-failed issues and closes them on test-passed", async () => {
    const { gh, issues } = fakeClient();
    await reconcileIssues([obs("test-failed", "coderabbit", "0.9.8", "aarch64-linux: failed")], gh);
    const state = parseUpdaterState(issues);
    assert.deepEqual(state.held, ["coderabbit\x000.9.8"]);

    await reconcileIssues([obs("test-passed", "coderabbit", "0.9.9")], gh);
    assert.equal(issues[0].state, "closed");
  });

  it("coalesces dual-arch test-failed observations into one stable issue and closes cleanly", async () => {
    const { gh, issues, calls } = fakeClient();
    const pair = [
      obs("test-failed", "boat", "1.0.113", "x86_64-linux: failed checks: boat"),
      obs("test-failed", "boat", "1.0.113", "aarch64-linux: failed checks: boat"),
    ];
    await reconcileIssues(pair, gh);
    assert.equal(issues.length, 1);
    assert.match(issues[0].body, /aarch64-linux/);
    assert.match(issues[0].body, /x86_64-linux/);
    assert.deepEqual(parseUpdaterState(issues).held, ["boat\x001.0.113"]);

    // Second run with reversed observation order must NOT PATCH the issue.
    await reconcileIssues([...pair].reverse(), gh);
    assert.equal(calls.length, 1);

    // Passing next version closes the single issue and clears the hold.
    await reconcileIssues([obs("test-passed", "boat", "1.0.114")], gh);
    assert.equal(issues[0].state, "closed");
    assert.deepEqual(parseUpdaterState(issues.filter((i) => i.state === "open")).held, []);
  });

  it("scopes browser-failed and browser-ok per architecture", async () => {
    const { gh, issues } = fakeClient();
    await reconcileIssues([
      obs("browser-failed", "browser-unstable", "b".repeat(40), "x86_64-linux: 404", "chromium@x86_64-linux"),
    ], gh);
    assert.equal(issues.length, 1);

    // Passing on aarch64-linux must NOT close the x86_64-linux failure.
    await reconcileIssues([
      obs("browser-ok", "browser-unstable", null, "aarch64-linux", "chromium@aarch64-linux"),
    ], gh);
    assert.equal(issues[0].state, "open");

    // Passing on x86_64-linux closes it.
    await reconcileIssues([
      obs("browser-ok", "browser-unstable", null, "x86_64-linux", "chromium@x86_64-linux"),
    ], gh);
    assert.equal(issues[0].state, "closed");
  });

  it("closes nondeterministic and per-system update-failed on cache-ok, and publish update-failed on test-passed", async () => {
    const { gh, issues } = fakeClient();
    await reconcileIssues([
      obs("nondeterministic", "boat", null, "hash mismatch", "x86_64-linux"),
      obs("update-failed", null, null, "push failed"),
      obs("browser-failed", "browser-unstable", "b".repeat(40), "404", "google-chrome@x86_64-linux"),
    ], gh);
    assert.equal(issues.filter((i) => i.state === "open").length, 3);
    assert.deepEqual(parseUpdaterState(issues).retest, ["browser-unstable"]);

    await reconcileIssues([
      obs("cache-ok", null, null, "pushed 2 paths", "x86_64-linux"),
      obs("test-passed", "boat", "1.0.113"),
      obs("browser-ok", "browser-unstable", null, "x86_64-linux", "google-chrome@x86_64-linux"),
    ], gh);
    assert.equal(issues.filter((i) => i.state === "open").length, 0);
  });

  it("strips trailing Run URL in normalizeBody", () => {
    assert.equal(
      normalizeBody("hello\n\nRun: https://example.com/runs/1\n"),
      normalizeBody("hello\n\nRun: https://example.com/runs/2\n"),
    );
    assert.equal(LABEL, "automation");
  });
});
