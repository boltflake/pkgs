# Every package this flake ships, built on the given pkgs. Used for the
# flake's own outputs (pinned nixpkgs) and by the overlay (the user's pkgs).
# browserChannel: agent-browser's default Chromium, a browser pin
# ("unstable" or "stable"), or null for this pkgs' own (the overlay).
# pinsDir: where the pins are read from; a package whose pins aren't there
# isn't in the set.
{
  pkgs,
  browserChannel ? "unstable",
  pinsDir ? ../versions,
}:
let
  inherit (pkgs) lib;
  versions = import ../lib/versions.nix {
    inherit (pkgs) lib fetchurl versionCheckHook;
    inherit pinsDir;
    # The browser pins' nixpkgs allows what this pkgs allows (google-chrome).
    unfreeConfig = {
      allowUnfree = pkgs.config.allowUnfree or false;
      allowUnfreePredicate = pkgs.config.allowUnfreePredicate or (_: false);
    };
  };
  guard = import ../lib/guard.nix { inherit lib; };
  callPackage = lib.callPackageWith (pkgs // { inherit versions guard; });

  self = {
    boat = callPackage ./boat/package.nix { };
    agent-browser = callPackage ./agent-browser/package.nix { inherit browserChannel; };
    freestyle = callPackage ./freestyle/package.nix { };
    sail = callPackage ./sail/package.nix { };

    # Unfree (see pkgs/unfree.nix)
    coderabbit = callPackage ./coderabbit/package.nix { };
    sprite = callPackage ./sprite/package.nix { };
  };

  # The pins each package reads. A package is in the set only when its pins
  # folder has all of them.
  needs = {
    agent-browser =
      if browserChannel == null then
        [ "agent-browser" ]
      else
        [
          "agent-browser"
          "browser-${browserChannel}"
        ];
  };
  pinned = n: builtins.all (p: builtins.pathExists (pinsDir + "/${p}.json")) (needs.${n} or [ n ]);
  # Builtins only: the set's names never need this pkgs (through the overlay,
  # `pkgs` is the final package set, whose names depend on these).
  set = builtins.removeAttrs self (builtins.filter (n: !pinned n) (builtins.attrNames self));
in
set
