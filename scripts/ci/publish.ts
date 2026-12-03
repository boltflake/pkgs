// Publish a tested set of updated pins to main (the publish job).
//
//   node scripts/ci/publish.ts CANDIDATE_DIR EXPECTED_TREE
//
// Applies CANDIDATE_DIR/*.json to versions/, verifies the resulting git tree
// matches EXPECTED_TREE, posts the `tested` status on a temporary bot ref,
// and pushes to main without force. Re-dispatches update.yml if main moved.
import { copyFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { git, readJson, shownVersion, tryRun, VERSIONS, type Pin } from "../lib/util.ts";
import { obs, type Observation } from "../update.ts";
import { client } from "./gh.ts";

export const MAX_ATTEMPTS = 3;

export function commitTitle(pins: Pin[]): string {
  if (pins.length === 1) return `update ${pins[0].name} to ${shownVersion(pins[0])}`;
  return `update ${pins.map((p) => p.name).sort().join(", ")}`;
}

async function main(argv: string[]): Promise<void> {
  const [candidateDir, expectedTree] = argv;
  if (!candidateDir || !expectedTree) {
    console.error("usage: publish.ts CANDIDATE_DIR EXPECTED_TREE");
    process.exit(2);
  }
  const files = readdirSync(candidateDir).filter((f) => f.endsWith(".json")).sort();
  if (!files.length) {
    console.log(JSON.stringify({ observations: [], published: null, sha: null, dryRun: null }, null, 2));
    return;
  }
  const pins: Pin[] = [];
  for (const f of files) {
    copyFileSync(join(candidateDir, f), join(VERSIONS, f));
    pins.push(readJson<Pin>(join(VERSIONS, f)));
  }
  git("add", "versions");
  const tree = git("write-tree");
  if (tree !== expectedTree) {
    throw new Error(`candidate tree ${tree} does not match tested tree ${expectedTree}`);
  }
  const gh = client();
  const title = commitTitle(pins);
  const runId = process.env.RUN_ID ?? "local";
  const runUrl = process.env.RUN_URL;
  const attempt = Number(process.env.ATTEMPT ?? "0");
  const body = `${title}\n\nBoltflake-Pkgs-Run: ${runId}\n`;

  if (process.env.DRY_RUN === "true") {
    console.log(JSON.stringify({
      observations: pins.map((p) => obs("test-passed", p.name, p.version)),
      published: tree,
      sha: git("rev-parse", "HEAD"),
      dryRun: [{ action: "publish", title, tree }],
    }, null, 2));
    return;
  }

  git("config", "user.name", "boltflake-bot");
  git("config", "user.email", "boltflake-bot@users.noreply.github.com");
  git("commit", "-m", body);
  const sha = git("rev-parse", "HEAD");
  const ref = `refs/heads/bot/candidate/${runId}`;
  const observations: Observation[] = [];

  const pushArgs = (refspec: string) => {
    const token = process.env.GH_TOKEN;
    const auth = token
      ? ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`]
      : [];
    return [...auth, "push", "origin", refspec];
  };

  try {
    git(...pushArgs(`${sha}:${ref}`));
    await gh.commitStatus(sha, "tested", "success", "Tested on x86_64-linux and aarch64-linux", runUrl);
    const push = tryRun("git", pushArgs(`${sha}:refs/heads/main`));
    if (push.status !== 0) {
      if (attempt + 1 < MAX_ATTEMPTS) {
        await gh.dispatch("update.yml", "main", { attempt: String(attempt + 1), dry_run: "false" });
      } else {
        observations.push(obs("update-failed", null, null, `push to main failed after ${MAX_ATTEMPTS} attempts: ${push.stderr}`));
      }
      console.log(JSON.stringify({ observations, published: null, sha: null, dryRun: null }, null, 2));
      return;
    }
    for (const p of pins) observations.push(obs("test-passed", p.name, p.version));
    // The status page, at once: GitHub starts no workflow_run for a run its
    // own token dispatched, and the hourly rebuild may be most of an hour off.
    await gh.dispatch("pages.yml", "main").catch((e) => console.error(`publish: couldn't start pages.yml: ${e?.message ?? e}`));
    console.log(JSON.stringify({ observations, published: tree, sha, dryRun: null }, null, 2));
  } finally {
    tryRun("git", pushArgs(`:${ref}`));
  }
}

if (import.meta.main) await main(process.argv.slice(2));
