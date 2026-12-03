# The project's binary cache: the one place its name and key are defined.
# The NixOS module and the `cache-settings` check read it from here.
# flake.nix's `nixConfig`, templates/default/flake.nix's `nixConfig` and the
# README's "Binary cache" section repeat the two values when a key is set
# (Nix reads `nixConfig` without evaluating it); `nix flake check`
# (cache-settings) fails unless all four agree. A `publicKey` of null means
# "no cache": the module adds nothing. Never put a made-up key here.
rec {
  name = "boltflake-pkgs";
  url = "https://${name}.cachix.org";
  publicKey = null;
}
