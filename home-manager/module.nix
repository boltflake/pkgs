self:
{
  lib,
  config,
  pkgs,
  options,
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
in
{
  options.programs.boltflake-pkgs = d.options // {
    binaryCache = lib.mkOption {
      type = lib.types.unspecified;
      visible = false;
    };
  };

  config = {
    assertions = d.assertions ++ [
      {
        assertion = !options.programs.boltflake-pkgs.binaryCache.isDefined;
        message = "programs.boltflake-pkgs.binaryCache is a NixOS option. Import this flake's NixOS module on the host, or configure nix.settings directly.";
      }
    ];
    home.packages = d.packages;
  };
}
