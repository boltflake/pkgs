// Weekly check: are the CI runner images, Node LTS line, and actionlint
// workaround still current?
//
//   node scripts/ci/tooling.ts [ACTIONLINT_PROBE_FILE]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, UA } from "../lib/util.ts";
import { obs, type Observation } from "../update.ts";

const RUNNER_IMAGES = "https://raw.githubusercontent.com/actions/runner-images/main/README.md";
const NODE_RELEASES = "https://nodejs.org/dist/index.json";

export interface Result {
  observations: Observation[];
  unknown: { item: string; why: string }[];
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export function runnerImage(workflowsDir: string, readme: string): Result {
  const ours = new Set<number>();
  for (const f of readdirSync(workflowsDir)) {
    if (!f.endsWith(".yml") && !f.endsWith(".yaml")) continue;
    const text = readFileSync(join(workflowsDir, f), "utf8");
    for (const m of text.matchAll(/\bubuntu-(\d+\.\d+)(?:-arm)?\b/g)) ours.add(Number(m[1]));
  }
  if (!ours.size) return { observations: [], unknown: [{ item: "runner-image", why: "no ubuntu-XX.YY label found in workflows" }] };
  const available = [...readme.matchAll(/\bubuntu-(\d+\.\d+)\b/g)].map((m) => Number(m[1])).filter(Number.isFinite);
  if (!available.length) return { observations: [], unknown: [{ item: "runner-image", why: "no ubuntu-XX.YY label found in runner-images README" }] };
  const newest = Math.max(...available);
  const oldest = Math.min(...ours);
  return {
    observations: [
      newest > oldest
        ? obs("tooling-outdated", "runner-image", String(newest), `GitHub Actions now offers ubuntu-${newest}; workflows use ${[...ours].sort().join(", ")}.`)
        : obs("tooling-ok", "runner-image", String(oldest)),
    ],
    unknown: [],
  };
}

export function nodeMajors(root: string): { majors: number[]; missing: string[] } {
  const specs: [string, RegExp][] = [
    ["package.json", /"node"\s*:\s*">=(\d+)"/g],
    [".github/actions/setup/action.yml", /nodejs_(\d+)|node-version:\s*(\d+)/g],
    ["lib/checks.nix", /nodejs_(\d+)/g],
  ];
  const majors: number[] = [];
  const missing: string[] = [];
  for (const [name, re] of specs) {
    const p = join(root, name);
    const text = existsSync(p) ? readFileSync(p, "utf8") : null;
    const found = text === null ? [] : [...text.matchAll(re)].map((m) => Number(m[1] ?? m[2]));
    if (found.length) majors.push(...found);
    else missing.push(name);
  }
  return { majors, missing };
}

export function nodejs(root: string, index: string): Result {
  const { majors: ours, missing } = nodeMajors(root);
  if (missing.length) return { observations: [], unknown: [{ item: "nodejs", why: `no Node version found in ${missing.join(", ")}` }] };
  let list: unknown;
  try { list = JSON.parse(index); } catch { list = null; }
  const lts = Array.isArray(list)
    ? list.filter((r: any) => typeof r?.lts === "string" && typeof r?.version === "string")
      .map((r: any) => Number(/^v(\d+)\./.exec(r.version)?.[1]))
      .filter(Number.isFinite)
    : [];
  if (!lts.length) return { observations: [], unknown: [{ item: "nodejs", why: "nodejs.org index lists no LTS release" }] };
  const newest = Math.max(...lts);
  const oldest = Math.min(...ours);
  return {
    observations: [
      newest > oldest
        ? obs("tooling-outdated", "nodejs", String(newest), `Node ${newest} is an LTS line; the repo uses Node ${[...new Set(ours)].sort((a, b) => a - b).join(", ")}.`)
        : obs("tooling-ok", "nodejs", String(oldest)),
    ],
    unknown: [],
  };
}

export function actionlintLabels(root: string, probe: string | null): Result {
  if (!existsSync(join(root, ".github", "actionlint.yaml"))) return { observations: [obs("tooling-ok", "actionlint-labels")], unknown: [] };
  if (probe !== "known" && probe !== "unknown") {
    return { observations: [], unknown: [{ item: "actionlint-labels", why: `actionlint probe gave ${probe === null ? "no result" : "an error"}` }] };
  }
  return {
    observations: [
      probe === "known"
        ? obs("tooling-outdated", "actionlint-labels", null, "Pinned actionlint passes without .github/actionlint.yaml; remove the workaround.")
        : obs("tooling-ok", "actionlint-labels"),
    ],
    unknown: [],
  };
}

export async function tooling(root = ROOT, probe: string | null = null, get = fetchText): Promise<Result> {
  const out: Result = { observations: [], unknown: [] };
  const add = (r: Result) => {
    out.observations.push(...r.observations);
    out.unknown.push(...r.unknown);
  };
  const read = async (item: string, url: string, then: (text: string) => Result) => {
    try { add(then(await get(url))); } catch (e: any) { out.unknown.push({ item, why: `${url}: ${e?.message ?? e}` }); }
  };
  await read("runner-image", RUNNER_IMAGES, (t) => runnerImage(join(root, ".github", "workflows"), t));
  await read("nodejs", NODE_RELEASES, (t) => nodejs(root, t));
  add(actionlintLabels(root, probe));
  return out;
}

if (import.meta.main) {
  const file = process.argv[2];
  const probe = file && existsSync(file) ? readFileSync(file, "utf8").trim() : null;
  console.log(JSON.stringify(await tooling(ROOT, probe), null, 2));
}
