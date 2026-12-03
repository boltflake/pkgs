// Write one package pin by hand.
//
//   node scripts/pin.ts github <name> <tag>
//   node scripts/pin.ts vendor <name> [version]
//
// Updates versions/<name>.json in place and preserves `released` when the
// version is unchanged (so re-pinning the current release produces no diff).
import { join } from "node:path";
import { BOAT, compareVersions, GITHUB } from "../shared/sources.ts";
import { buildGithubPin } from "./lib/pin-github.ts";
import { currentPin, fail, settleReleased, VERSIONS, writeJson } from "./lib/util.ts";
import { buildVendorPin } from "./lib/vendors.ts";

async function main(argv: string[]): Promise<void> {
  const [kind, name, arg] = argv;
  if (!kind || !name || (kind !== "github" && kind !== "vendor")) {
    console.error("usage: pin.ts github <name> <tag>\n       pin.ts vendor <name> [version]");
    process.exit(2);
  }
  const previous = currentPin(name);
  let pin;
  if (kind === "github") {
    if (!arg) fail("pin.ts github requires a tag");
    if (name === "boat") {
      const wanted = Object.fromEntries(Object.entries(BOAT.platforms).map(([s, p]) => [s, `boat-${p}`]));
      pin = await buildGithubPin("boat", BOAT.repo, arg, wanted, { previous });
    } else {
      const cfg = GITHUB[name] ?? fail(`unknown GitHub package ${name}`);
      pin = await buildGithubPin(name, cfg.repo, arg, cfg.wanted, { licenses: cfg.licenses, previous });
    }
  } else {
    pin = await buildVendorPin(name, arg ?? null, previous);
  }
  const cmp = previous ? compareVersions(pin.version, previous.version) : null;
  const settled = settleReleased(pin, previous, new Date(), cmp !== null && cmp < 0);
  writeJson(join(VERSIONS, `${name}.json`), settled);
  console.log(`pinned ${name} ${settled.version}`);
}

if (import.meta.main) await main(process.argv.slice(2));
