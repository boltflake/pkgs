# Acceptance matrix

What each upstream release must satisfy before `boltflake/pkgs` updates its pin.

| Package | Source | Architectures | Integrity check | License | Public cache |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `boat` | `boat.dev` prod version endpoint + `ariana-dot-dev/agent-server` GitHub release | `x86_64-linux`, `aarch64-linux` | Both platforms report the same plain `X.Y.Z`; GitHub asset SHA-256 digests match `SHA256SUMS`; pinned `LICENSE` from tag commit | MIT | Allowed (`ci/cache-allowlist.json`) |
| `agent-browser` | `vercel-labs/agent-browser` GitHub latest release | `x86_64-linux`, `aarch64-linux` | Static musl assets with GitHub SHA-256 digests (checked against any published checksum file); pinned `LICENSE` from tag commit | Apache-2.0 | Allowed (`ci/cache-allowlist.json`) |
| `browser-unstable` / `browser-stable` | `channels.nixos.org` (`nixos-unstable` / newest released `nixos-YY.MM`) | `x86_64-linux`, `aarch64-linux` | `ungoogled-chromium` cached on `cache.nixos.org` for both systems; optional `chromium` and `google-chrome` tracked separately (max 3-day wait) | Free (`ungoogled-chromium`, `chromium`) / Unfree (`google-chrome`) | Only `ungoogled-chromium` / `chromium` (never `google-chrome`) |
| `coderabbit` | `cli.coderabbit.ai/releases` (`latest/VERSION` + versioned folder) | `x86_64-linux`, `aarch64-linux` | Stable `X.Y.Z` only (nightlies rejected); `SHA256SUMS.sig` verified via ECDSA P-256 / SHA-256 against `keys/coderabbit-release.pem`; `{v}/VERSION` matches `v` and its SHA-256 matches signed `SHA256SUMS`; zip hashes taken from signed `SHA256SUMS` | Unfree | **Forbidden** (`pkgs/unfree.nix`, excluded from `ci/cache-allowlist.json`) |
