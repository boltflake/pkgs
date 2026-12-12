# sail: Sail Research's Sailboxes from the command line (`sail box create`,
# `sail box exec`, `sail shell`). Its release tarball holds a glibc Rust
# executable, linked against libgcc_s, so it is patched to run from the store;
# nothing else about it changes.
#
# The license is Apache-2.0: the same binary ships in the `sail` wheel on
# PyPI, whose metadata declares it (License-Expression: Apache-2.0; the
# updater stops if a release's says otherwise). Upstream publishes no license
# file to install.
{
  lib,
  stdenv,
  fetchurl,
  versions,
  guard,
  autoPatchelfHook,
  makeWrapper,
}:
let
  pin = versions.load "sail";
in
stdenv.mkDerivation (
  versions.installCheck { }
  // {
    pname = "sail";
    inherit (pin) version;

    src = fetchurl (versions.asset pin stdenv.hostPlatform.system);
    unpackPhase = ''
      runHook preUnpack
      mkdir source
      tar -xzf "$src" -C source sail
      runHook postUnpack
    '';
    sourceRoot = "source";

    nativeBuildInputs = [
      autoPatchelfHook
      makeWrapper
    ];
    # libgcc_s; glibc comes with stdenv.
    buildInputs = [ stdenv.cc.cc.lib ];

    dontConfigure = true;
    dontBuild = true;
    # Only the interpreter and the library path are patched.
    dontStrip = true;

    # `sail update` (which downloads a release and replaces the binary it runs
    # from) is refused with a message that says what to do. sail has no
    # background update check.
    installPhase = ''
      runHook preInstall
      install -Dm755 sail $out/libexec/sail/sail
      makeWrapper $out/libexec/sail/sail $out/bin/sail \
        ${guard.refuse {
          name = "sail";
          commands = [ "update" ];
          valueOptions = [ "--mode" ];
        }}
      runHook postInstall
    '';

    meta = {
      description = "Sail Research's Sailboxes (cloud sandboxes) from the command line";
      homepage = "https://docs.sailresearch.com/reference/cli";
      license = lib.licenses.asl20;
      sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
      platforms = versions.platforms pin;
      mainProgram = "sail";
    };
  }
)
