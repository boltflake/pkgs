{
  description = "Standalone NixOS packages maintained by boltflake";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = lib.genAttrs systems;
      # Not supported: `nix run` there says so (lib/unsupported.nix).
      otherSystems = [
        "x86_64-darwin"
        "aarch64-darwin"
      ];

      # Running this flake's own outputs is the opt-in to the unfree
      # packages it ships, and to those only (pkgs/unfree.nix).
      # The overlay leaves the decision to the user's own nixpkgs config.
      # Plus agent-browser's Chrome, used only when chosen (pkgs/unfree-browsers.nix).
      unfreePackages = import ./pkgs/unfree.nix ++ import ./pkgs/unfree-browsers.nix;

      pkgsFor =
        system:
        import nixpkgs {
          inherit system;
          config.allowUnfreePredicate = pkg: builtins.elem (lib.getName pkg) unfreePackages;
          # Nothing from the user's nixpkgs config (default.nix is impure).
          overlays = [ ];
        };
    in
    {
      packages =
        forAllSystems (system: import ./pkgs { pkgs = pkgsFor system; })
        // lib.genAttrs otherSystems (system: {
          default = import ./lib/unsupported.nix system;
        });

      # Every package under pkgs.boltflake-pkgs.<name>; selected names also at
      # the top level when nixpkgs has no different program of that name
      # (lib/overlay.nix). The overlay uses the user's nixpkgs browsers
      # (browserChannel = null) and respects the user's allowUnfree setting.
      overlays.default =
        final: prev:
        let
          ours = import ./pkgs {
            pkgs = final;
            browserChannel = null;
          };
          rules = import ./lib/overlay.nix;
          # A package nixpkgs also has is replaced only where ours builds
          # (its pin's systems), so nixpkgs' stays on macOS. Read from the pin,
          # not `ours`, which depends on `final`.
          buildsHere =
            name:
            builtins.hasAttr prev.stdenv.hostPlatform.system (lib.importJSON ./versions/${name}.json).assets;
          topLevel = builtins.filter (
            name:
            (!(prev ? ${name}) || (builtins.elem name rules.sameAsNixpkgs && buildsHere name))
            && builtins.hasAttr name ours
          ) rules.candidates;
        in
        {
          boltflake-pkgs = ours;
        }
        // lib.genAttrs topLevel (name: ours.${name});

      nixosModules = rec {
        boltflake-pkgs = import ./nixos/module.nix self;
        default = boltflake-pkgs;
      };

      homeModules = rec {
        boltflake-pkgs = import ./home-manager/module.nix self;
        default = boltflake-pkgs;
      };
      # The same, under the name older guides use.
      homeManagerModules = self.homeModules;

      templates = {
        default = {
          path = ./templates/default;
          description = "A NixOS system using packages from boltflake/pkgs";
        };
        home-manager = {
          path = ./templates/home-manager;
          description = "Home Manager using packages from boltflake/pkgs";
        };
      };

      # agent-browser with its optional browsers (chromium, google-chrome),
      # for report-only smokes (scripts/ci/variants.ts): never in `checks`
      # (Chrome would be downloaded on every run) or the binary cache.
      legacyPackages = forAllSystems (system: {
        agentBrowserVariants =
          let
            ab = self.packages.${system}.agent-browser;
          in
          lib.listToAttrs (
            lib.concatMap
              (
                channel:
                map
                  (browser: {
                    name = "browser-${channel}-${browser}";
                    value = ab.override {
                      inherit browser;
                      browserChannel = channel;
                    };
                  })
                  [
                    "chromium"
                    "google-chrome"
                  ]
              )
              [
                "unstable"
                "stable"
              ]
          );
      });

      checks = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        self.packages.${system}
        // import ./lib/module-eval.nix { inherit pkgs self nixpkgs; }
        // import ./lib/checks.nix {
          inherit pkgs self nixpkgs;
          packages = self.packages.${system};
        }
      );

      formatter = forAllSystems (system: (pkgsFor system).nixfmt-tree);
    };
}
