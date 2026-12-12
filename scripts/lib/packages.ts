// What each pinned package is, for people: the status page's names and
// descriptions. UNFREE matches pkgs/unfree.nix (tests/status.test.ts checks).

/** Standalone packages (listed alphabetically by title on the status page,
 * with agent-browser's browser pins directly under agent-browser). */
export const PACKAGES: Record<string, { title: string; description: string }> = {
  "agent-browser": { title: "agent-browser", description: "Vercel's headless browser CLI for agents" },
  boat: { title: "boat", description: "boat.dev's cloud sandboxes from the command line" },
  coderabbit: { title: "CodeRabbit CLI", description: "CodeRabbit's code review CLI (`coderabbit`, `cr`)" },
  freestyle: { title: "freestyle", description: "Freestyle's VMs from the command line" },
  sail: { title: "sail", description: "Sail Research's Sailboxes from the command line" },
  sprite: { title: "sprite", description: "Fly.io's Sprites from the command line" },
};

/** agent-browser's browser pins, listed under it (a nixpkgs revision each,
 * shown by its channel and its three browsers' versions). */
export const BROWSER_PINS: Record<string, { title: string; description: string }> = {
  "browser-unstable": { title: "Browsers (unstable)", description: "agent-browser's browsers, from nixos-unstable" },
  "browser-stable": { title: "Browsers (stable)", description: "the same, from the newest NixOS release" },
};

/** The unfree packages (pkgs/unfree.nix). */
export const UNFREE = new Set(["coderabbit", "sprite"]);
