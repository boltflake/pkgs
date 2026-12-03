// Check whether nixpkgs outputs are on cache.nixos.org before advancing pins
// (browser pins and nixpkgs bumps).
import { ROOT, run, SYSTEMS, UA } from "./util.ts";

export const CACHE = "https://cache.nixos.org";
const CONCURRENCY = 24;
const TIMEOUT_MS = 15_000;
const RETRIES = 3;
export const BUMP_BUDGET_MS = 10 * 60_000;

export type Narinfo =
  | { status: "cached"; references: string[] }
  | { status: "missing" }
  | { status: "unknown"; error: string };
export type FetchNarinfo = (storePath: string) => Promise<Narinfo>;

export interface Drv {
  name: string;
  outputs: Record<string, string>;
  inputs: Record<string, string[]>;
  fixed: boolean;
  hash: string | null;
  local: boolean;
}
export type Show = (drvPaths: string[]) => Promise<Map<string, Drv>>;

export class Budget {
  private readonly deadline: number;
  constructor(ms: number) {
    this.deadline = Date.now() + ms;
  }
  remaining(): number {
    return this.deadline - Date.now();
  }
  expired(): boolean {
    return this.remaining() <= 0;
  }
}

export const unlimited = () => new Budget(Number.MAX_SAFE_INTEGER / 2);

const storeHash = (path: string) => /^\/nix\/store\/([0-9a-z]{32})-/.exec(path)?.[1] ?? null;
const nameOf = (path: string) => path.replace(/^\/nix\/store\/[0-9a-z]{32}-/, "");

export function parseNarinfo(text: string): string[] {
  const refs: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("References:")) continue;
    for (const r of line.slice("References:".length).trim().split(/\s+/)) {
      if (r) refs.push(`/nix/store/${r}`);
    }
  }
  return refs;
}

export async function fetchNarinfo(storePath: string, timeoutMs = TIMEOUT_MS): Promise<Narinfo> {
  const hash = storeHash(storePath);
  if (!hash) return { status: "unknown", error: `not a store path: ${storePath}` };
  const url = `${CACHE}/${hash}.narinfo`;
  let lastError = "unknown error";
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 200) return { status: "cached", references: parseNarinfo(await res.text()) };
      if (res.status === 404) {
        await res.body?.cancel();
        return { status: "missing" };
      }
      lastError = `HTTP ${res.status}`;
      await res.body?.cancel();
    } catch (e: any) {
      lastError = String(e?.message ?? e);
    }
    if (attempt < RETRIES) await new Promise((r) => setTimeout(r, 250 * 2 ** (attempt - 1)));
  }
  return { status: "unknown", error: `${url}: ${lastError}` };
}

function memo(fn: FetchNarinfo, budget: Budget): FetchNarinfo {
  const seen = new Map<string, Promise<Narinfo>>();
  let active = 0;
  const queue: (() => void)[] = [];
  const acquire = () => active < CONCURRENCY ? (active++, Promise.resolve()) : new Promise<void>((r) => queue.push(() => { active++; r(); }));
  const release = () => { active--; queue.shift()?.(); };
  return (p) => {
    let cur = seen.get(p);
    if (!cur) {
      cur = (async () => {
        if (budget.expired()) return { status: "unknown", error: "budget expired" } as Narinfo;
        await acquire();
        try {
          if (budget.expired()) return { status: "unknown", error: "budget expired" } as Narinfo;
          return await fn(p);
        } finally {
          release();
        }
      })();
      seen.set(p, cur);
    }
    return cur;
  };
}

export function showWith(budget: Budget): Show {
  return async (drvPaths) => {
    const out = new Map<string, Drv>();
    const chunk = 64;
    for (let i = 0; i < drvPaths.length; i += chunk) {
      if (budget.expired()) throw new Error("budget expired while reading derivations");
      const slice = drvPaths.slice(i, i + chunk);
      const doc = JSON.parse(run("nix", ["derivation", "show", ...slice], { timeout: Math.max(10_000, budget.remaining()) }));
      const entries: [string, any][] = doc?.derivations ? Object.entries(doc.derivations) : Object.entries(doc);
      for (const [k, v] of entries) {
        const key = k.startsWith("/nix/store/") ? k : `/nix/store/${k}`;
        const outputs: Record<string, string> = {};
        let fixed = false;
        let hash: string | null = null;
        for (const [oname, o] of Object.entries<any>(v.outputs ?? {})) {
          outputs[oname] = o.path.startsWith("/nix/store/") ? o.path : `/nix/store/${o.path}`;
          if (o.hash) { fixed = true; hash = o.hash; }
        }
        const inputs: Record<string, string[]> = {};
        for (const [inPath, inVal] of Object.entries<any>(v.inputDrvs ?? {})) {
          const full = inPath.startsWith("/nix/store/") ? inPath : `/nix/store/${inPath}`;
          inputs[full] = Array.isArray(inVal) ? inVal : (inVal?.outputs ?? []);
        }
        out.set(key, {
          name: v.name ?? nameOf(key).replace(/\.drv$/, ""),
          outputs,
          inputs,
          fixed,
          hash,
          local: (v.inputSrcs ?? []).some((s: string) => /source/.test(s)),
        });
      }
    }
    return out;
  };
}

export interface WalkResult {
  cached: Set<string>;
  build: Map<string, string>;
  missing: string[];
  unknown: string[];
}

export async function walk(
  tops: string[],
  show: Show,
  narinfo: FetchNarinfo,
  ownNames: Set<string> | null = null,
): Promise<WalkResult> {
  const drvs = new Map<string, Drv>();
  const load = async (paths: string[]) => {
    const missing = [...new Set(paths)].filter((p) => !drvs.has(p));
    if (!missing.length) return;
    for (const [k, v] of await show(missing)) drvs.set(k, v);
  };
  const result: WalkResult = { cached: new Set(), build: new Map(), missing: [], unknown: [] };
  const needed = async (d: Drv, outs: string[]) => {
    let build = false;
    for (const o of outs) {
      const path = d.outputs[o];
      if (!path) continue;
      const info = await narinfo(path);
      if (info.status === "cached") result.cached.add(path);
      else if (info.status === "missing") build = true;
      else result.unknown.push(info.error);
    }
    return build;
  };
  await load(tops);
  const top = await Promise.all(tops.map((t) => needed(drvs.get(t)!, Object.keys(drvs.get(t)!.outputs))));
  let level = tops.filter((_, i) => top[i]);
  while (level.length && !result.unknown.length) {
    const next = new Set<string>();
    const expand: string[] = [];
    for (const p of level) {
      if (result.build.has(p)) continue;
      const d = drvs.get(p)!;
      result.build.set(p, d.name);
      if (ownNames && !ownNames.has(d.name)) { result.missing.push(d.name); continue; }
      expand.push(p);
    }
    const inputs = expand.flatMap((p) => Object.entries(drvs.get(p)!.inputs));
    await load([...new Set(inputs.map(([i]) => i))]);
    await Promise.all(inputs.map(async ([i, outs]) => {
      if (result.build.has(i)) return;
      if (await needed(drvs.get(i)!, outs)) next.add(i);
    }));
    level = [...next];
  }
  result.missing = [...new Set(result.missing)].sort();
  result.unknown = [...new Set(result.unknown)].sort();
  return result;
}

export async function closure(cached: Set<string>, narinfo: FetchNarinfo): Promise<{ missing: string[]; unknown: string[] }> {
  const missing: string[] = [], unknown: string[] = [];
  const seen = new Set<string>(cached);
  let level = [...cached];
  while (level.length) {
    const next: string[] = [];
    await Promise.all(level.map(async (p) => {
      const info = await narinfo(p);
      if (info.status === "missing") { missing.push(p); return; }
      if (info.status === "unknown") { unknown.push(info.error); return; }
      for (const r of info.references) if (!seen.has(r)) { seen.add(r); next.push(r); }
    }));
    level = next;
  }
  return { missing: missing.sort(), unknown: unknown.sort() };
}

export interface Verdict {
  missing: string[];
  unknown: string[];
}

export async function compare(
  base: Record<string, string[]>,
  bumped: Record<string, string[]>,
  show: Show | null = null,
  narinfo: FetchNarinfo = fetchNarinfo,
  budget = new Budget(BUMP_BUDGET_MS),
): Promise<Verdict> {
  const ask = memo(narinfo, budget);
  const read = show ?? showWith(budget);
  const verdict: Verdict = { missing: [], unknown: [] };
  for (const system of Object.keys(bumped)) {
    const before = await walk(base[system] ?? [], read, ask);
    if (before.unknown.length) { verdict.unknown.push(...before.unknown); break; }
    const names = new Set(before.build.values());
    const after = await walk(bumped[system], read, ask, names);
    verdict.missing.push(...after.missing.map((n) => `${system}: ${n}`));
    if (after.unknown.length) { verdict.unknown.push(...after.unknown); break; }
    const deep = await closure(after.cached, ask);
    verdict.missing.push(...deep.missing.map((p) => `${system}: ${nameOf(p)} (needed by a cached path)`));
    if (deep.unknown.length) { verdict.unknown.push(...deep.unknown); break; }
  }
  verdict.missing = [...new Set(verdict.missing)].sort();
  verdict.unknown = [...new Set(verdict.unknown)].sort();
  return verdict;
}

export function topsOf(system: string, dir = ROOT, budget = unlimited()): string[] {
  const out = run("nix", [
    "eval", "--json", `path:${dir}#packages.${system}`,
    "--apply", "ps: builtins.map (p: p.drvPath) (builtins.attrValues ps)",
  ], { timeout: Math.max(10_000, budget.remaining()) });
  return JSON.parse(out);
}

export const allTops = (dir = ROOT, budget = unlimited()) =>
  Object.fromEntries(SYSTEMS.map((s) => [s, topsOf(s, dir, budget)]));
