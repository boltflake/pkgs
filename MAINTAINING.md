# Maintaining boltflake/pkgs

## Updating pins

Read-only check of all upstream sources (writes nothing):

```sh
node scripts/update.ts
```

Write changed pins into `versions/`:

```sh
node scripts/update.ts --write
```

Pin a single package by hand:

```sh
node scripts/pin.ts github agent-browser v0.45.0
node scripts/pin.ts github boat boat-cli-v1.0.112
node scripts/pin.ts vendor coderabbit 0.9.7
node scripts/pin.ts vendor freestyle 0.2.24
node scripts/pin.ts vendor sail 0.23.0
node scripts/pin.ts vendor sprite 2026-12-02
```

`freestyle` is an npm package: its pin also holds its dependency tree (`modules`), resolved by `scripts/lib/npm.ts` with npm's rules for picking versions (for the Node the flake's nixpkgs packages, found with `nix eval`) and placing them when the version is first pinned, and kept while the version stays and every package in it still runs on that Node (each module records its `engines.node`; when nixpkgs' Node moves past one, the tree is resolved again). To take newer dependencies at the same version, delete `modules` from `versions/freestyle.json` and pin it again. A dependency that needs an install script, is limited to some platforms, bundles or requires peer dependencies (or conflicts with an optional one), ships an `npm-shrinkwrap.json`, has no release that runs on nixpkgs' Node, would need npm to replace a version it already placed, has a license outside `FREE_LICENSES`, or has an `engines.node` range the resolver can't read stops the update with a `resolve-failed` issue instead of being pinned.

## Local verification

```sh
nix fmt -- --fail-on-change
nix flake check -L
nix build .#boat .#agent-browser .#coderabbit .#freestyle .#sail .#sprite -L
node --test tests/*.test.ts
```

## CodeRabbit release signing key

`keys/coderabbit-release.pem` is the ECDSA P-256 public key embedded in CodeRabbit's official installer (`https://cli.coderabbit.ai/install.sh`, `CODERABBIT_RELEASE_KEY`). Its SPKI SHA-256 fingerprint is:

```text
1dc97df79b7150ffe59efad7486715351fd2b19df2322cc670f013021d3741a5
```

Every `coderabbit` pin update verifies `SHA256SUMS.sig` over `SHA256SUMS` against this key and verifies that `{version}/VERSION` matches the signed `SHA256SUMS` entry.

If CodeRabbit rotates the signing key, automated updates will stop with an `integrity` issue instead of accepting an unsigned or differently signed manifest. To rotate the key safely:

1. Confirm the rotation with upstream (CodeRabbit release notes / official `https://cli.coderabbit.ai/install.sh`).
2. Extract the new PEM public key and verify the latest release's `SHA256SUMS.sig` against `SHA256SUMS` with `openssl dgst -sha256 -verify`.
3. Replace `keys/coderabbit-release.pem`, update the fingerprint above, refresh `tests/fixtures/coderabbit/` if needed, and run `nix flake check -L`.

## Releasing a held version

When a candidate fails tests or signature verification in `update.yml`, an open `automation` issue holds that version so hourly runs do not loop on it (while other packages continue updating). To retry a held version, either close its `automation` issue or trigger `update.yml` via `workflow_dispatch` with `retry=true`.

## Release watcher, status page and health check

Three pieces keep the pins moving without anyone watching:

- **The watcher** (`watcher/`, a Cloudflare Worker) asks every upstream once a minute: boat's update endpoint, agent-browser's latest GitHub release, CodeRabbit's `latest/VERSION` (only a plain `X.Y.Z` counts; a nightly is ignored), freestyle's npm `latest` tag (a prerelease is ignored), Sail's `stable.txt`, Sprite's release channel pointer, and the revisions of `nixos-unstable` and the newest released NixOS channel. When one changes it starts `update.yml`. It decides nothing else: the update run reads upstream again and does all the checking. About once an hour it also starts `pages.yml` and `health.yml`, because GitHub's own schedules skip runs.
- **The status page** (`pages.yml`, `scripts/status.ts`) is a GitHub Pages site built from `main`: each pin's version, when upstream released it, when it reached `main`, its license and whether it is in the binary cache, and, when the watcher answers, whether it is up to date, being tested, held by an issue, or newly found.
- **The health check** (`health.yml`) runs hourly. It starts an ordinary update run (so updates still arrive if the watcher is down) and reads the watcher's `/health`. It opens an `automation` issue when the watcher stops answering or its state is more than 30 minutes old (`watcher-stalled`), when GitHub refuses the watcher's token (`watcher-auth`), or when a version the watcher saw more than two hours ago still isn't on `main` and no open issue explains why (`update-lag`). Each closes itself at the next healthy check.

### Setting up, once

Everything stays switched off until these are set, so the workflows can land first.

1. **Turn updates on.** Set the repository variable `UPDATES` to `true`. From then on `health.yml` starts an update run every hour.
2. **Create the Worker by hand, once.** The deploy workflow's token can only change an existing Worker, so the first deploy is yours. Create a KV namespace (Cloudflare dashboard, or `wrangler kv namespace create`) and note its ID and your account ID. Then, from a checkout of `main`:

   ```sh
   cd watcher
   sed -i "s/KV_NAMESPACE_ID/your-kv-namespace-id/" wrangler.jsonc  # don't commit this
   export CLOUDFLARE_ACCOUNT_ID=your-account-id
   nix shell --inputs-from .. nixpkgs#wrangler -c sh -c '
     wrangler login
     wrangler deploy
     wrangler secret put GITHUB_TOKEN
     wrangler secret put HEALTH_TOKEN'
   git checkout wrangler.jsonc
   ```

   `GITHUB_TOKEN` is a fine-grained GitHub token for this repository only, with Actions set to read and write (it starts the three workflows) and a one-year expiry. `HEALTH_TOKEN` is any long random string, for example from `openssl rand -hex 32`.
3. **Tell the repository about it.** Set:

   | Kind | Name | Value |
   | :--- | :--- | :--- |
   | Secret | `WATCHER_HEALTH_TOKEN` | the same string as the Worker's `HEALTH_TOKEN` |
   | Secret | `CLOUDFLARE_API_TOKEN` | a Cloudflare token that can edit this Worker |
   | Variable | `WATCHER_URL` | the `workers.dev` address `wrangler deploy` printed, without a trailing slash |
   | Variable | `CLOUDFLARE_ACCOUNT_ID` | your Cloudflare account ID |
   | Variable | `WATCHER_KV_ID` | the KV namespace ID |

4. **Check it.** `curl -H "Authorization: Bearer <HEALTH_TOKEN>" <WATCHER_URL>/health` prints the versions the watcher sees. Anything else, or a wrong token, gets a 404. From now on `deploy-watcher.yml` deploys every change to `watcher/` or `shared/` on `main`, waits for the new version to report from a scheduled run, and rolls back if it never does.
5. **Publish the status page.** In the repository's Settings, under Pages, set the source to "GitHub Actions". Set the variable `PAGES` to `true` and run `pages.yml` by hand once. When `https://boltflake.github.io/pkgs/` loads, add the badge to the top of the README (not before: until then the link would be broken):

   ```html
   <a href="https://boltflake.github.io/pkgs/"><img src="docs/live-status.svg" width="272" alt="Live: package status"></a>
   ```

To try the page without publishing it, run `pages.yml` with `dry_run`: it uploads the site as an artifact. Locally, `node scripts/status.ts /tmp/site` writes the same files.

### When a watcher issue opens

- `watcher-stalled`: open the Worker's logs in the Cloudflare dashboard and ask `/health` yourself. A spent KV write quota (1,000 a day on the free plan, shared by every Worker in the account) stops the state being saved; it resets at midnight UTC.
- `watcher-auth`: the GitHub token expired or was revoked. Make a new one the same way and run `wrangler secret put GITHUB_TOKEN` in `watcher/`.
- `update-lag`: look at the latest `update.yml` runs. A run that failed before it could open its own issue is the usual cause.

## Adding a package

1. Add a version pin in `versions/<name>.json` and its package expression in `pkgs/<name>/package.nix`.
2. Wire it into `pkgs/default.nix`, `lib/overlay.nix`, `lib/module-core.nix`, `docs/acceptance-matrix.md`, and `README.md`.
3. If the package is unfree, add its `lib.getName` to `pkgs/unfree.nix` and do **not** add it to `ci/cache-allowlist.json`. The `licences` check and `scripts/ci/cache.ts` both enforce this boundary.
4. Add its upstream resolver to `shared/sources.ts` and `scripts/update.ts` / `scripts/lib/vendors.ts`, plus unit tests in `tests/`.
5. Let the watcher see it: a GitHub-released package in `GITHUB` (`shared/sources.ts`) is polled already; any other needs a source in `SOURCES` in `watcher/src/watcher.ts`. `shared/sources.ts` and `watcher/src/` run on Cloudflare, so they must not import Node modules (`tests/watcher.test.ts` checks).

## Enabling the binary cache

1. Create a public Cachix cache (suggested name: `boltflake-pkgs`).
2. Set `publicKey` in `lib/cache.nix`.
3. Add matching `nixConfig` blocks to `flake.nix`, `templates/default/flake.nix`, and `templates/home-manager/flake.nix`, and document the URL and public key in `README.md` (`nix flake check`'s `cache-settings` check verifies all of them match).
4. Set repository variables `UPDATES=true`, `CACHIX_CACHE=boltflake-pkgs`, and secret `CACHIX_AUTH_TOKEN`.
