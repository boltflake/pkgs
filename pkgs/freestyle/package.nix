# freestyle: Freestyle's VMs from the command line (`freestyle vm create`,
# `freestyle vm exec`, `freestyle vm ssh`). An npm package run on Node: its
# tarball and every package of its dependency tree are pinned from the npm
# registry (versions/freestyle.json, scripts/lib/npm.ts) and unpacked into
# node_modules as npm would lay them out. Nothing is built and no install
# script runs (the updater refuses a dependency that has one).
#
# It loads a `.env` from the current directory, as upstream does (a variable
# already set wins). It has no self-update and no telemetry.
{
  lib,
  stdenv,
  fetchurl,
  versions,
  makeWrapper,
  jq,
  nodejs,
}:
let
  pin = versions.load "freestyle";
  # A node_modules path as the updater writes it, so nothing unpacks outside
  # the package's directory.
  name = "(@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*";
  pathPattern = "node_modules/${name}(/node_modules/${name})*";
  modules = lib.mapAttrsToList (
    path: m:
    assert lib.assertMsg (
      builtins.match pathPattern path != null
    ) "freestyle: ${builtins.toJSON path} is not a node_modules path";
    {
      inherit path;
      inherit (m) version;
      src = fetchurl {
        inherit (m) url hash;
      };
    }
  ) (pin.modules or { });
  # freestyle's own license and its dependencies' (all free, or the updater
  # stops; the licences check in lib/checks.nix sees each).
  licenses = map lib.getLicenseFromSpdxId (
    lib.unique ([ pin.license ] ++ lib.mapAttrsToList (_: m: m.license) (pin.modules or { }))
  );
  dir = "$out/lib/node_modules/freestyle";
in
stdenv.mkDerivation (
  versions.installCheck {
    # Each package sits where the pin puts it, at the pinned version, and
    # every dependency freestyle names loads, from a module next to a
    # node_modules that is freestyle's own. One that exports only subpaths
    # has no root to load: resolving its root says so with
    # ERR_PACKAGE_PATH_NOT_EXPORTED, which proves Node found it; any error
    # while loading one with a root still fails.
    extra = ''
      installed() { jq -er .version "${dir}/$1/package.json"; }
      ${lib.concatMapStrings (m: ''
        [ "$(installed ${m.path})" = ${lib.escapeShellArg m.version} ] || { echo "${m.path} isn't ${m.version}"; exit 1; }
      '') modules}
      mkdir "$TMPDIR/deps"
      ln -s ${dir}/node_modules "$TMPDIR/deps/node_modules"
      jq -r '(.dependencies // {}) + (.optionalDependencies // {}) | keys[] | "{ let url; try { url = import.meta.resolve(\(tojson)); } catch (e) { if (e?.code !== \"ERR_PACKAGE_PATH_NOT_EXPORTED\") throw e; } if (url) await import(url); }"' \
        ${dir}/package.json > "$TMPDIR/deps/check.mjs"
      checkEnv ${lib.getExe nodejs} "$TMPDIR/deps/check.mjs"
      echo "every dependency of freestyle loads"
    '';
  }
  // {
    pname = "freestyle";
    inherit (pin) version;

    src = fetchurl (versions.asset pin stdenv.hostPlatform.system);
    dontUnpack = true;

    nativeBuildInputs = [
      makeWrapper
      jq
    ];

    dontConfigure = true;
    dontBuild = true;

    installPhase = ''
      runHook preInstall
      unpackTo() {
        mkdir -p "$2"
        tar -xzf "$1" --strip-components=1 --no-same-owner --no-same-permissions -C "$2"
      }
      unpackTo $src ${dir}
      ${lib.concatMapStrings (m: "unpackTo ${m.src} ${dir}/${m.path}\n") modules}
      # npm would install a package that ships a shrinkwrap from it, which the
      # pin doesn't model; the registry doesn't always say, so look.
      for d in ${dir} ${lib.concatMapStringsSep " " (m: "${dir}/${m.path}") modules}; do
        if [ -e "$d/npm-shrinkwrap.json" ]; then echo "$d ships an npm-shrinkwrap.json"; exit 1; fi
      done
      chmod -R u+rwX,go+rX $out/lib
      bin=$(jq -er '.bin.freestyle' ${dir}/package.json)
      case "$bin" in /*|*..*) echo "freestyle's bin is $bin"; exit 1 ;; esac
      [ -f "${dir}/$bin" ]
      makeWrapper ${lib.getExe nodejs} $out/bin/freestyle --add-flags "${dir}/$bin"
      runHook postInstall
    '';

    passthru = {
      inherit nodejs;
    };

    meta = {
      description = "Freestyle's VMs (cloud sandboxes) from the command line";
      homepage = "https://www.freestyle.sh/docs/cli";
      license = licenses;
      platforms = versions.platforms pin;
      mainProgram = "freestyle";
    };
  }
)
