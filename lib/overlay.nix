# Which of this flake's packages the overlay puts at the top level of pkgs.
# Every package is under pkgs.boltflake-pkgs.<name>; only `candidates` are also
# added at the top level, and each only if the user's nixpkgs has no package
# of that name, or has the same program under it (`sameAsNixpkgs`). So a
# nixpkgs that gains a different program under one of these names keeps it.
#
# The names are written out, not derived from the packages, so the
# overlay's attribute names never depend on evaluating a package.
{
  candidates = [
    "boat"
    "agent-browser"
    "coderabbit"
    "freestyle"
    # nixpkgs' `sail` is LakeSail's Spark engine, a different program: it
    # keeps the name there, and ours is pkgs.boltflake-pkgs.sail.
    "sail"
    "sprite"
  ];
  # Checked by hand against nixpkgs (description, homepage, source): the
  # same program, at the same or a newer version, so ours may replace it.
  sameAsNixpkgs = [
    # vercel-labs/agent-browser, built from source there; nothing in
    # nixpkgs builds on it.
    "agent-browser"
    # Fly.io's sprite, the same sprites.dev release binary (unfree) there,
    # pinned at an older release; nothing in nixpkgs builds on it. nixpkgs'
    # also builds for macOS, where ours (Linux only, like agent-browser)
    # doesn't, so there the overlay leaves nixpkgs' (flake.nix).
    "sprite"
  ];
  # Never at the top level, only under pkgs.boltflake-pkgs. Every package is in
  # `candidates` or here (the overlay check), so a new one has to be placed.
  notTopLevel = [ ];
}
