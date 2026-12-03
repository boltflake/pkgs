// The hourly backstop's checks (scripts/ci/health.ts) and the reading of
// the watcher's reply they share with the status page.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assess, errorLine, LAG_MS, STUCK_MS } from "../scripts/ci/health.ts";
import { reconcileIssues, type IssueState } from "../scripts/ci/issues.ts";
import type { Client, Issue } from "../scripts/ci/gh.ts";
import { readHealth, STALE_MS } from "../scripts/lib/watcher-health.ts";

const now = new Date(Date.UTC(2026, 11, 3, 12, 17));
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
const reply = (entries: Record<string, [string, number]>, extra: Record<string, unknown> = {}) => ({
  deployed: "v1",
  state: {
    entries: Object.fromEntries(Object.entries(entries).map(([k, [version, age]]) => [k, { version, firstSeen: ago(age) }])),
    sources: {}, dispatch: { pending: false }, deployed: "v1", polledBy: "v1", written: ago(60_000), ...extra,
  },
});
const kinds = (o: { kind: string; package: string | null }[]) => o.map((x) => `${x.kind}${x.package ? `:${x.package}` : ""}`).sort();
const issue = (kind: string, pkg: string | null, version: string | null): IssueState => ({ kind, package: pkg, channel: null, version });
const err = (kind: string, since = 0) => ({ error: { kind, message: `HTTP ${kind}`, since: ago(since) } });

describe("watcher health", () => {
  it("reports a missing, unreadable or stale reply as watcher-stalled and nothing else", () => {
    assert.deepEqual(kinds(assess(null, "curl: (22) 404", { boat: "1" }, [], now)), ["watcher-stalled"]);
    assert.deepEqual(kinds(assess({ deployed: "v1" }, null, {}, [], now)), ["watcher-stalled"]);
    assert.deepEqual(kinds(assess(reply({ boat: ["2", 0] }, { written: ago(STALE_MS + 1) }), null, { boat: "1" }, [], now)), ["watcher-stalled"]);
    assert.deepEqual(kinds(assess(reply({}, { written: "soon" }), null, {}, [], now)), ["watcher-stalled"]);
    assert.equal(readHealth(reply({}, { written: ago(-60 * 60_000) }), now), null, "a heartbeat from the future");
  });

  it("tells an auth error from a rate limit, and a long failure from a short one", () => {
    assert.deepEqual(kinds(assess(reply({}, { sources: { github: err("auth") } }), null, {}, [], now)), ["watcher-alive", "watcher-auth"]);
    assert.match(assess(reply({}, { dispatch: { pending: true, ...err("auth") } }), null, {}, [], now)[0].detail, /dispatch: HTTP auth/);
    assert.deepEqual(kinds(assess(reply({}, { timed: { "pages.yml": err("auth") } }), null, {}, [], now)), ["watcher-alive", "watcher-auth"]);
    assert.deepEqual(kinds(assess(reply({}, { sources: { github: err("rate-limit"), coderabbit: err("auth") } }), null, {}, [], now)), ["watcher-alive", "watcher-auth-ok"],
      "only GitHub's token can fail to authenticate");
    const stuck = assess(reply({}, { sources: { nixos: err("http", STUCK_MS + 1) } }), null, {}, [], now);
    assert.deepEqual([kinds(stuck), /nixos/.test(stuck.find((x) => x.kind === "watcher-stalled")!.detail)], [["watcher-auth-ok", "watcher-stalled"], true]);
    assert.deepEqual(kinds(assess(reply({}, { sources: { nixos: err("http", STUCK_MS - 60_000) } }), null, {}, [], now)), ["watcher-alive", "watcher-auth-ok"]);
  });

  it("reports a version seen over two hours ago and not on main as update-lag", () => {
    const h = reply({
      boat: ["1.0.113", LAG_MS + 1],               // late
      coderabbit: ["0.9.8", LAG_MS - 60_000],      // still within its time
      "agent-browser": ["0.45.0", LAG_MS * 3],     // on main
      "nixos/nixos-unstable": ["a".repeat(40), LAG_MS * 3], // stands for no pin
    });
    const pins = { boat: "1.0.112", coderabbit: "0.9.7", "agent-browser": "0.45.0", "browser-unstable": "b".repeat(40) };
    const o = assess(h, null, pins, [], now);
    assert.deepEqual(kinds(o), ["lag-ok:agent-browser", "update-lag:boat", "watcher-alive", "watcher-auth-ok"]);
    assert.match(o.find((x) => x.kind === "update-lag")!.detail, /saw 1\.0\.113 at .*main has 1\.0\.112/);
  });

  it("lets an open issue about that version, or a failed update, explain the wait", () => {
    const h = reply({ boat: ["1.0.113", LAG_MS * 2], coderabbit: ["0.9.8", LAG_MS * 2] });
    const pins = { boat: "1.0.112", coderabbit: "0.9.7" };
    const lagging = (issues: IssueState[]) => kinds(assess(h, null, pins, issues, now)).filter((k) => k.startsWith("update-lag"));
    assert.deepEqual(lagging([issue("test-failed", "boat", "1.0.113"), issue("integrity", "coderabbit", "0.9.6")]), ["update-lag:coderabbit"]);
    assert.deepEqual(lagging([issue("resolve-failed", "boat", null), issue("no-match", "coderabbit", "0.9.8")]), []);
    assert.deepEqual(lagging([issue("update-failed", null, null)]), []);
    assert.deepEqual(lagging([issue("update-lag", "boat", "1.0.113"), issue("browser-failed", "coderabbit", "0.9.8")]).length, 2, "a lag or a report-only issue explains nothing");
    // Once an explaining issue opens alongside an existing update-lag, lag-ok closes the duplicate lag issue.
    assert.deepEqual(
      kinds(assess(h, null, { boat: "1.0.112" }, [issue("update-lag", "boat", "1.0.113"), issue("test-failed", "boat", "1.0.113")], now)),
      ["lag-ok:boat", "watcher-alive", "watcher-auth-ok"],
    );
  });

  it("trusts no entry of a failing source, and ends a lag issue upstream has moved past", () => {
    const failing = reply({ boat: ["1.0.113", LAG_MS * 2], coderabbit: ["0.9.8", LAG_MS * 2] }, { sources: { boat: err("http") } });
    assert.deepEqual(kinds(assess(failing, null, { boat: "1.0.112", coderabbit: "0.9.7" }, [], now)), ["update-lag:coderabbit", "watcher-alive", "watcher-auth-ok"]);
    const moved = reply({ boat: ["1.0.114", 60_000] });
    assert.deepEqual(kinds(assess(moved, null, { boat: "1.0.112" }, [issue("update-lag", "boat", "1.0.113")], now)), ["lag-ok:boat", "watcher-alive", "watcher-auth-ok"]);
    assert.deepEqual(kinds(assess(moved, null, { boat: "1.0.112" }, [issue("update-lag", "boat", "1.0.114")], now)), ["watcher-alive", "watcher-auth-ok"]);
  });

  it("reads a fetch error the same every hour", () => {
    assert.equal(errorLine("curl: (28) Operation timed out after 20001 milliseconds with 0 bytes received\n"),
      "curl: (28) Operation timed out after the time limit with 0 bytes received");
    assert.equal(errorLine(""), "no reply");
  });

  it("opens one issue per problem and closes each independently on recovery", async () => {
    const issues: Issue[] = [];
    const gh: Client = {
      actions: null,
      dispatch: async () => {},
      commitStatus: async () => {},
      listIssues: async () => issues.filter((i) => i.state === "open"),
      createIssue: async (title, body, labels) => { issues.push({ number: issues.length + 1, title, body, labels, state: "open" }); },
      updateIssue: async (number, body) => { issues[number - 1].body = body; },
      closeIssue: async (number) => { issues[number - 1].state = "closed"; },
    };
    const pins = { boat: "1.0.112" };
    await reconcileIssues(assess(null, "no reply", pins, [], now), gh);
    assert.deepEqual(issues.map((i) => `${i.title} ${i.state}`), ["[watcher-stalled] pkgs open"]);
    // Heartbeat returns but token fails auth: watcher-stalled closes while watcher-auth and update-lag open.
    await reconcileIssues(assess(reply({ boat: ["1.0.113", LAG_MS * 2] }, { sources: { github: err("auth") } }), null, pins, [], now), gh);
    assert.deepEqual(issues.map((i) => `${i.title} ${i.state}`), ["[watcher-stalled] pkgs closed", "[watcher-auth] pkgs open", "[update-lag] boat 1.0.113 open"]);
    await reconcileIssues(assess(reply({ boat: ["1.0.113", LAG_MS * 2] }), null, { boat: "1.0.113" }, [], now), gh);
    assert.deepEqual(issues.map((i) => i.state), ["closed", "closed", "closed"]);
  });
});
