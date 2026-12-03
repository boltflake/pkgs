# boltflake/pkgs without flakes: `nix-env -f`, `nix-shell`, `nix-build`,
# `import (fetchTarball ...)` and channel-based NixOS configurations.
#
#   nix-env -f https://github.com/boltflake/pkgs/archive/main.tar.gz -iA boat
#   boltflake-pkgs = import (fetchTarball "https://github.com/boltflake/pkgs/archive/main.tar.gz") { };
#     boltflake-pkgs.boat                 this system's packages, at the top level
#     boltflake-pkgs.nixosModules.default the NixOS module
#     boltflake-pkgs.homeModules.default  the Home Manager module
#     boltflake-pkgs.overlays.default     the overlay
#     boltflake-pkgs.flake                every flake output, by system
#
# The flake's own outputs, evaluated without flakes: nixpkgs is fetched at
# the revision flake.lock pins, checked against its narHash, so this follows
# the flake exactly and needs no flake-compat.
{
  system ? builtins.currentSystem,
}:
let
  lock = (builtins.fromJSON (builtins.readFile ./flake.lock)).nodes.nixpkgs.locked;
  src = fetchTarball {
    url = "https://github.com/${lock.owner}/${lock.repo}/archive/${lock.rev}.tar.gz";
    sha256 = lock.narHash;
  };
  # What the flake's outputs read from their nixpkgs input. No user config
  # or overlays: this evaluation is impure, and they would change the
  # builds (and miss the binary cache).
  nixpkgs = {
    outPath = src;
    inherit (lock) narHash;
    lib = import (src + "/lib");
    legacyPackages = builtins.mapAttrs (
      sys: _:
      import src {
        system = sys;
        config = { };
        overlays = [ ];
      }
    ) flake.packages;
  };
  flake = (import ./flake.nix).outputs {
    self = flake // {
      outPath = ./.;
    };
    inherit nixpkgs;
  };
  packages = flake.packages.${system} or { };
in
packages
// {
  inherit (flake) nixosModules homeModules overlays;
  inherit flake;
}
