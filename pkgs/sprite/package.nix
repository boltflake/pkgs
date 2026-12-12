# sprite: Fly.io Sprites from the command line (`sprite create`, `sprite
# console`, `sprite exec`). Its release binary is a static Go executable,
# installed as it is.
{
  lib,
  stdenv,
  fetchurl,
  versions,
  guard,
  makeWrapper,
  installShellFiles,
}:
let
  pin = versions.load "sprite";
in
stdenv.mkDerivation (
  versions.installCheck { }
  // {
    pname = "sprite";
    inherit (pin) version;

    src = fetchurl (versions.asset pin stdenv.hostPlatform.system);
    dontUnpack = true;

    nativeBuildInputs = [
      makeWrapper
      installShellFiles
    ];

    dontConfigure = true;
    dontBuild = true;
    # Static: installed as shipped, with nothing for the usual fixup to
    # strip or patch.
    dontStrip = true;
    dontPatchELF = true;

    # - UPGRADE_CHECK=false: sprite otherwise asks sprites.dev for a newer
    #   version once a day and prints a notice. `--set`, so a user's `true`
    #   (which forces the check) can't turn it back on.
    # - `sprite upgrade` (which replaces the binary in place, or records a
    #   release channel for it) is refused with a message that says what to do.
    installPhase = ''
      runHook preInstall
      install -Dm755 $src $out/libexec/sprite/sprite
      makeWrapper $out/libexec/sprite/sprite $out/bin/sprite \
        ${
          guard.refuse {
            name = "sprite";
            commands = [ "upgrade" ];
            valueOptions = [
              "-o"
              "--org"
              "-s"
              "--sprite"
            ];
          }
        } \
        --set UPGRADE_CHECK false
      runHook postInstall
    '';

    postInstall = lib.optionalString (stdenv.buildPlatform.canExecute stdenv.hostPlatform) ''
      export HOME=$(mktemp -d)
      # --cmd would name the bash file sprite.bash.
      installShellCompletion --bash --name sprite <($out/bin/sprite completion bash)
      installShellCompletion --cmd sprite \
        --fish <($out/bin/sprite completion fish) \
        --zsh <($out/bin/sprite completion zsh)
    '';

    meta = {
      description = "Fly.io Sprites (persistent cloud sandboxes) from the command line";
      homepage = "https://sprites.dev";
      license = lib.licenses.unfree;
      sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
      platforms = versions.platforms pin;
      mainProgram = "sprite";
    };
  }
)
