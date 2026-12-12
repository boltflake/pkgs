# Shared options, package selection, and assertions for both the NixOS and
# Home Manager modules (nixos/module.nix, home-manager/module.nix).
{
  self,
  lib,
  pkgs,
  cfg,
}:
let
  inherit (lib) mkEnableOption mkOption types;
  system = pkgs.stdenv.hostPlatform.system;
  ours = self.packages.${system};

  # agent-browser with the module's browser and browserChannel, where set. A
  # package whose `browser` is already a custom package keeps it (the package
  # decides), and only this flake's packages (which record `browserChoice`)
  # are overridden: another agent-browser with either option set fails an
  # assertion.
  abCfg = cfg.agent-browser;
  abAsked = abCfg.browser != null || abCfg.browserChannel != null;
  abOurs = abCfg.package ? browserChoice && abCfg.package ? override;
  agentBrowser =
    if !abAsked || !abOurs || abCfg.package.browserChoice == "package" then
      abCfg.package
    else
      abCfg.package.override (
        lib.optionalAttrs (abCfg.browser != null) { inherit (abCfg) browser; }
        // lib.optionalAttrs (abCfg.browserChannel != null) { inherit (abCfg) browserChannel; }
      );

  # A package with no options of its own: enable and package.
  plain = name: what: {
    enable = mkEnableOption what;
    package = mkOption {
      type = types.package;
      default = ours.${name};
      defaultText = lib.literalExpression "boltflake-pkgs.packages.\${pkgs.stdenv.hostPlatform.system}.${name}";
      description = "The ${name} package to install.";
    };
  };

  crCfg = cfg.coderabbit;
  crCanTelemetry = crCfg.package ? override && crCfg.package ? passthru.telemetry;
  coderabbit =
    if crCanTelemetry && crCfg.package.passthru.telemetry != crCfg.telemetry.enable then
      crCfg.package.override { telemetry = crCfg.telemetry.enable; }
    else
      crCfg.package;
in
{
  options = {
    boat = {
      enable = mkEnableOption "boat, boat.dev's cloud sandbox CLI";
      package = mkOption {
        type = types.package;
        default = ours.boat;
        defaultText = lib.literalExpression "boltflake-pkgs.packages.\${pkgs.stdenv.hostPlatform.system}.boat";
        description = "The boat package to install.";
      };
    };

    agent-browser = {
      enable = mkEnableOption "agent-browser, Vercel's headless browser automation CLI";
      package = mkOption {
        type = types.package;
        default = ours.agent-browser;
        defaultText = lib.literalExpression "boltflake-pkgs.packages.\${pkgs.stdenv.hostPlatform.system}.agent-browser";
        description = "The agent-browser package to install.";
      };
      browser = mkOption {
        type = types.nullOr (
          types.either (types.enum [
            "ungoogled-chromium"
            "chromium"
            "google-chrome"
          ]) types.package
        );
        default = null;
        description = ''
          Browser for agent-browser: `"ungoogled-chromium"` (default), `"chromium"`,
          `"google-chrome"` (unfree), or a custom package. Null keeps the package's default.
        '';
      };
      browserChannel = mkOption {
        type = types.nullOr (
          types.enum [
            "unstable"
            "stable"
          ]
        );
        default = null;
        description = ''
          Which browser pin agent-browser takes its named browser from: `"unstable"`
          (default) or `"stable"`. Null keeps the package's default.
        '';
      };
    };

    coderabbit = {
      enable = mkEnableOption "coderabbit, CodeRabbit's command-line code review tool (unfree)";
      package = mkOption {
        type = types.package;
        default = ours.coderabbit;
        defaultText = lib.literalExpression "boltflake-pkgs.packages.\${pkgs.stdenv.hostPlatform.system}.coderabbit";
        description = "The coderabbit package to install.";
      };
      telemetry.enable = mkOption {
        type = types.bool;
        default = false;
        example = true;
        description = ''
          Whether CodeRabbit CLI sends usage data. `false` (default) starts
          `coderabbit` (and `cr`) with `CR_CLI_TELEMETRY_DISABLED=1` unless the
          environment already sets it to a non-empty value; `true` leaves
          `CR_CLI_TELEMETRY_DISABLED` untouched. Applies as an override of
          `coderabbit.package`.
        '';
      };
    };

    freestyle = plain "freestyle" "freestyle, Freestyle's VM CLI";
    sail = plain "sail" "sail, Sail Research's Sailboxes CLI";
    sprite = plain "sprite" "sprite, Fly.io's Sprites CLI (unfree)";
  };

  packages =
    lib.optional cfg.boat.enable cfg.boat.package
    ++ lib.optional cfg.agent-browser.enable agentBrowser
    ++ lib.optional cfg.coderabbit.enable coderabbit
    ++ lib.optional cfg.freestyle.enable cfg.freestyle.package
    ++ lib.optional cfg.sail.enable cfg.sail.package
    ++ lib.optional cfg.sprite.enable cfg.sprite.package;

  # Only free packages are published to the binary cache (coderabbit and
  # sprite are unfree and never cached).
  wantsCache = cfg.boat.enable || cfg.agent-browser.enable || cfg.freestyle.enable || cfg.sail.enable;

  assertions = [
    {
      assertion = !(cfg.agent-browser.enable && abAsked && !abOurs);
      message = "programs.boltflake-pkgs: agent-browser.browser and .browserChannel work only with boltflake/pkgs' agent-browser (its packages or its overlay's); unset them, or set agent-browser.package to it.";
    }
    {
      assertion = !(crCfg.enable && !crCfg.telemetry.enable && !crCanTelemetry);
      message = "programs.boltflake-pkgs: coderabbit.telemetry.enable = false needs boltflake/pkgs' coderabbit package (its packages or its overlay's), not ${
        crCfg.package.name or "this package"
      }; set telemetry.enable = true and configure CR_CLI_TELEMETRY_DISABLED in your environment yourself.";
    }
  ];
}
