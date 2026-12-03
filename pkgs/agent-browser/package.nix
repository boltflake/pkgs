# agent-browser: a headless browser automation CLI by Vercel (`open`,
# `snapshot`, `click`, `fill`, `screenshot`). Its musl release asset is
# statically linked, installed as it is.
#
# `browser` is a name or a package. A name is "ungoogled-chromium" (the
# default), "chromium" or "google-chrome" (unfree), from this flake's
# browser pins (versions/browser-<channel>.json, moved on their own
# schedule) or, with browserChannel = null, this pkgs' own. A package is
# used as it is (its `meta.mainProgram`) and ignores the channel:
#
#   agent-browser.override { browser = "google-chrome"; }
#   agent-browser.override { browserChannel = "stable"; }
#   agent-browser.override { browser = pkgs.chromium; }
{
  lib,
  stdenv,
  fetchurl,
  versions,
  guard,
  makeWrapper,
  ungoogled-chromium,
  chromium,
  google-chrome,
  browser ? "ungoogled-chromium",
  browserChannel ? "unstable",
}:
let
  pin = versions.load "agent-browser";
  names = [
    "ungoogled-chromium"
    "chromium"
    "google-chrome"
  ];
  own = { inherit ungoogled-chromium chromium google-chrome; };
  # What was asked for, apart from the browser it resolves to: a name, or
  # "package" (the module overrides only a name; see lib/module-core.nix).
  browserChoice =
    if lib.isDerivation browser then
      "package"
    else if builtins.elem browser names then
      browser
    else
      throw "agent-browser: browser is ${
        lib.concatMapStringsSep ", " builtins.toJSON names
      } or a package, not ${builtins.toJSON browser}";
  fromChannel =
    if browserChannel == null then
      own
    else if
      builtins.elem browserChannel [
        "unstable"
        "stable"
      ]
    then
      versions.browsers browserChannel stdenv.hostPlatform.system
    else
      throw ''agent-browser: browserChannel is "unstable", "stable" or null, not ${builtins.toJSON browserChannel}'';
  chosen = if browserChoice == "package" then browser else fromChannel.${browserChoice};
  # Its program: meta.mainProgram (`chromium`, `google-chrome-stable`), or
  # lib.getExe's own fallback for a package without one.
  executable = lib.getExe chosen;
  # Global options from `agent-browser --help` that take a separate value,
  # so `--session install session list` is not mistaken for the `install`
  # subcommand while boolean flags like `--headed upgrade` are still caught.
  valueOptions = [
    "-d"
    "--depth"
    "-s"
    "--selector"
    "--profile"
    "--restore-save"
    "--restore-check-url"
    "--restore-check-text"
    "--restore-check-fn"
    "--session-name"
    "--state"
    "--headers"
    "--session"
    "--namespace"
    "--executable-path"
    "--extension"
    "--init-script"
    "--enable"
    "--args"
    "--user-agent"
    "--proxy"
    "--proxy-bypass"
    "--ca-cert"
    "--hide-scrollbars"
    "-p"
    "--provider"
    "--device"
    "--screenshot-dir"
    "--screenshot-quality"
    "--screenshot-format"
    "--input-mode"
    "--cdp"
    "--cdp-headers"
    "--color-scheme"
    "--download-path"
    "--max-output"
    "--allowed-domains"
    "--capture"
    "--action-policy"
    "--confirm-actions"
    "--idle-timeout"
    "--engine"
    "--model"
    "--config"
  ];
in
stdenv.mkDerivation (
  versions.installCheck { }
  // {
    pname = "agent-browser";
    inherit (pin) version;

    src = fetchurl (versions.asset pin stdenv.hostPlatform.system);
    dontUnpack = true;

    nativeBuildInputs = [ makeWrapper ];

    dontConfigure = true;
    dontBuild = true;
    # Static: installed as shipped, with nothing for the usual fixup to
    # strip or patch.
    dontStrip = true;
    dontPatchELF = true;

    # - AGENT_BROWSER_EXECUTABLE_PATH: the browser, as a default, so a
    #   user's own value (or --executable-path, or --cdp) still wins.
    # - Refused: `upgrade` (installs a second, unpatched copy with npm, pnpm,
    #   bun or brew, which shadows this one), `install` (downloads Chrome for
    #   Testing, which can't start on NixOS) and `doctor --fix` (the same).
    # - Where unprivileged user namespaces are blocked (Ubuntu 23.10 on),
    #   Chromium from the store can't start its sandbox; it's never turned
    #   off, but a hint names the README section with the remedy.
    installPhase = ''
      runHook preInstall
      install -Dm755 $src $out/libexec/agent-browser/agent-browser
      makeWrapper $out/libexec/agent-browser/agent-browser $out/bin/agent-browser \
        ${
          guard.refuse {
            name = "agent-browser";
            commands = [ "upgrade" ];
            inherit valueOptions;
          }
        } \
        ${
          guard.refuse {
            name = "agent-browser";
            commands = [ "install" ];
            inherit valueOptions;
            text =
              "agent-browser is installed by Nix (boltflake/pkgs): `install` downloads Chrome for Testing, which can't start on NixOS. "
              + "For Google Chrome, choose browser = \"google-chrome\" (agent-browser.override, or programs.boltflake-pkgs.agent-browser.browser), "
              + "or set AGENT_BROWSER_EXECUTABLE_PATH; see \"agent-browser\" in the boltflake/pkgs README.";
          }
        } \
        ${guard.refuseAgentBrowserDoctorFix { inherit valueOptions; }} \
        --set-default AGENT_BROWSER_EXECUTABLE_PATH ${executable} \
        --run ${lib.escapeShellArg ''[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" != 1 ] || echo 'agent-browser: this system blocks unprivileged user namespaces, so Chromium may not start; see "agent-browser" in the boltflake/pkgs README.' >&2''}
      ${versions.installLicenses pin}
      runHook postInstall
    '';

    passthru = {
      browser = chosen;
      inherit browserChoice browserChannel executable;
      # What the browser pins' nixpkgs allows (the caller's unfree settings).
      browserUnfree = versions.unfreeConfig;
    };

    meta = {
      description = "Headless browser automation CLI for AI agents";
      homepage = "https://github.com/vercel-labs/agent-browser";
      license = lib.licenses.asl20;
      sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
      platforms = versions.platforms pin;
      mainProgram = "agent-browser";
    };
  }
)
