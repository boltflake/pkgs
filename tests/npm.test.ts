// npm dependency trees (scripts/lib/npm.ts) against a fake registry.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkNpmVersion, parseRange, pick, resolveTree as resolveFor, satisfies, tarballUrl, type Candidate, type Registry, type VersionDoc } from "../scripts/lib/npm.ts";

const REG = "https://registry.npmjs.org";
const NODE = "24.22.3";
const resolveTree = (registry: string, deps: Record<string, string>, reg: Registry) => resolveFor(registry, deps, reg, NODE);
const INTEGRITY = `sha512-${"A".repeat(86)}==`;

/** A registry of packages: name -> version -> dependencies, plus extra
 * fields for one version. */
function fake(pkgs: Record<string, Record<string, Record<string, string>>>, extra: Record<string, Partial<VersionDoc>> = {}, latest: Record<string, string> = {}) {
  const asked: string[] = [];
  const doc = (name: string, version: string): VersionDoc => ({
    name, version, license: "MIT", dependencies: pkgs[name][version],
    dist: { tarball: tarballUrl(REG, name, version), integrity: INTEGRITY },
    ...extra[`${name}@${version}`],
  });
  const registry: Registry = {
    async packument(name) {
      asked.push(name);
      if (!pkgs[name]) throw new Error(`no ${name}`);
      const tags: Record<string, string> = latest[name] ? { latest: latest[name] } : {};
      return { versions: Object.fromEntries(Object.keys(pkgs[name]).map((v) => [v, doc(name, v)])), "dist-tags": tags };
    },
    async version(name, version) {
      return doc(name, version);
    },
  };
  return { registry, asked };
}

const versionsOf = (tree: Record<string, { version: string }>) => Object.fromEntries(Object.entries(tree).map(([k, m]) => [k, m.version]));

describe("npm version ranges", () => {
  const cases: [string, string[], string[]][] = [
    ["^1.2.3", ["1.2.3", "1.9.0"], ["1.2.2", "2.0.0", "1.3.0-beta.1"]],
    ["^0.2.3", ["0.2.3", "0.2.9"], ["0.3.0", "0.2.2"]],
    ["^0.0.3", ["0.0.3"], ["0.0.4"]],
    ["^0.x", ["0.0.1", "0.9.9"], ["1.0.0"]],
    ["~1.2.3", ["1.2.3", "1.2.9"], ["1.3.0"]],
    ["~1", ["1.0.0", "1.9.9"], ["2.0.0"]],
    ["1.x", ["1.0.0", "1.5.0"], ["2.0.0", "0.9.0"]],
    ["1.2", ["1.2.0", "1.2.7"], ["1.3.0"]],
    ["*", ["0.0.1", "9.9.9"], ["1.0.0-rc.1"]],
    ["", ["1.0.0"], []],
    [">=1.2.0 <2", ["1.2.0", "1.99.0"], ["2.0.0", "1.1.9"]],
    [">= 1.2", ["1.2.0"], ["1.1.0"]],
    [">1.2", ["1.3.0"], ["1.2.9"]],
    ["<=1.2", ["1.2.9"], ["1.3.0"]],
    ["1.2.3 - 2.3", ["1.2.3", "2.3.9"], ["2.4.0", "1.2.2"]],
    ["^7.16.0 || ^8.0.0", ["7.16.0", "8.14.1"], ["7.15.0", "9.0.0"]],
    ["=2.0.0", ["2.0.0"], ["2.0.1"]],
    ["v2.0.0", ["2.0.0"], ["2.0.1"]],
  ];
  for (const [range, yes, no] of cases) {
    it(`${JSON.stringify(range)}`, () => {
      for (const v of yes) assert.ok(satisfies(v, range), `${v} should satisfy ${range}`);
      for (const v of no) assert.ok(!satisfies(v, range), `${v} should not satisfy ${range}`);
    });
  }

  it("refuses what it doesn't model", () => {
    for (const r of ["latest", "npm:other@1", "git+https://x/y.git", "file:../x", "^1.0.0-beta.1", "1.2.3.4"]) {
      assert.throws(() => parseRange(r), /unsupported version range/, r);
    }
  });

  const plain = (vs: string[]): Record<string, Candidate> => Object.fromEntries(vs.map((v) => [v, {}]));

  it("picks the latest tag when it satisfies, else the newest release", () => {
    const vs = plain(["1.0.0", "1.1.0", "1.2.0", "2.0.0", "1.3.0-beta.1"]);
    assert.equal(pick(vs, "^1.0.0", "1.1.0", NODE), "1.1.0");
    assert.equal(pick(vs, "^1.0.0", "2.0.0", NODE), "1.2.0");
    assert.equal(pick(vs, "^1.0.0", undefined, NODE), "1.2.0");
    assert.equal(pick(vs, "^3.0.0", undefined, NODE), null);
  });

  it("passes over deprecated versions and ones too new for Node, as npm does", () => {
    const vs: Record<string, Candidate> = {
      "1.0.0": {}, "1.1.0": { deprecated: "use 1.0.0" }, "1.2.0": { engines: { node: ">=99" } }, "1.3.0": { deprecated: "x", engines: { node: ">=99" } },
    };
    assert.equal(pick(vs, "^1.0.0", "1.1.0", NODE), "1.0.0", "a deprecated latest");
    assert.equal(pick(vs, "^1.0.0", "1.2.0", NODE), "1.0.0", "a latest too new for Node");
    assert.equal(pick(vs, "^1.0.0", undefined, NODE), "1.0.0");
    assert.equal(pick(vs, "^1.0.0", undefined, "99.0.0"), "1.2.0", "runs on Node 99");
    // With no good version: one that runs on Node, then one not deprecated, then the newest.
    assert.equal(pick({ "1.0.0": { deprecated: "x" }, "1.1.0": { engines: { node: ">=99" } } }, "^1.0.0", undefined, NODE), "1.0.0");
    assert.equal(pick({ "1.0.0": { deprecated: "x", engines: { node: ">=99" } }, "1.1.0": { engines: { node: ">=99" } } }, "^1.0.0", undefined, NODE), "1.1.0");
    assert.equal(pick({ "1.0.0": { deprecated: "x" }, "1.1.0": { deprecated: "x" } }, "^1.0.0", undefined, NODE), "1.1.0");
    assert.equal(pick({ "1.0.0": { engines: { node: ">=12 || ^10.13" } } }, "^1.0.0", "1.0.0", NODE), "1.0.0");
    assert.throws(() => pick({ "1.0.0": { engines: { node: ">=18.0.0-0" } } }, "^1.0.0", "1.0.0", NODE), /engines\.node ">=18\.0\.0-0" is not a range/);
    // engines.node is read only where npm would weigh it.
    assert.equal(pick({ "1.0.0": { engines: { node: "bogus" } }, "1.1.0": {} }, "^1.0.0", undefined, NODE), "1.1.0");
  });
});

describe("npm dependency trees", () => {
  it("hoists what it can and nests a conflicting version under its dependent", async () => {
    const { registry } = fake({
      a: { "1.0.0": { c: "^1.0.0" } },
      b: { "1.0.0": { c: "^2.0.0", d: "^1.0.0" } },
      c: { "1.0.0": {}, "1.5.0": {}, "2.0.0": {} },
      d: { "1.0.0": { c: "^2.0.0", a: "^1.0.0" } },
    });
    const tree = await resolveTree(REG, { b: "^1.0.0", a: "^1.0.0" }, registry);
    assert.deepEqual(versionsOf(tree), {
      "node_modules/a": "1.0.0",
      "node_modules/b": "1.0.0",
      // a (processed first, by name) takes the top-level c.
      "node_modules/b/node_modules/c": "2.0.0",
      "node_modules/c": "1.5.0",
      // d needs c@2 too: the top-level c doesn't do, so it gets its own; a cycle back to a is reused.
      "node_modules/d": "1.0.0",
      "node_modules/d/node_modules/c": "2.0.0",
    });
    assert.deepEqual(Object.keys(tree), [...Object.keys(tree)].sort(), "sorted by path");
    assert.deepEqual(tree["node_modules/a"], { version: "1.0.0", url: `${REG}/a/-/a-1.0.0.tgz`, hash: INTEGRITY, license: "MIT" });
  });

  it("places a version as high as it goes without a conflict, as npm does", async () => {
    // npm 11: a@1 needs b@2 (b@1 is at the top), b@2 needs foo@2 (foo@1 is):
    // foo@2 goes under a, not under a's b.
    const { registry } = fake({
      a: { "1.0.0": { b: "^2.0.0" } },
      b: { "1.0.0": {}, "2.0.0": { foo: "^2.0.0" } },
      foo: { "1.0.0": {}, "2.0.0": {} },
    });
    const tree = await resolveTree(REG, { a: "^1.0.0", b: "^1.0.0", foo: "^1.0.0" }, registry);
    assert.deepEqual(versionsOf(tree), {
      "node_modules/a": "1.0.0",
      "node_modules/a/node_modules/b": "2.0.0",
      "node_modules/a/node_modules/foo": "2.0.0",
      "node_modules/b": "1.0.0",
      "node_modules/foo": "1.0.0",
    });
  });

  it("stops where npm would replace a placed version instead of nesting", async () => {
    // npm 11: a takes any c, so c@2 for b replaces the top-level c@1.
    const pkgs = (aWants: string) => ({
      a: { "1.0.0": { c: aWants } },
      b: { "1.0.0": { c: "^2.0.0" } },
      c: { "1.0.0": {}, "2.0.0": {} },
    });
    const any = fake(pkgs("*"), {}, { c: "1.0.0" });
    await assert.rejects(resolveTree(REG, { a: "^1.0.0", b: "^1.0.0" }, any.registry), /npm would replace node_modules\/c@1\.0\.0 with 2\.0\.0/);
    // When a needs c@1, npm nests c@2 under b, as this does.
    const one = fake(pkgs("^1.0.0"), {}, { c: "1.0.0" });
    assert.deepEqual(versionsOf(await resolveTree(REG, { a: "^1.0.0", b: "^1.0.0" }, one.registry)), {
      "node_modules/a": "1.0.0",
      "node_modules/b": "1.0.0",
      "node_modules/b/node_modules/c": "2.0.0",
      "node_modules/c": "1.0.0",
    });
  });

  it("doesn't hoist a version over a package that already uses another", async () => {
    // Under a sit b@2 and c; c already uses the top-level foo@1. b@2 needs
    // foo@2: under a it would shadow c's foo@1, so it stays under b.
    const { registry } = fake({
      a: { "1.0.0": { b: "^2.0.0", c: "^1.0.0" } },
      b: { "1.0.0": {}, "2.0.0": { foo: "^2.0.0" } },
      c: { "1.0.0": { foo: "^1.0.0" }, "2.0.0": {} },
      foo: { "1.0.0": {}, "2.0.0": {} },
    });
    const tree = await resolveTree(REG, { a: "^1.0.0", b: "^1.0.0", c: "^2.0.0", foo: "^1.0.0" }, registry);
    assert.deepEqual(versionsOf(tree), {
      "node_modules/a": "1.0.0",
      "node_modules/a/node_modules/b": "2.0.0",
      "node_modules/a/node_modules/b/node_modules/foo": "2.0.0",
      "node_modules/a/node_modules/c": "1.0.0",
      "node_modules/b": "1.0.0",
      "node_modules/c": "2.0.0",
      "node_modules/foo": "1.0.0",
    });
  });

  it("takes a dependency named like an Object property as a name", async () => {
    // a's own dependencies don't include "constructor", though every object
    // inherits one.
    const { registry } = fake({
      a: { "1.0.0": { b: "^2.0.0" } },
      b: { "1.0.0": {}, "2.0.0": { constructor: "^2.0.0" } },
      constructor: { "1.0.0": {}, "2.0.0": {} },
    });
    const tree = await resolveTree(REG, { a: "^1.0.0", b: "^1.0.0", constructor: "^1.0.0" }, registry);
    assert.deepEqual(versionsOf(tree), {
      "node_modules/a": "1.0.0",
      "node_modules/a/node_modules/b": "2.0.0",
      "node_modules/a/node_modules/constructor": "2.0.0",
      "node_modules/b": "1.0.0",
      "node_modules/constructor": "1.0.0",
    });
  });

  it("installs optional dependencies and scoped packages, and leaves out optional peers", async () => {
    const { registry } = fake(
      { "@s/x": { "1.0.0": {} }, y: { "1.0.0": {} }, w: { "1.0.0": {} } },
      { "w@1.0.0": { optionalDependencies: { y: "1" }, peerDependencies: { z: "^1" }, peerDependenciesMeta: { z: { optional: true } } } },
    );
    const tree = await resolveTree(REG, { "@s/x": "^1.0.0", w: "1.0.0" }, registry);
    assert.deepEqual(versionsOf(tree), { "node_modules/@s/x": "1.0.0", "node_modules/w": "1.0.0", "node_modules/y": "1.0.0" });
    assert.equal(tree["node_modules/@s/x"].url, `${REG}/@s/x/-/x-1.0.0.tgz`);
  });

  it("stops at anything it can't pin faithfully", async () => {
    const bad: [Partial<VersionDoc>, RegExp][] = [
      [{ scripts: { postinstall: "node build.js" } }, /install scripts/],
      [{ hasInstallScript: true }, /install scripts/],
      [{ gypfile: true }, /install scripts/],
      [{ os: ["linux"] }, /platforms/],
      [{ cpu: ["x64"] }, /platforms/],
      [{ bundleDependencies: ["q"] }, /bundles/],
      [{ peerDependencies: { react: "*" } }, /peer dependencies react/],
      [{ license: "GPL-3.0-only" }, /license "GPL-3.0-only"/],
      [{ license: { type: "MIT" } as any }, /license/],
      [{ dist: { tarball: "https://evil.example/x.tgz", integrity: INTEGRITY } }, /tarball/],
      [{ dist: { tarball: tarballUrl(REG, "x", "1.0.0"), integrity: "sha1-abc" } }, /sha512/],
      [{ version: "1.0.1" }, /document is for/],
      [{ _hasShrinkwrap: true }, /npm-shrinkwrap/],
      [{ engines: { node: ">=99" } }, /no release satisfying "\^1\.0\.0" runs on Node 24\.22\.3/],
    ];
    for (const [extra, message] of bad) {
      const { registry } = fake({ x: { "1.0.0": {} } }, { "x@1.0.0": extra });
      await assert.rejects(resolveTree(REG, { x: "^1.0.0" }, registry), message, JSON.stringify(extra));
    }
    const { registry } = fake({ x: { "1.0.0": {} } });
    await assert.rejects(resolveTree(REG, { x: "^2.0.0" }, registry), /no release satisfies/);
    await assert.rejects(resolveTree(REG, { "../x": "^1.0.0" }, registry), /bad dependency name/);
  });

  it("holds an optional peer that is installed anyway to its range", async () => {
    const pkgs = { a: { "1.0.0": {} }, b: { "1.0.0": {}, "2.0.0": {} } };
    const peer = (range: string) => ({ "a@1.0.0": { peerDependencies: { b: range }, peerDependenciesMeta: { b: { optional: true } } } });
    const ok = fake(pkgs, peer("^2.0.0"));
    assert.deepEqual(versionsOf(await resolveTree(REG, { a: "^1.0.0", b: "^2.0.0" }, ok.registry)), { "node_modules/a": "1.0.0", "node_modules/b": "2.0.0" });
    const bad = fake(pkgs, peer("^1.0.0"));
    await assert.rejects(resolveTree(REG, { a: "^1.0.0", b: "^2.0.0" }, bad.registry), /node_modules\/b@2\.0\.0 isn't the "\^1\.0\.0" that node_modules\/a takes as an optional peer/);
    // The package's own optional peers too.
    await assert.rejects(resolveFor(REG, { b: "^2.0.0" }, fake(pkgs).registry, NODE, { b: "^1.0.0" }), /the package takes as an optional peer/);
  });

  it("records a package's engines.node", async () => {
    const { registry } = fake({ x: { "1.0.0": {} } }, { "x@1.0.0": { engines: { node: ">=18" } } });
    assert.equal((await resolveTree(REG, { x: "^1.0.0" }, registry))["node_modules/x"].engines, ">=18");
  });

  it("checks a version's own document", () => {
    const doc: VersionDoc = { name: "freestyle", version: "0.2.24", license: "MIT", dist: { tarball: tarballUrl(REG, "freestyle", "0.2.24"), integrity: INTEGRITY } };
    assert.deepEqual(checkNpmVersion(REG, "freestyle", "0.2.24", doc), { version: "0.2.24", url: `${REG}/freestyle/-/freestyle-0.2.24.tgz`, hash: INTEGRITY, license: "MIT" });
  });
});
