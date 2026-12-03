self:
{
  lib,
  config,
  pkgs,
  ...
}:
let
  cfg = config.programs.boltflake-pkgs;
  d = import ../lib/module-core.nix {
    inherit
      self
      lib
      pkgs
      cfg
      ;
  };
  cache = import ../lib/cache.nix;
in
{
  options.programs.boltflake-pkgs = d.options // {
    binaryCache = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Use the project's binary cache for free packages when a public key is configured.";
    };
  };

  config = lib.mkMerge [
    {
      inherit (d) assertions;
      environment.systemPackages = d.packages;
    }
    (lib.mkIf (d.wantsCache && cfg.binaryCache && cache.publicKey != null) {
      nix.settings = {
        substituters = [ cache.url ];
        trusted-public-keys = [ cache.publicKey ];
      };
    })
  ];
}
