# boltflake/pkgs

<a href="https://boltflake.github.io/pkgs/"><img src="docs/live-status.svg" width="272" alt="Live: package status"></a>

Standalone NixOS packages maintained by [boltflake](https://github.com/boltflake), built cleanly for Linux (`x86_64-linux` and `aarch64-linux`) with pinned upstream releases, disabled self-updaters, and automated checks.

## Packages

| Package | Command(s) | Upstream | License | Binary cache |
| :--- | :--- | :--- | :--- | :--- |
| `boat` | `boat` | [boat.dev](https://boat.dev) | MIT | Yes (when enabled) |
| `agent-browser` | `agent-browser` | [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) | Apache-2.0 | Yes (when enabled) |
| `coderabbit` | `coderabbit`, `cr` | [CodeRabbit CLI](https://www.coderabbit.ai/cli) | Unfree | **Never** (fetched directly from CodeRabbit) |

## Quick start

### Try a package directly

```sh
nix run github:boltflake/pkgs#boat -- --version
nix run github:boltflake/pkgs#agent-browser -- --version
nix run github:boltflake/pkgs#coderabbit -- --version
```

Running a package directly from this flake's own outputs opts in to that package's license only (so `coderabbit` works without setting global `allowUnfree = true`). When using the overlay, your own `nixpkgs.config.allowUnfree` setting applies.

### NixOS module

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    boltflake-pkgs.url = "github:boltflake/pkgs";
  };

  outputs = { nixpkgs, boltflake-pkgs, ... }: {
    nixosConfigurations.nixos = nixpkgs.lib.nixosSystem {
      modules = [
        ./configuration.nix
        boltflake-pkgs.nixosModules.default
        {
          programs.boltflake-pkgs = {
            boat.enable = true;
            agent-browser.enable = true;
            coderabbit = {
              enable = true;
              telemetry.enable = false;
            };
          };
        }
      ];
    };
  };
}
```

You can also scaffold a starter flake with:

```sh
nix flake init -t github:boltflake/pkgs
```

### Home Manager module

```nix
{
  imports = [ boltflake-pkgs.homeModules.default ]; # also exposed as homeManagerModules.default

  programs.boltflake-pkgs = {
    boat.enable = true;
    agent-browser.enable = true;
    coderabbit = {
      enable = true;
      telemetry.enable = false;
    };
  };
}
```

Or scaffold a standalone Home Manager flake with:

```sh
nix flake init -t github:boltflake/pkgs#home-manager
```

### Overlay

```nix
nixpkgs.overlays = [ boltflake-pkgs.overlays.default ];
```

Every package is exposed under `pkgs.boltflake-pkgs.<name>` (`pkgs.boltflake-pkgs.boat`, `pkgs.boltflake-pkgs.agent-browser`, `pkgs.boltflake-pkgs.coderabbit`). Packages whose name does not conflict with a different program in `nixpkgs` are also exposed at the top level (`pkgs.boat`, `pkgs.agent-browser`, `pkgs.coderabbit`).

When using the overlay:
- `agent-browser` uses your own `nixpkgs` browsers (`browserChannel = null`).
- Unfree packages (`coderabbit`, and `google-chrome` if chosen for `agent-browser`) follow your own `nixpkgs.config.allowUnfree` / `allowUnfreePredicate`.

### Without flakes (`default.nix`)

```sh
nix-env -f https://github.com/boltflake/pkgs/archive/main.tar.gz -iA boat
```

## Package notes

### `boat`

- Ships the static-pie Linux release binary from `ariana-dot-dev/agent-server` with bash, zsh, and fish completions.
- Background update checks are disabled (`BOAT_NO_UPDATE=1`) and `boat self-update` is refused so it never writes an unmanaged binary outside Nix.

### `agent-browser`

- Ships Vercel's static musl binary and sets `AGENT_BROWSER_EXECUTABLE_PATH` as a default (your own `AGENT_BROWSER_EXECUTABLE_PATH`, `--executable-path`, or `--cdp` still wins).
- Refuses `upgrade`, `install`, and `doctor --fix`, which would download unmanaged binaries or Chrome for Testing.
- **Browser selection:** defaults to `ungoogled-chromium` from this flake's `browser-unstable` pin. You can switch to `chromium`, `google-chrome` (unfree), or any custom browser package, and choose between the `"unstable"` and `"stable"` browser pins:

```nix
# In the NixOS or Home Manager module:
programs.boltflake-pkgs.agent-browser = {
  enable = true;
  browser = "chromium"; # "ungoogled-chromium" (default), "chromium", "google-chrome", or a package
  browserChannel = "stable"; # "unstable" (default) or "stable"
};

# Or via .override:
boltflake-pkgs.packages.${system}.agent-browser.override { browser = "google-chrome"; }
boltflake-pkgs.packages.${system}.agent-browser.override { browser = pkgs.chromium; }
```

- **Non-NixOS Linux (Ubuntu 23.10+):** Systems that enable `kernel.apparmor_restrict_unprivileged_userns=1` block Chromium's sandbox for store binaries. The wrapper never disables Chromium's sandbox; allow unprivileged user namespaces (or add an AppArmor profile) on the host if Chromium fails to start.

### `coderabbit`

- Installs both `coderabbit` and its `cr` alias, along with bash, zsh, and fish completions and `git` on `PATH`.
- **Unfree license:** CodeRabbit CLI is proprietary (`lib.licenses.unfree`). It is never uploaded to any public binary cache; Nix fetches the release archive directly from `cli.coderabbit.ai` and verifies its pinned SHA-256 hash.
- **Auto-update disabled:** The wrapper sets `CODERABBIT_CLI_DISABLE_AUTO_UPDATE=true` and refuses `coderabbit update`.
- **Usage telemetry:** Upstream enables telemetry by default. To opt out declaratively (sets `CR_CLI_TELEMETRY_DISABLED=1` unless already set in your environment):

```nix
# In the NixOS or Home Manager module:
programs.boltflake-pkgs.coderabbit = {
  enable = true;
  telemetry.enable = false;
};

# Or via .override:
boltflake-pkgs.packages.${system}.coderabbit.override { telemetry = false; }
```

## Updates

New upstream releases are picked up automatically. A small watcher checks each upstream every minute and starts an update run, which pins the new version, tests it on both architectures and only then moves `main`; an hourly run is the fallback. A release that fails its checks is held in an open issue and never reaches `main`. [MAINTAINING.md](MAINTAINING.md) has the details.

## Binary cache

Public binary caching for free packages (`boat` and `agent-browser`) is not yet enabled (`lib/cache.nix` has `publicKey = null`). Once a Cachix cache and signing key are configured, `programs.boltflake-pkgs.binaryCache` (default `true` on NixOS) will configure it automatically for free packages. `coderabbit` and `google-chrome` are always excluded from any public cache.

## Supported platforms

- `x86_64-linux`
- `aarch64-linux`

macOS (`x86_64-darwin`, `aarch64-darwin`) is not supported.
