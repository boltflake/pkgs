// Run the flake's checks on one system, record the built allowlisted
// packages' store paths and narHashes (for cache.ts), and emit
// observations-test-<system>.json for issue tracking and hold state.
//
//   node scripts/ci/test.ts SET SYSTEM OUT_DIR [--agent-browser] [--candidate-dir=DIR]
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentBrowserSmoke } from "../agent-browser-smoke.ts";
import { narHashes, nixCalls, readJson, rewriteJson, ROOT, run, tryRun, type Pin } from "../lib/util.ts";
import { obs, type Observation } from "../update.ts";

interface CheckEntry { drv: string; out: string }

function evaluateChecks(system: string, flakeRef = "."): Record<string, CheckEntry> {
  const out = run("nix", [
    "eval", "--json", `${flakeRef}#checks.${system}`,
    "--apply", "cs: builtins.mapAttrs (_: d: { drv = d.drvPath; out = d.outPath; }) cs",
  ]);
  return JSON.parse(out);
}

function buildChecks(names: string[], checks: Record<string, CheckEntry>): string[] {
  if (!names.length) return [];
  const targets = names.map((n) => `${checks[n].drv}^*`);
  const all = tryRun("nix", ["build", "--no-link", "-L", ...targets], { stdio: ["ignore", "inherit", "inherit"] });
  if (all.status === 0) return [];
  const failed: string[] = [];
  for (const n of names) {
    const one = tryRun("nix", ["build", "--no-link", "-L", `${checks[n].drv}^*`], { stdio: ["ignore", "inherit", "inherit"] });
    if (one.status !== 0) failed.push(n);
  }
  return failed;
}

/** When a multi-package candidate fails, test each changed pin individually
 * on a clean archive of HEAD so only broken pins are held on the next run. */
async function isolateBrokenPins(
  candidateDir: string,
  system: string,
  runSmoke: boolean,
  combinedFailed: string[],
): Promise<Observation[]> {
  const files = readdirSync(candidateDir).filter((f) => f.endsWith(".json")).sort();
  const pins = files.map((f) => ({ file: f, pin: readJson<Pin>(join(candidateDir, f)) }));
  if (pins.length === 0) {
    return [obs("test-failed", null, null, `${system}: ${combinedFailed.join(", ")}`)];
  }
  if (pins.length === 1) {
    const { pin } = pins[0];
    return [obs("test-failed", pin.name, pin.version, `${system}: failed checks: ${combinedFailed.join(", ")}`)];
  }

  const broken: Observation[] = [];
  for (const { file, pin } of pins) {
    const dir = mkdtempSync(join(tmpdir(), "boltflake-isolate-"));
    try {
      const tar = join(dir, "head.tar");
      run("git", ["archive", "--format=tar", "-o", tar, "HEAD"]);
      run("tar", ["-xf", tar, "-C", dir]);
      rmSync(tar, { force: true });
      copyFileSync(join(candidateDir, file), join(dir, "versions", file));
      const checks = evaluateChecks(system, `path:${dir}`);
      const failed = buildChecks(Object.keys(checks).sort(), checks);
      if (runSmoke && checks["agent-browser"] && !failed.includes("agent-browser")) {
        if (!(await agentBrowserSmoke(checks["agent-browser"].out))) failed.push("agent-browser-smoke");
      }
      if (failed.length) {
        broken.push(obs("test-failed", pin.name, pin.version, `${system}: failed checks: ${failed.join(", ")}`));
      }
    } catch (e: any) {
      broken.push(obs("test-failed", pin.name, pin.version, `${system}: evaluation failed: ${String(e?.message ?? e).replaceAll(dir, "<tree>").slice(0, 400)}`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (broken.length) return broken;
  // Every pin passed alone, so they conflict together.
  return pins.map(({ pin }) => obs("test-failed", pin.name, pin.version, `${system}: failed in combined candidate: ${combinedFailed.join(", ")}`));
}

export async function main(argv: string[]): Promise<void> {
  const positional = argv.filter((a) => !a.startsWith("--"));
  const flag = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
  if (positional.length !== 3) {
    console.error("usage: test.ts SET SYSTEM OUT_DIR [--agent-browser] [--candidate-dir=DIR]");
    process.exit(2);
  }
  const [set, system, outDir] = positional;
  const candidateDir = flag("candidate-dir");
  const runSmoke = argv.includes("--agent-browser");
  mkdirSync(outDir, { recursive: true });

  let checks: Record<string, CheckEntry> = {};
  let names: string[] = [];
  let failed: string[] = [];
  try {
    checks = evaluateChecks(system);
    names = Object.keys(checks).sort();
    const firstFail = buildChecks(names, checks);
    failed = buildChecks(firstFail, checks);
  } catch (e: any) {
    console.error(`${set} on ${system}: evaluation failed: ${String(e?.message ?? e)}`);
    failed = ["eval"];
  }

  if (runSmoke && checks["agent-browser"] && !failed.includes("agent-browser")) {
    const ok = await agentBrowserSmoke(checks["agent-browser"].out);
    if (!ok) failed.push("agent-browser-smoke");
  }

  const allowlist = readJson<string[]>(join(ROOT, "ci", "cache-allowlist.json"));
  const built = allowlist.filter((p) => checks[p] && !failed.includes(p));
  const manifest: Record<string, { path: string; narHash: string }> = {};
  const info = built.length ? tryRun("nix", ["path-info", "--json", ...built.map((p) => checks[p].out)]) : null;
  if (info?.status === 0) {
    const hashes = narHashes(info.stdout);
    for (const p of built) {
      if (hashes.has(checks[p].out)) manifest[p] = { path: checks[p].out, narHash: hashes.get(checks[p].out)! };
    }
  }

  const observations: Observation[] = failed.length && candidateDir
    ? await isolateBrokenPins(candidateDir, system, runSmoke, failed)
    : [];

  rewriteJson(join(outDir, `manifest-${set}-${system}.json`), manifest);
  rewriteJson(join(outDir, `observations-test-${system}.json`), { observations });
  rewriteJson(join(outDir, `${set}-${system}.json`), {
    set,
    system,
    passed: failed.length === 0,
    failed,
    checked: names,
    nixCalls,
  });
  console.log(`${set} on ${system}: ${failed.length ? `FAILED ${failed.join(", ")}` : "passed"}`);
  if (failed.length) process.exit(1);
}

if (import.meta.main) await main(process.argv.slice(2));
