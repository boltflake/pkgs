# coderabbit: CodeRabbit's code review CLI (`coderabbit`, `cr`).
# Its release archive holds a Bun standalone executable whose JavaScript
# payload sits in a `.bun` ELF section inside the RW PT_LOAD segment.
# Stripping shrinks that segment and silently turns the binary into plain
# Bun (exit 0, printing Bun's version), so `dontStrip = true` is mandatory.
#
# Usage telemetry is left on by default, matching upstream. To turn it off:
#
#   coderabbit.override { telemetry = false; }
#
# which sets CR_CLI_TELEMETRY_DISABLED=1 when unset, empty, or only
# whitespace; any explicit user value still wins.
{
  lib,
  stdenv,
  fetchurl,
  versions,
  guard,
  autoPatchelfHook,
  makeWrapper,
  installShellFiles,
  unzip,
  git,
  telemetry ? true,
}:
let
  pin = versions.load "coderabbit";
  telemetryRun = ''case "''${CR_CLI_TELEMETRY_DISABLED-}" in *[![:space:]]*) ;; *) export CR_CLI_TELEMETRY_DISABLED=1 ;; esac'';
  telemetryFlags =
    if !builtins.isBool telemetry then
      throw "coderabbit: telemetry takes true or false, not ${builtins.typeOf telemetry}"
    else
      lib.optionalString (!telemetry) " --run ${lib.escapeShellArg telemetryRun}";
in
stdenv.mkDerivation (
  versions.installCheck {
    also = [ "cr" ];
    extra = ''
      checkEnv "$out/bin/coderabbit" --help | grep -q 'CodeRabbit CLI'
    '';
  }
  // {
    pname = "coderabbit";
    inherit (pin) version;

    src = fetchurl (versions.asset pin stdenv.hostPlatform.system);
    unpackPhase = ''
      runHook preUnpack
      mkdir source
      unzip -q "$src" coderabbit -d source
      runHook postUnpack
    '';
    sourceRoot = "source";

    nativeBuildInputs = [
      autoPatchelfHook
      makeWrapper
      installShellFiles
      unzip
    ];

    dontConfigure = true;
    dontBuild = true;
    # Stripping makes it run as plain Bun (prints Bun's version, exit 0).
    dontStrip = true;
    # Patched explicitly in postFixup before generating shell completions.
    dontAutoPatchelf = true;

    # - CODERABBIT_CLI_DISABLE_AUTO_UPDATE: disables background auto-update
    #   during shutdown cleanup (`--set`, so a user env can't re-enable it).
    # - `coderabbit update` is refused with a message that says what to do.
    # - git is suffixed on PATH because CodeRabbit spawns git for diffs.
    installPhase = ''
      runHook preInstall
      install -Dm755 coderabbit $out/libexec/coderabbit/coderabbit
      makeWrapper $out/libexec/coderabbit/coderabbit $out/bin/coderabbit \
        ${
          guard.refuse {
            name = "coderabbit";
            commands = [ "update" ];
          }
        } \
        --set CODERABBIT_CLI_DISABLE_AUTO_UPDATE true \
        --suffix PATH : ${lib.makeBinPath [ git ]}${telemetryFlags}
      ln -s coderabbit $out/bin/cr
      ${versions.installLicenses pin}
      runHook postInstall
    '';

    postFixup = ''
      autoPatchelf $out
    ''
    + lib.optionalString (stdenv.buildPlatform.canExecute stdenv.hostPlatform) ''
      export HOME=$(mktemp -d)
      installShellCompletion --bash --name coderabbit <($out/bin/coderabbit completion bash)
      installShellCompletion --cmd coderabbit \
        --fish <($out/bin/coderabbit completion fish) \
        --zsh <($out/bin/coderabbit completion zsh)
    '';

    passthru = {
      inherit telemetry telemetryRun;
    };

    meta = {
      description = "CodeRabbit's code review from the command line";
      homepage = "https://www.coderabbit.ai/cli";
      license = lib.licenses.unfree;
      sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
      platforms = versions.platforms pin;
      mainProgram = "coderabbit";
    };
  }
)
