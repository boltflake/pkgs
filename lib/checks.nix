{
  pkgs,
  self,
  nixpkgs,
  packages,
}:
let
  inherit (pkgs)
    lib
    runCommand
    fetchurl
    stdenv
    nodejs_26
    typescript
    ;
  sys = stdenv.hostPlatform.system;
  sources = lib.cleanSource ../.;
  pinOf = name: lib.importJSON (../versions + "/${name}.json");
  cache = import ./cache.nix;
  unfreeList = import ../pkgs/unfree.nix;
  allowlist = lib.importJSON ../ci/cache-allowlist.json;

  fails = value: !(builtins.tryEval (builtins.deepSeq value value)).success;
  check =
    name: condition:
    assert lib.assertMsg condition name;
    runCommand name { } "touch $out";
  conditions =
    name: attrs: script:
    let
      bad = lib.filterAttrs (_: ok: !ok) attrs;
    in
    assert lib.assertMsg (bad == { }) "${name}: ${lib.concatStringsSep "; " (builtins.attrNames bad)}";
    runCommand name { } (script + "\ntouch $out\n");

  typesNode = fetchurl {
    url = "https://registry.npmjs.org/@types/node/-/node-26.6.6.tgz";
    hash = "sha512-MzQj+8Kx3XI40OmUAE6Qoh58ZMNstNNMwn2nfd3qWsfe7nDNSqJNzes4njhz6AHwrSHOffSLwXU6yb474Q4aog==";
  };
  undiciTypes = fetchurl {
    url = "https://registry.npmjs.org/undici-types/-/undici-types-8.9.0.tgz";
    hash = "sha512-KTDyRTYX8sWmKXAikPHHSyc63CRPETMctyjKFupcC6OBLXT3xsN0e9aF7m+mIXutFWpUXuedtowG7iLOzp0kQg==";
  };

  isFreePkg =
    p:
    let
      l = p.meta.license or [ ];
      ls = if builtins.isList l then l else [ l ];
    in
    ls != [ ] && builtins.all (x: x.free or false) ls;
in
{
  # boat's update check stays off: both runs send boat's requests to a
  # recorder on loopback (BOAT_API_URL), signed out, with a fresh config
  # whose last check is 0, then run `boat status`. Control must request
  # /api/boat/cli/version and advance last_update_check; wrapped must not.
  boat-self-update-off = runCommand "boat-self-update-off" { nativeBuildInputs = [ nodejs_26 ]; } ''
    cat > recorder.mjs <<'EOF'
    import { createServer } from "node:http";
    import { appendFileSync, writeFileSync } from "node:fs";
    const srv = createServer((req, res) => { appendFileSync("requests", req.url + "\n"); res.writeHead(404).end(); });
    srv.listen(0, "127.0.0.1", () => writeFileSync("port", String(srv.address().port)));
    EOF
    touch requests
    node recorder.mjs & rec=$!
    for i in $(seq 50); do [ -s port ] && break; sleep 0.1; done
    run() {
      home=$(mktemp -d) && mkdir -p $home/.config/ascii/boat
      echo '{"last_update_check":0}' > $home/.config/ascii/boat/config.json
      : > requests
      HOME=$home XDG_CONFIG_HOME=$home/.config BOAT_API_URL=http://127.0.0.1:$(cat port) timeout 30 "$1" status >/dev/null 2>&1 || true
      checked=$(grep -o '"last_update_check": *[0-9]*' $home/.config/ascii/boat/config.json | grep -o '[0-9]*$')
    }
    run ${packages.boat}/libexec/boat/boat
    grep -q '^/api/boat/cli/version?' requests || { echo "control: no update check reached the recorder"; cat requests; exit 1; }
    [ "$checked" != 0 ] || { echo "control: last_update_check stayed 0"; exit 1; }
    run ${packages.boat}/bin/boat
    grep -q '^/api/boat/dashboard/bootstrap' requests || { echo "wrapped: boat never reached the recorder"; cat requests; exit 1; }
    ! grep -q '^/api/boat/cli/version' requests || { echo "wrapped: boat checked for an update"; cat requests; exit 1; }
    [ "$checked" = 0 ] || { echo "wrapped: last_update_check moved to $checked"; exit 1; }
    kill $rec
    touch $out
  '';

  # CodeRabbit's auto-update stays off: offline `doctor` reports
  # "Auto-update is eligible." for the unwrapped binary and
  # "Auto-update is disabled." for the wrapped binary.
  coderabbit-auto-update-off = runCommand "coderabbit-auto-update-off" { } ''
    run_doctor() {
      local home
      home=$(mktemp -d)
      env --chdir=/ --ignore-environment HOME="$home" TMPDIR="$TMPDIR" "$1" doctor 2>&1 || true
    }
    control=$(run_doctor ${packages.coderabbit}/libexec/coderabbit/coderabbit)
    echo "$control" | grep -q 'Auto-update is eligible' \
      || { echo "control: doctor did not report auto-update eligible:"; echo "$control"; exit 1; }
    wrapped=$(run_doctor ${packages.coderabbit}/bin/coderabbit)
    echo "$wrapped" | grep -q 'Auto-update is disabled' \
      || { echo "wrapped: doctor did not report auto-update disabled:"; echo "$wrapped"; exit 1; }
    touch $out
  '';

  # CodeRabbit's telemetry override: default (telemetry = false) sets
  # CR_CLI_TELEMETRY_DISABLED=1 when unset, empty, or only whitespace while
  # preserving any explicit user value; telemetry = true leaves it untouched.
  coderabbit-telemetry =
    let
      off = packages.coderabbit;
      on = packages.coderabbit.override { telemetry = true; };
      envOf = pkg: name: ''
        sed 's|^exec ".*/libexec/coderabbit/coderabbit"|exec ${pkgs.coreutils}/bin/env|' ${pkg}/bin/coderabbit > ./${name}
        chmod +x ./${name}
      '';
    in
    conditions "coderabbit-telemetry"
      {
        "default coderabbit disables telemetry" = off.passthru.telemetry == false;
        "telemetry = true sets passthru.telemetry to true" = on.passthru.telemetry == true;
        "non-boolean telemetry fails evaluation" =
          fails
            (packages.coderabbit.override { telemetry = "no"; }).drvPath;
      }
      ''
        ${envOf on "w-on"}
        ${envOf off "w-off"}
        ! env -i ./w-on | grep -q '^CR_CLI_TELEMETRY_DISABLED=' \
          || { echo "telemetry=true wrapper set CR_CLI_TELEMETRY_DISABLED"; exit 1; }
        env -i ./w-off | grep -qxF 'CR_CLI_TELEMETRY_DISABLED=1' \
          || { echo "default wrapper did not set CR_CLI_TELEMETRY_DISABLED=1 when unset"; exit 1; }
        env -i CR_CLI_TELEMETRY_DISABLED="" ./w-off | grep -qxF 'CR_CLI_TELEMETRY_DISABLED=1' \
          || { echo "default wrapper did not set CR_CLI_TELEMETRY_DISABLED=1 when empty"; exit 1; }
        env -i CR_CLI_TELEMETRY_DISABLED="   " ./w-off | grep -qxF 'CR_CLI_TELEMETRY_DISABLED=1' \
          || { echo "default wrapper did not set CR_CLI_TELEMETRY_DISABLED=1 when whitespace"; exit 1; }
        env -i CR_CLI_TELEMETRY_DISABLED=0 ./w-off | grep -qxF 'CR_CLI_TELEMETRY_DISABLED=0' \
          || { echo "default wrapper overwrote explicit user value"; exit 1; }
      '';

  # agent-browser's browser selection, gating checks.
  agent-browser-browsers =
    let
      ab = packages.agent-browser;
      pinned = (pinOf "browser-${ab.browserChannel}").outPaths.${sys};
      fake = runCommand "fake-chrome" { meta.mainProgram = "fake-chrome"; } ''
        mkdir -p $out/bin && printf '#!/bin/sh\n' > $out/bin/fake-chrome && chmod +x $out/bin/fake-chrome
      '';
      withFake = ab.override { browser = fake; };
      envOf = pkg: ''
        sed 's|^exec ".*/libexec/agent-browser/agent-browser"|exec env|' ${pkg}/bin/agent-browser > ./w
        chmod +x ./w
      '';
    in
    conditions "agent-browser-browsers"
      {
        "the default is ungoogled-chromium at the pin's store path" =
          ab.browserChoice == "ungoogled-chromium"
          && builtins.unsafeDiscardStringContext ab.executable == "${pinned}/bin/chromium";
        "a package's meta.mainProgram is what runs (lib.getExe)" =
          withFake.browserChoice == "package"
          &&
            builtins.unsafeDiscardStringContext withFake.executable
            == builtins.unsafeDiscardStringContext "${fake}/bin/fake-chrome";
        "an unknown name fails evaluation" = fails (ab.override { browser = "firefox"; }).executable;
        "an unknown channel fails evaluation" = fails (ab.override { browserChannel = "beta"; }).executable;
      }
      ''
        ${envOf withFake}
        ./w | grep -qxF "AGENT_BROWSER_EXECUTABLE_PATH=${fake}/bin/fake-chrome" \
          || { echo "the wrapper doesn't default to the package's browser"; exit 1; }
        AGENT_BROWSER_EXECUTABLE_PATH=/elsewhere ./w | grep -qxF AGENT_BROWSER_EXECUTABLE_PATH=/elsewhere \
          || { echo "a user's AGENT_BROWSER_EXECUTABLE_PATH doesn't win"; exit 1; }
        if HOME=$TMPDIR ${withFake}/bin/agent-browser install > out 2>&1; then echo "install wasn't refused"; exit 1; fi
        grep -qF 'browser = "google-chrome"' out || { echo "install's message doesn't name google-chrome"; cat out; exit 1; }
      '';

  # browser-stable pin evaluates cleanly for agent-browser.
  agent-browser-stable-chromium =
    let
      abStable = packages.agent-browser.override { browserChannel = "stable"; };
      pinned = (pinOf "browser-stable").outPaths.${sys};
    in
    check "agent-browser-stable-chromium" (
      abStable.browserChoice == "ungoogled-chromium"
      && abStable.browserChannel == "stable"
      && builtins.unsafeDiscardStringContext abStable.executable == "${pinned}/bin/chromium"
    );

  # Every self-update/self-install guard refuses its target command (exit 1)
  # while still allowing `--help`.
  update-guards = runCommand "update-guards" { } ''
    export HOME=$(mktemp -d)
    refuse() {
      local bin="$1"; shift
      if "$bin" "$@" > out 2>&1; then
        echo "FAIL: $bin $* succeeded (expected refusal)"
        cat out
        exit 1
      fi
      grep -q 'boltflake/pkgs' out || { echo "FAIL: $bin $* message missing boltflake/pkgs"; cat out; exit 1; }
    }
    allow() {
      local bin="$1"; shift
      "$bin" "$@" > out 2>&1 || { echo "FAIL: $bin $* failed"; cat out; exit 1; }
    }

    refuse ${packages.boat}/bin/boat self-update
    refuse ${packages.boat}/bin/boat --json self-update
    refuse ${packages.boat}/bin/boat --org acme self-update
    allow  ${packages.boat}/bin/boat self-update --help
    allow  ${packages.boat}/bin/boat --org self-update --help

    refuse ${packages.agent-browser}/bin/agent-browser upgrade
    refuse ${packages.agent-browser}/bin/agent-browser --headed upgrade
    refuse ${packages.agent-browser}/bin/agent-browser install
    refuse ${packages.agent-browser}/bin/agent-browser --session foo install
    refuse ${packages.agent-browser}/bin/agent-browser doctor --fix
    refuse ${packages.agent-browser}/bin/agent-browser --session test doctor --fix
    allow  ${packages.agent-browser}/bin/agent-browser --help
    allow  ${packages.agent-browser}/bin/agent-browser --session install session list

    refuse ${packages.coderabbit}/bin/coderabbit update
    refuse ${packages.coderabbit}/bin/coderabbit --agent update
    refuse ${packages.coderabbit}/bin/cr update
    allow  ${packages.coderabbit}/bin/coderabbit update --help

    refuse ${packages.sail}/bin/sail update
    refuse ${packages.sail}/bin/sail --json update
    refuse ${packages.sail}/bin/sail --mode prod update
    allow  ${packages.sail}/bin/sail update --help
    allow  ${packages.sail}/bin/sail --mode prod update --help

    refuse ${packages.sprite}/bin/sprite upgrade
    refuse ${packages.sprite}/bin/sprite upgrade --check
    refuse ${packages.sprite}/bin/sprite --json upgrade
    refuse ${packages.sprite}/bin/sprite -o acme upgrade
    allow  ${packages.sprite}/bin/sprite upgrade --help
    allow  ${packages.sprite}/bin/sprite --org upgrade list --help

    touch $out
  '';

  # Wrapper environment switches that disable background self-updates.
  updater-switches = runCommand "updater-switches" { } ''
    grep -qF "export BOAT_NO_UPDATE='1'" ${packages.boat}/bin/boat
    grep -qF "export CODERABBIT_CLI_DISABLE_AUTO_UPDATE='true'" ${packages.coderabbit}/bin/coderabbit
    grep -qF "export UPGRADE_CHECK='false'" ${packages.sprite}/bin/sprite
    touch $out
  '';

  # Static binaries are installed byte-for-byte as shipped.
  as-shipped = runCommand "as-shipped" { } ''
    cmp -s ${packages.boat.src} ${packages.boat}/libexec/boat/boat
    cmp -s ${packages.agent-browser.src} ${packages.agent-browser}/libexec/agent-browser/agent-browser
    cmp -s ${packages.sprite.src} ${packages.sprite}/libexec/sprite/sprite
    touch $out
  '';

  # License files installed where upstream ships them, and every unfree
  # package is recorded in pkgs/unfree.nix and absent from ci/cache-allowlist.json.
  # sail and freestyle ship none to install: sail's tarball and wheel carry
  # no license file, and freestyle's npm tarball has only its code, a README
  # and package.json (its dependencies' own license files are installed with
  # them).
  licences =
    let
      nonFree = builtins.filter (n: !isFreePkg packages.${n}) (builtins.attrNames packages);
      missingUnfree = lib.subtractLists unfreeList nonFree;
      extraUnfree = lib.subtractLists nonFree unfreeList;
      leakedAllowlist = lib.intersectLists allowlist nonFree;
    in
    conditions "licences"
      {
        "every non-free package is listed in pkgs/unfree.nix" = missingUnfree == [ ];
        "every entry in pkgs/unfree.nix is a non-free package" = extraUnfree == [ ];
        "no non-free package is on ci/cache-allowlist.json" = leakedAllowlist == [ ];
      }
      ''
        [ -s ${packages.boat}/share/licenses/boat/LICENSE ]
        [ -s ${packages.agent-browser}/share/licenses/agent-browser/LICENSE ]
      '';

  completions = runCommand "completions" { } (
    lib.concatMapStrings
      (n: ''
        d=${packages.${n}}/share
        for f in bash-completion/completions/${n} zsh/site-functions/_${n} fish/vendor_completions.d/${n}.fish; do
          [ -s $d/$f ] || { echo "${n}: share/$f is missing or empty"; exit 1; }
        done
        grep -qE '(^ *complete .*[ =]${n}$|complete -o .* ${n}$|complete -F .* ${n})' $d/bash-completion/completions/${n} \
          || { echo "${n}: its bash completion doesn't complete ${n}"; exit 1; }
        head -1 $d/zsh/site-functions/_${n} | grep -q '^#compdef .*${n}' \
          || { echo "${n}: its zsh completion doesn't start with #compdef ...${n}"; exit 1; }
        grep -q '^complete -c ${n} ' $d/fish/vendor_completions.d/${n}.fish \
          || { echo "${n}: its fish completion doesn't complete ${n}"; exit 1; }
      '')
      [
        "boat"
        "coderabbit"
        "sprite"
      ]
    + "touch $out"
  );

  # Overlay rules: every package accounted for, top-level rules honoured,
  # overlay leaves unfree to the caller's allowUnfree, and uses browserChannel = null.
  overlay =
    let
      rules = import ./overlay.nix;
      pkgsNoUnfree = import nixpkgs {
        system = sys;
        config = { };
        overlays = [ self.overlays.default ];
      };
      pkgsWithUnfree = import nixpkgs {
        system = sys;
        config.allowUnfree = true;
        overlays = [ self.overlays.default ];
      };
      # Evaluated only: where none of ours builds.
      darwin = import nixpkgs {
        system = "aarch64-darwin";
        config = { };
        overlays = [ self.overlays.default ];
      };
      darwinPlain = import nixpkgs {
        system = "aarch64-darwin";
        config = { };
      };
    in
    conditions "overlay" {
      "every package is in lib/overlay.nix candidates or notTopLevel" =
        lib.sort builtins.lessThan (rules.candidates ++ rules.notTopLevel)
        == lib.sort builtins.lessThan (builtins.attrNames packages);
      "pkgs.boltflake-pkgs exposes all packages" =
        builtins.attrNames pkgsNoUnfree.boltflake-pkgs == builtins.attrNames packages;
      "boat and agent-browser are exposed at top level" =
        pkgsNoUnfree ? boat && pkgsNoUnfree ? agent-browser;
      "agent-browser in overlay uses browserChannel = null" =
        pkgsNoUnfree.boltflake-pkgs.agent-browser.browserChannel == null;
      "pkgs.boltflake-pkgs.coderabbit fails evaluation without allowUnfree" =
        fails pkgsNoUnfree.boltflake-pkgs.coderabbit.drvPath;
      "pkgs.boltflake-pkgs.coderabbit evaluates with allowUnfree = true" =
        builtins.isString pkgsWithUnfree.boltflake-pkgs.coderabbit.drvPath;
      "freestyle is exposed at top level" = pkgsNoUnfree ? freestyle;
      "pkgs.sail stays nixpkgs' own, a different program" =
        pkgsNoUnfree ? sail
        && (pkgsNoUnfree.sail.meta.homepage or null) != pkgsNoUnfree.boltflake-pkgs.sail.meta.homepage;
      "pkgs.sprite is ours, replacing nixpkgs' (sameAsNixpkgs)" =
        pkgsNoUnfree.sprite.version == packages.sprite.version
        && pkgsNoUnfree.sprite.meta.position == pkgsNoUnfree.boltflake-pkgs.sprite.meta.position;
      "pkgs.boltflake-pkgs.sprite fails evaluation without allowUnfree" =
        fails pkgsNoUnfree.boltflake-pkgs.sprite.drvPath;
      "on macOS, nixpkgs' own sprite and agent-browser stay (sameAsNixpkgs only where ours builds)" =
        lib.all (n: darwin.${n}.meta.position == darwinPlain.${n}.meta.position)
          [
            "sprite"
            "agent-browser"
          ];
    } "";

  # lib/cache.nix agrees with flake.nix, templates, and README.md.
  cache-settings =
    let
      configs = map (path: (import path).nixConfig or null) [
        ../flake.nix
        ../templates/default/flake.nix
        ../templates/home-manager/flake.nix
      ];
      readme = builtins.readFile ../README.md;
      expected =
        if cache.publicKey == null then
          null
        else
          {
            extra-substituters = [ cache.url ];
            extra-trusted-public-keys = [ cache.publicKey ];
          };
    in
    check "cache-settings" (
      lib.all (c: c == expected) configs
      && (
        if cache.publicKey == null then
          !(lib.hasInfix ".cachix.org-1:" readme)
        else
          lib.hasInfix cache.url readme && lib.hasInfix cache.publicKey readme
      )
    );

  unsupported-systems = check "unsupported-systems" (
    builtins.attrNames self.packages.x86_64-darwin == [ "default" ]
    && builtins.attrNames self.packages.aarch64-darwin == [ "default" ]
  );

  default-nix =
    let
      d = import ../. { system = sys; };
    in
    check "default-nix" (
      d.boat.version == packages.boat.version
      && d.agent-browser.version == packages.agent-browser.version
      && d.coderabbit.version == packages.coderabbit.version
      && d.freestyle.version == packages.freestyle.version
      && d.sail.version == packages.sail.version
      && d.sprite.version == packages.sprite.version
    );

  template = check "template" (
    builtins.attrNames (builtins.readDir ../templates/default) == [ "flake.nix" ]
    && ((import ../templates/default/flake.nix).outputs {
      boltflake-pkgs = self;
      nixpkgs.lib = lib // {
        nixosSystem =
          args:
          nixpkgs.lib.nixosSystem {
            modules = map (
              m:
              if builtins.isPath m && baseNameOf m == "configuration.nix" then
                { system.stateVersion = "26.05"; }
              else
                m
            ) args.modules;
          };
      };
    }).nixosConfigurations.nixos.config.programs.boltflake-pkgs.boat.enable
  );

  hm-template =
    check "hm-template"
      ((import ../templates/home-manager/flake.nix).outputs {
        boltflake-pkgs = self;
        nixpkgs.legacyPackages.x86_64-linux = pkgs;
        home-manager.lib.homeManagerConfiguration =
          args:
          let
            pin = lib.importJSON ../ci/home-manager.json;
            hm = builtins.fetchTarball {
              url = "https://github.com/nix-community/home-manager/archive/${pin.rev}.tar.gz";
              sha256 = pin.narHash;
            };
          in
          import (hm + "/modules") {
            inherit (args) pkgs;
            configuration.imports = args.modules;
          };
      }).homeConfigurations.you.config.programs.boltflake-pkgs.boat.enable;

  unit =
    runCommand "unit"
      {
        nativeBuildInputs = [
          nodejs_26
          pkgs.actionlint
          pkgs.shellcheck
          pkgs.zizmor
          pkgs.git
        ];
      }
      ''
        export HOME=$(mktemp -d)
        cp -r ${sources}/. .
        chmod -R u+w .
        node --test tests/*.test.ts
        actionlint -config-file .github/actionlint.yaml .github/workflows/*.yml
        zizmor --offline --strict-collection --no-progress --config .github/zizmor.yml .github/workflows/*.yml .github/actions/setup/action.yml .github/dependabot.yml
        shellcheck scripts/ci/sample.sh
        touch $out
      '';

  typecheck = runCommand "typecheck" { nativeBuildInputs = [ typescript ]; } ''
    cp -r ${sources}/. .
    chmod -R u+w .
    mkdir -p node_modules/@types/node node_modules/undici-types
    tar xf ${typesNode} -C node_modules/@types/node --strip-components=1
    tar xf ${undiciTypes} -C node_modules/undici-types --strip-components=1
    tsc -p .
    touch $out
  '';

  nix-format = runCommand "nix-format" { nativeBuildInputs = [ pkgs.nixfmt ]; } ''
    find ${sources} -name '*.nix' -print0 | xargs -0 nixfmt --check
    touch $out
  '';

  nix-lint =
    runCommand "nix-lint"
      {
        nativeBuildInputs = [
          pkgs.statix
          pkgs.deadnix
        ];
      }
      ''
        cd ${sources}
        statix check --config statix.toml .
        deadnix --fail --hidden .
        touch $out
      '';
}
