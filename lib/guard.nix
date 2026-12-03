# Packages installed by Nix must not update or reinstall themselves: an
# update writes a second, unpatched copy outside Nix, which can shadow the
# Nix one and often cannot run on NixOS.
#
# `refuse` returns makeWrapper arguments that make the wrapper print a short
# message and exit 1 when the command line selects one of the given
# subcommands, unless `-h` or `--help` comes right after it with no `--`
# before. Options listed in `valueOptions` skip their following argument so
# an option value equal to a refused word (for example `--session install`)
# is not mistaken for a subcommand, while boolean flags (`--agent`, `--json`)
# cannot bypass the guard. Every guard runs in a subshell (`run`), so its
# variables never reach the program's environment.
{ lib }:
let
  message =
    name:
    "${name} is installed by Nix (boltflake/pkgs), so it can't update itself. "
    + "Update the boltflake/pkgs flake and rebuild to get the new version.";
  stopWith = text: "echo ${lib.escapeShellArg text} >&2; exit 1";
  # A wrapper's --run snippet, in a subshell: its variables never reach the
  # program's environment.
  run = body: "--run ${lib.escapeShellArg "(\n${body}\n) || exit 1"}";
  optBranch =
    valueOptions:
    lib.optionalString (valueOptions != [ ]) ''
      ${lib.concatMapStringsSep "|" lib.escapeShellArg valueOptions}) skip=1 ;;
    '';
in
{
  inherit message;

  # `text`: the message, when the generic one ("can't update itself") doesn't
  # fit the command. `valueOptions`: global flags that take a separate value.
  refuse =
    {
      name,
      commands,
      valueOptions ? [ ],
      text ? message name,
    }:
    let
      refused = lib.concatStringsSep "|" commands;
    in
    run ''
      hit= skip= dd=
      for arg in "$@"; do
        if [ -n "$hit" ]; then
          case "$arg" in -h|--help) [ -n "$dd" ] || hit= ;; esac
          break
        fi
        if [ -n "$skip" ]; then
          skip=
          continue
        fi
        case "$arg" in
          --) dd=1 ;;
          ${optBranch valueOptions}--*=*|-*) ;;
          ${refused}) hit=1 ;;
          *) break ;;
        esac
      done
      [ -z "$hit" ] || { ${stopWith text}; }
    '';

  # agent-browser's `doctor --fix` runs its "destructive repairs", which
  # include installing Chrome for Testing (plain `doctor` only looks).
  # Skips global value options so `--session doctor` doesn't trigger it,
  # while `--session foo doctor --fix` is refused.
  refuseAgentBrowserDoctorFix =
    {
      valueOptions ? [ ],
    }:
    run ''
      seen= skip=
      for arg in "$@"; do
        if [ -n "$skip" ]; then
          skip=
          continue
        fi
        case "$arg" in
          --) break ;;
          ${optBranch valueOptions}doctor) seen=1 ;;
          --fix) [ -z "$seen" ] || { ${
            stopWith (
              "agent-browser is installed by Nix (boltflake/pkgs): doctor --fix would install a browser of its own, which can't start on NixOS. "
              + "Its browser is already set (AGENT_BROWSER_EXECUTABLE_PATH); see \"agent-browser\" in the boltflake/pkgs README."
            )
          }; } ;;
        esac
      done
    '';
}
