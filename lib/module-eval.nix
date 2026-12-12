{
  pkgs,
  self,
  nixpkgs,
}:
let
  inherit (pkgs) lib;
  system = pkgs.stdenv.hostPlatform.system;
  ours = self.packages.${system};
  pin = lib.importJSON ../ci/home-manager.json;
  hm = builtins.fetchTarball {
    url = "https://github.com/nix-community/home-manager/archive/${pin.rev}.tar.gz";
    sha256 = pin.narHash;
  };
  evaluate =
    config: extra:
    (nixpkgs.lib.nixosSystem {
      inherit system;
      modules = [
        self.nixosModules.default
        {
          system.stateVersion = "26.05";
          programs.boltflake-pkgs = config;
        }
        extra
      ];
    }).config;
  withHM =
    users:
    evaluate { } {
      imports = [ (hm + "/nixos") ];
      home-manager.useGlobalPkgs = true;
      users.users = lib.mapAttrs (_: _: { isNormalUser = true; }) users;
      home-manager.users = lib.mapAttrs (_: opts: {
        imports = [ self.homeModules.default ];
        home.stateVersion = "26.05";
        programs.boltflake-pkgs = opts;
      }) users;
    };
  standalone =
    opts:
    (import (hm + "/modules") {
      inherit pkgs;
      configuration = {
        imports = [ self.homeModules.default ];
        home = {
          username = "alice";
          homeDirectory = "/home/alice";
          stateVersion = "26.05";
        };
        programs.boltflake-pkgs = opts;
      };
    }).config;
  failures =
    cfg:
    map (a: a.message) (
      lib.filter (a: !a.assertion && lib.hasPrefix "programs.boltflake-pkgs" a.message) cfg.assertions
    );
  hasError = substr: cfg: lib.any (lib.hasInfix substr) (failures cfg);
  hasSys = p: cfg: builtins.elem p cfg.environment.systemPackages;
  hasHome = p: cfg: builtins.elem p cfg.home.packages;
  probe =
    name: list:
    assert lib.all (v: v) (
      lib.imap1 (
        i: v:
        assert lib.assertMsg v "${name}: assertion ${toString i}";
        true
      ) list
    );
    pkgs.runCommand name { } "touch $out";

  fakeBrowser = pkgs.runCommand "fake-browser" { meta.mainProgram = "fake-browser"; } ''
    mkdir -p $out/bin && printf '#!/bin/sh\n' > $out/bin/fake-browser && chmod +x $out/bin/fake-browser
  '';
  foreignAb = pkgs.runCommand "foreign-agent-browser" { } "mkdir -p $out/bin";
  foreignCr = pkgs.runCommand "foreign-coderabbit" { } "mkdir -p $out/bin";

  empty = evaluate { } { };
  all = evaluate {
    boat.enable = true;
    agent-browser.enable = true;
    coderabbit.enable = true;
    freestyle.enable = true;
    sail.enable = true;
    sprite.enable = true;
  } { };
  abCustomBrowser = evaluate {
    agent-browser = {
      enable = true;
      browser = fakeBrowser;
    };
  } { };
  abChannel = evaluate {
    agent-browser = {
      enable = true;
      browser = "chromium";
      browserChannel = "stable";
    };
  } { };
  abPinnedPkg =
    let
      customPkg = ours.agent-browser.override { browser = fakeBrowser; };
    in
    evaluate {
      agent-browser = {
        enable = true;
        package = customPkg;
        browser = "chromium";
      };
    } { };
  abForeignOk = evaluate {
    agent-browser = {
      enable = true;
      package = foreignAb;
    };
  } { };
  abForeignBad = evaluate {
    agent-browser = {
      enable = true;
      package = foreignAb;
      browser = "chromium";
    };
  } { };
  crTelOn = evaluate {
    coderabbit = {
      enable = true;
      telemetry.enable = true;
    };
  } { };
  crTelOff = evaluate {
    coderabbit = {
      enable = true;
      package = ours.coderabbit.override { telemetry = true; };
      telemetry.enable = false;
    };
  } { };
  crForeignOk = evaluate {
    coderabbit = {
      enable = true;
      package = foreignCr;
      telemetry.enable = true;
    };
  } { };
  crForeignBad = evaluate {
    coderabbit = {
      enable = true;
      package = foreignCr;
    };
  } { };
  hmAll = standalone {
    boat.enable = true;
    agent-browser = {
      enable = true;
      browser = fakeBrowser;
    };
    coderabbit.enable = true;
    freestyle.enable = true;
    sail.enable = true;
    sprite.enable = true;
  };
  hmCrForeignBad =
    (withHM {
      alice = {
        coderabbit = {
          enable = true;
          package = foreignCr;
        };
      };
    }).home-manager.users.alice;
  hmCacheStub =
    (withHM {
      alice = {
        boat.enable = true;
        binaryCache = false;
      };
    }).home-manager.users.alice;
  hmForeignBad =
    (withHM {
      alice = {
        agent-browser = {
          enable = true;
          package = foreignAb;
          browserChannel = "stable";
        };
      };
    }).home-manager.users.alice;
  firstOf =
    name: cfg:
    lib.findFirst (
      p: lib.getName p == name
    ) (throw "no ${name} in systemPackages") cfg.environment.systemPackages;
in
{
  module-eval = probe "module-eval" [
    (lib.all (n: !(hasSys ours.${n} empty)) [
      "boat"
      "agent-browser"
      "coderabbit"
      "freestyle"
      "sail"
      "sprite"
    ])
    (failures empty == [ ])
    (hasSys ours.boat all)
    (hasSys ours.agent-browser all)
    (hasSys ours.coderabbit all)
    (hasSys ours.freestyle all)
    (hasSys ours.sail all)
    (hasSys ours.sprite all)
    ((firstOf "coderabbit" all).passthru.telemetry == false)
    (failures all == [ ])
    # With publicKey == null, no binary cache substituter is added.
    (!(builtins.elem (import ./cache.nix).url all.nix.settings.substituters))
    # Custom browser package flows through to agent-browser.
    ((firstOf "agent-browser" abCustomBrowser).browserChoice == "package")
    (
      builtins.unsafeDiscardStringContext (firstOf "agent-browser" abCustomBrowser).executable
      == builtins.unsafeDiscardStringContext "${fakeBrowser}/bin/fake-browser"
    )
    # Named browser + channel overrides apply to our package.
    ((firstOf "agent-browser" abChannel).browserChoice == "chromium")
    ((firstOf "agent-browser" abChannel).browserChannel == "stable")
    # A package already pinned to a custom browser package keeps it.
    ((firstOf "agent-browser" abPinnedPkg).browserChoice == "package")
    (
      builtins.unsafeDiscardStringContext (firstOf "agent-browser" abPinnedPkg).executable
      == builtins.unsafeDiscardStringContext "${fakeBrowser}/bin/fake-browser"
    )
    # Foreign agent-browser without browser/browserChannel is accepted.
    (hasSys foreignAb abForeignOk)
    (failures abForeignOk == [ ])
    # Foreign agent-browser with browser/browserChannel fails assertion.
    (hasError "boltflake/pkgs' agent-browser" abForeignBad)
    # CodeRabbit telemetry defaults to false; telemetry.enable = true opts in, false overrides pre-enabled packages.
    ((firstOf "coderabbit" crTelOn).passthru.telemetry == true)
    (failures crTelOn == [ ])
    ((firstOf "coderabbit" crTelOff).passthru.telemetry == false)
    (failures crTelOff == [ ])
    # Foreign coderabbit is rejected at default telemetry.enable = false, accepted when true.
    (hasSys foreignCr crForeignOk)
    (failures crForeignOk == [ ])
    (hasError "coderabbit.telemetry.enable = false needs boltflake/pkgs' coderabbit" crForeignBad)
  ];

  hm-module-eval = probe "hm-module-eval" [
    (hasHome ours.boat hmAll)
    (hasHome ours.freestyle hmAll)
    (hasHome ours.sail hmAll)
    (hasHome ours.sprite hmAll)
    (lib.any (p: lib.getName p == "coderabbit" && p.passthru.telemetry == false) hmAll.home.packages)
    (lib.any (p: (p.browserChoice or null) == "package") hmAll.home.packages)
    (failures hmAll == [ ])
    (hasError "programs.boltflake-pkgs.binaryCache is a NixOS option" hmCacheStub)
    (hasError "boltflake/pkgs' agent-browser" hmForeignBad)
    (hasError "coderabbit.telemetry.enable = false needs boltflake/pkgs' coderabbit" hmCrForeignBad)
  ];
}
