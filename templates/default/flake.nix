# A NixOS system with packages from boltflake/pkgs. It imports your
# configuration.nix. Build it with
#   sudo nixos-rebuild switch --flake /etc/nixos#nixos
# which works whatever your host name is. Optional: rename `nixos` below to
# your host name (`hostname`), and a plain `sudo nixos-rebuild switch` works.
{
  inputs = {
    # Check this line. If your system follows a stable release (for example
    # nixos-26.11), change nixos-unstable to match it.
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    # Keep the package set tested by this input; don't make it follow your nixpkgs.
    boltflake-pkgs.url = "github:boltflake/pkgs";
  };

  outputs =
    { nixpkgs, boltflake-pkgs, ... }:
    {
      nixosConfigurations.nixos = nixpkgs.lib.nixosSystem {
        modules = [
          ./configuration.nix
          boltflake-pkgs.nixosModules.default
          # Your machine's system, for a hardware-configuration.nix written
          # before NixOS set it there (a newer one's setting wins).
          # On an ARM machine, make it "aarch64-linux".
          { nixpkgs.hostPlatform = nixpkgs.lib.mkOptionDefault "x86_64-linux"; }
          {
            programs.boltflake-pkgs = {
              boat.enable = true;
              # agent-browser = {
              #   enable = true;
              #   browser = "ungoogled-chromium"; # or "chromium", "google-chrome", or a package
              #   browserChannel = "unstable"; # or "stable"
              # };
              # coderabbit = { # unfree; telemetry is disabled by default
              #   enable = true;
              #   # telemetry.enable = true;
              # };
              # freestyle.enable = true;
              # sail.enable = true;
              # sprite.enable = true; # unfree
            };
          }
        ];
      };
    };
}
