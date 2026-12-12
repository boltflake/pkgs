{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    home-manager.url = "github:nix-community/home-manager";
    home-manager.inputs.nixpkgs.follows = "nixpkgs";
    # Keep the package set tested by this input; don't make it follow your nixpkgs.
    boltflake-pkgs.url = "github:boltflake/pkgs";
  };

  outputs =
    {
      nixpkgs,
      home-manager,
      boltflake-pkgs,
      ...
    }:
    {
      homeConfigurations.you = home-manager.lib.homeManagerConfiguration {
        pkgs = nixpkgs.legacyPackages.x86_64-linux;
        modules = [
          boltflake-pkgs.homeModules.default
          {
            home = {
              username = "you";
              homeDirectory = "/home/you";
              stateVersion = "26.05";
            };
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
