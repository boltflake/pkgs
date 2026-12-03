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
```

## Local verification

```sh
nix fmt -- --fail-on-change
nix flake check -L
nix build .#boat .#agent-browser .#coderabbit -L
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

## Adding a package

1. Add a version pin in `versions/<name>.json` and its package expression in `pkgs/<name>/package.nix`.
2. Wire it into `pkgs/default.nix`, `lib/overlay.nix`, `lib/module-core.nix`, `docs/acceptance-matrix.md`, and `README.md`.
3. If the package is unfree, add its `lib.getName` to `pkgs/unfree.nix` and do **not** add it to `ci/cache-allowlist.json`. The `licences` check and `scripts/ci/cache.ts` both enforce this boundary.
4. Add its upstream resolver to `shared/sources.ts` and `scripts/update.ts` / `scripts/lib/vendors.ts`, plus unit tests in `tests/`.

## Enabling the binary cache

1. Create a public Cachix cache (suggested name: `boltflake-pkgs`).
2. Set `publicKey` in `lib/cache.nix`.
3. Add matching `nixConfig` blocks to `flake.nix`, `templates/default/flake.nix`, and `templates/home-manager/flake.nix`, and document the URL and public key in `README.md` (`nix flake check`'s `cache-settings` check verifies all of them match).
4. Set repository variables `UPDATES=true`, `CACHIX_CACHE=boltflake-pkgs`, and secret `CACHIX_AUTH_TOKEN`.
