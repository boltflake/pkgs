// The release watcher's logic (MAINTAINING.md, "The release watcher"). One
// cron, every minute, polls every upstream and keeps its state in one KV
// key. A new version starts the update workflow (workflow_dispatch); what
// gets pinned is decided there, so triggering is at least once: a lost or
// repeated trigger only delays an update or starts a run with nothing to do.
//
// A run reads the key once and writes it back only when something changed:
// a version, a long back-off starting, the dispatch being sent, the deployed
// version, or 15 minutes have passed (the heartbeat health.yml checks).
// Errors and recoveries wait for the heartbeat, so writes stay near 100 a
// day (the free plan allows 1,000 for the whole account).
//
// While KV writes fail (the quota spent, an outage), polling and dispatching
// go on, and a new version is dispatched every minute until a write
// succeeds; the update workflow's concurrency group keeps one waiting.
//
// It also starts pages.yml and health.yml about hourly (sendTimed), as
// GitHub's schedule trigger drops runs: only in a run that writes anyway, so
// they add no KV writes.
//
// Pure apart from the injected fetch, KV and clock, so tests run it in Node.
// Only web-standard APIs: no Node-only module may be imported here or in
// shared/sources.ts.
import { BOAT, channelUrl, CODERABBIT, FREESTYLE, GITHUB, isReleased, latestRelease, NIXOS_UNSTABLE, plainVersion, plausibleVersion, previousRelease,
  SAIL, SPRITE, spriteVersion, versionOfTag } from "../../shared/sources.ts";

export interface KV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}
export interface Env {
  STATE: KV;
  /** Fine-grained token: Actions write on the repo (the dispatches); public
   * repositories readable (GraphQL). */
  GITHUB_TOKEN: string;
  HEALTH_TOKEN: string;
  /** The repo to dispatch, owner/name. */
  REPO: string;
  CF_VERSION?: { id: string };
}
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export const UA = "boltflake-pkgs-watcher (https://github.com/boltflake/pkgs)";
export const KEY = "state";
const TIMEOUT_MS = 10_000;
export const HEARTBEAT_MS = 15 * 60_000;
/** The longest a server may make a source wait: a Retry-After or reset
 * further off is cut to this, so one bad header can't silence a source. */
export const MAX_BACKOFF_MS = 60 * 60_000;
/** A retry time from a server, or null: only a real time in the future, at
 * most MAX_BACKOFF_MS away. */
export const backoffUntil = (at: number | null, now: number): number | null =>
  at !== null && Number.isFinite(at) && at > now ? Math.min(at, now + MAX_BACKOFF_MS) : null;

export type ErrorKind = "auth" | "rate-limit" | "http" | "network" | "timeout" | "parse";
export class SourceError extends Error {
  kind: ErrorKind;
  retryAt: number | null;
  constructor(kind: ErrorKind, message: string, retryAt: number | null = null) {
    super(message);
    this.kind = kind;
    this.retryAt = retryAt;
  }
}

/** Whether a refused dispatch's message says the workflow is disabled: not
 * the token's fault, so an http error, not auth (whose fix, a new token,
 * would be wrong). */
export const disabledWorkflow = (message: string) => /\b(workflow (is )?disabled|disabled workflow)\b/i.test(message);

/** One request with a timeout, sorted into an error kind on failure. A 403
 * with rate-limit headers is a rate limit, not an auth error. `timed`: a
 * timed workflow dispatch, whose refusal for a disabled workflow is an http
 * error. */
export async function request(f: Fetch, url: string, now: number, init: RequestInit = {}, timed = false): Promise<Response> {
  let res: Response;
  try {
    res = await f(url, { ...init, headers: { "User-Agent": UA, ...init.headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e: any) {
    throw new SourceError(e?.name === "TimeoutError" ? "timeout" : "network", `${url}: ${e?.message ?? e}`);
  }
  if (res.ok) return res;
  const after = res.headers.get("retry-after");
  const reset = res.headers.get("x-ratelimit-reset");
  const limited = res.status === 429 || (res.status === 403 && (after !== null || res.headers.get("x-ratelimit-remaining") === "0"));
  if (timed && !limited && (res.status === 403 || res.status === 422)) {
    let message = "";
    try {
      message = String((await res.json() as any)?.message ?? "");
    } catch {
      // Unreadable: classified by its status below.
    }
    if (disabledWorkflow(message)) throw new SourceError("http", `${url}: HTTP ${res.status}: ${message.slice(0, 200)}`);
  } else {
    await res.body?.cancel();
  }
  if (limited) {
    // Retry-After is seconds or an HTTP date; GitHub also sends the reset time.
    const date = after && !/^\d+$/.test(after) ? Date.parse(after) : NaN;
    const at = after && /^\d+$/.test(after) ? now + Number(after) * 1000
      : Number.isFinite(date) ? date
      : reset && /^\d+$/.test(reset) ? Number(reset) * 1000 : null;
    throw new SourceError("rate-limit", `${url}: HTTP ${res.status}`, backoffUntil(at, now));
  }
  throw new SourceError(res.status === 401 || res.status === 403 ? "auth" : "http", `${url}: HTTP ${res.status}`);
}

async function text(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch (e: any) {
    throw new SourceError("network", `${res.url}: ${e?.message ?? e}`);
  }
}

/** A source returns the versions it sees, by entry key. A key left out (an
 * incomplete release, a nightly where a release is expected) keeps its old
 * version and is read again next minute. */
export interface Source {
  name: string;
  read: (f: Fetch, env: Env, now: number) => Promise<Record<string, string>>;
}

/** One GraphQL query for every GitHub-released package (shared/sources.ts
 * GITHUB): its latest release, taken only when it is neither a draft nor a
 * prerelease and has every asset the pin needs. */
export const github: Source = {
  name: "github",
  async read(f, env, now) {
    const pkgs = Object.entries(GITHUB);
    const parts = pkgs.map(([, { repo, wanted }], i) => {
      const [owner, name] = repo.split("/");
      const assets = Object.values(wanted).map((a, j) => `a${j}: releaseAssets(first: 1, name: ${JSON.stringify(a)}) { totalCount }`);
      return `p${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { latestRelease { tagName isDraft isPrerelease ${assets.join(" ")} } }`;
    });
    const res = await request(f, "https://api.github.com/graphql", now, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: `query { ${parts.join(" ")} }` }),
    });
    let doc: any;
    try {
      doc = await res.json();
    } catch (e: any) {
      throw new SourceError("parse", `GraphQL: ${e?.message ?? e}`);
    }
    // An HTTP 200 with errors is a failure too, sorted by the error type.
    const errors: any[] = Array.isArray(doc?.errors) ? doc.errors : doc?.errors ? [doc.errors] : [];
    if (errors.length || !doc?.data) {
      const types = new Set<string>(errors.map((e: any) => e?.type));
      const kind = types.has("RATE_LIMITED") ? "rate-limit" : types.has("FORBIDDEN") || types.has("UNAUTHORIZED") ? "auth" : "parse";
      const reset = kind === "rate-limit" ? backoffUntil(Number(res.headers.get("x-ratelimit-reset")) * 1000 || null, now) : null;
      throw new SourceError(kind, `GraphQL: ${JSON.stringify(doc?.errors ?? doc).slice(0, 300)}`, reset);
    }
    const seen: Record<string, string> = {};
    pkgs.forEach(([pkg, { wanted }], i) => {
      const r = doc.data[`p${i}`]?.latestRelease;
      const complete = r && !r.isDraft && !r.isPrerelease && Object.keys(wanted).every((_, j) => r[`a${j}`]?.totalCount > 0);
      const version = complete ? plausibleVersion(versionOfTag(String(r.tagName))) : null;
      if (version) seen[pkg] = version;
    });
    return seen;
  },
};

/** boat: its own update endpoint's prod version (x64's answer; the updater
 * checks that both platforms agree). Only a plain X.Y.Z, as the updater. */
export const boat: Source = {
  name: "boat",
  async read(f, _env, now) {
    const url = BOAT.endpoint(BOAT.platforms["x86_64-linux"]);
    let version: string | null = null;
    try {
      version = plainVersion(JSON.parse(await text(await request(f, url, now)))?.version);
    } catch (e) {
      if (e instanceof SourceError) throw e;
    }
    if (!version) throw new SourceError("parse", `${url}: no plain X.Y.Z version`);
    return { boat: version };
  },
};

/** coderabbit: the latest/VERSION pointer. Only a plain X.Y.Z is a release;
 * while the pointer names a nightly or a prerelease the entry keeps the last
 * release (nothing new to pin), and anything else is a parse error. */
export const coderabbit: Source = {
  name: "coderabbit",
  async read(f, _env, now) {
    const pointer = (await text(await request(f, CODERABBIT.latest, now))).trim();
    const release = plainVersion(pointer);
    if (!release && !plausibleVersion(pointer)) throw new SourceError("parse", `${CODERABBIT.latest}: no version`);
    const seen: Record<string, string> = {};
    if (release) seen.coderabbit = release;
    return seen;
  },
};

/** A pointer that holds a bare version (sail's stable.txt, sprite's release
 * channel): only what `valid` accepts, as the updater; anything else is a
 * parse error. */
const pointerSource = (name: string, url: string, valid: (v: unknown) => string | null): Source => ({
  name,
  async read(f, _env, now) {
    const version = valid((await text(await request(f, url, now))).trim());
    if (!version) throw new SourceError("parse", `${url}: no release version`);
    return { [name]: version };
  },
});

export const sail = pointerSource("sail", SAIL.latest, plainVersion);
export const sprite = pointerSource("sprite", SPRITE.latest, spriteVersion);

/** freestyle: npm's `latest` tag, from the package's small dist-tags
 * document. A prerelease there keeps the last release, as coderabbit's
 * nightly does. */
export const freestyle: Source = {
  name: "freestyle",
  async read(f, _env, now) {
    let latest: unknown;
    try {
      latest = JSON.parse(await text(await request(f, FREESTYLE.distTags, now)))?.latest;
    } catch (e) {
      if (e instanceof SourceError) throw e;
    }
    if (!plausibleVersion(latest)) throw new SourceError("parse", `${FREESTYLE.distTags}: no latest version`);
    const release = plainVersion(latest);
    const seen: Record<string, string> = {};
    if (release) seen.freestyle = release;
    return seen;
  },
};

/** NixOS channels, for agent-browser's browser pins: nixos-unstable's
 * revision, and the newest released stable channel's, found by asking
 * whether the newest release by date is out of beta. Three small requests.
 * The entries (nixos/<channel>) match no pin: the pins move weekly or when
 * a browser's version changes, which only the updater can tell, so the
 * lag check and the status page pass them by; a change dispatches a run. */
export const nixos: Source = {
  name: "nixos",
  async read(f, _env, now) {
    const rev = async (channel: string) => {
      const body = (await text(await request(f, `${channelUrl(channel)}/git-revision`, now))).trim();
      if (!/^[0-9a-f]{40}$/.test(body)) throw new SourceError("parse", `${channel}: git-revision is ${JSON.stringify(body.slice(0, 60))}`);
      return body;
    };
    const latest = latestRelease(new Date(now));
    const [unstable, released] = await Promise.all([rev(NIXOS_UNSTABLE), (async () => {
      let res: Response;
      try {
        res = await f(channelUrl(latest), { method: "HEAD", redirect: "manual", headers: { "User-Agent": UA }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch (e: any) {
        throw new SourceError(e?.name === "TimeoutError" ? "timeout" : "network", `${channelUrl(latest)}: ${e?.message ?? e}`);
      }
      await res.body?.cancel();
      if (res.status !== 404 && (res.status < 300 || res.status >= 400)) throw new SourceError("http", `${channelUrl(latest)}: HTTP ${res.status}`);
      return isReleased(res.status, res.headers.get("location"));
    })()]);
    const stable = released ? latest : previousRelease(latest);
    return { [`nixos/${NIXOS_UNSTABLE}`]: unstable, [`nixos/${stable}`]: await rev(stable) };
  },
};

export const SOURCES: Source[] = [github, boat, coderabbit, freestyle, sail, sprite, nixos];

export interface Failure { kind: ErrorKind; message: string; since: string }
/** A timed workflow: its last successful send, and its failure and back-off. */
export interface Timed { sent?: string; error?: Failure; retryAt?: string }
export interface State {
  entries: Record<string, { version: string; firstSeen: string }>;
  sources: Record<string, { error?: Failure; retryAt?: string }>;
  dispatch: { pending: boolean; error?: Failure; retryAt?: string };
  /** The Worker version that last wrote the key, and the last one whose run
   * read every source without an error (deploy-watcher.yml waits for it). */
  deployed: string | null;
  polledBy?: string | null;
  /** When the key was last written (health.yml's liveness check). */
  written: string | null;
  /** The timed sends, by workflow file. */
  timed?: Record<string, Timed>;
}
const empty = (): State => ({ entries: {}, sources: {}, dispatch: { pending: false }, deployed: null, polledBy: null, written: null });

export function load(raw: string | null): State {
  try {
    const s = raw ? JSON.parse(raw) : null;
    return s && typeof s === "object" && s.entries && s.sources && s.dispatch ? s : empty();
  } catch {
    return empty();
  }
}

// A stored retry time beyond MAX_BACKOFF_MS (edited by hand, say) is
// ignored, so a source can't stay silent for good.
const later = (at: string | undefined, now: number) => {
  const t = at === undefined ? NaN : Date.parse(at);
  return t > now && t <= now + MAX_BACKOFF_MS;
};

const dispatchInit = (env: Env): RequestInit => ({
  method: "POST",
  headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
  body: JSON.stringify({ ref: "main" }),
});
const dispatchUrl = (env: Env, workflow: string) => `https://api.github.com/repos/${env.REPO}/actions/workflows/${workflow}/dispatches`;

/** The workflows the watcher starts about hourly, as GitHub's schedule
 * trigger drops runs (pages.yml and health.yml keep theirs as a fallback). */
export const TIMED = ["pages.yml", "health.yml"] as const;
/** A timed workflow is due this long after its last successful send. */
export const TIMED_EVERY_MS = 50 * 60_000;
/** No timed sends while the key's last write is older than this, or there
 * is none: writes may be failing, when a send couldn't be saved and would
 * repeat every minute. A new key sends at its second writing run. */
export const TIMED_STALE_MS = 20 * 60_000;

/** The timed sends, in a run that writes anyway. A failure keeps the
 * workflow due for the next writing run; a rate limit (with no retry time:
 * one heartbeat) holds back every timed workflow, as they share the token. */
async function sendTimed(state: State, env: Env, t: number, iso: string, f: Fetch): Promise<void> {
  const timed = (state.timed ??= {});
  let limited: number | null = null;
  for (const name of TIMED) {
    if (limited !== null) break;
    const s = (timed[name] ??= {});
    const since = t - Date.parse(s.sent ?? "");
    if (since >= 0 && since < TIMED_EVERY_MS) continue;
    if (later(s.retryAt, t)) continue;
    try {
      const res = await request(f, dispatchUrl(env, name), t, dispatchInit(env), true);
      await res.body?.cancel();
      timed[name] = { sent: iso };
    } catch (e: any) {
      const err = e instanceof SourceError ? e : new SourceError("network", String(e?.message ?? e));
      if (s.error?.kind !== err.kind) s.error = { kind: err.kind, message: err.message, since: s.error?.since ?? iso };
      if (err.kind === "rate-limit") limited = err.retryAt ?? t + HEARTBEAT_MS;
      else delete s.retryAt;
    }
  }
  if (limited !== null) {
    for (const name of TIMED) {
      const s = (timed[name] ??= {});
      if (!(later(s.retryAt, t) && Date.parse(s.retryAt!) > limited)) s.retryAt = new Date(limited).toISOString();
    }
  }
}

/** One cron run. Returns the state, and whether it was written. A KV read
 * that throws ends the run: with no state every version would look new. */
export async function run(env: Env, now: Date, f: Fetch = fetch, sources: Source[] = SOURCES): Promise<{ state: State; written: boolean }> {
  const t = now.getTime();
  const iso = now.toISOString();
  const state = load(await env.STATE.get(KEY));
  let write = false;

  // Errors are saved with the heartbeat, never on their own, so errors that
  // come and go can't spend the write quota. `since` is when this run of
  // failures began, whatever its kinds.
  await Promise.all(sources.map(async (source) => {
    const s = (state.sources[source.name] ??= {});
    if (later(s.retryAt, t)) return;
    try {
      const seen = await source.read(f, env, t);
      delete s.retryAt;
      delete s.error;
      for (const [key, version] of Object.entries(seen)) {
        if (state.entries[key]?.version === version) continue;
        state.entries[key] = { version, firstSeen: iso };
        state.dispatch.pending = true;
        write = true;
      }
    } catch (e: any) {
      const err = e instanceof SourceError ? e : new SourceError("parse", String(e?.message ?? e));
      if (s.error?.kind !== err.kind) s.error = { kind: err.kind, message: err.message, since: s.error?.since ?? iso };
      if (err.retryAt) {
        // A back-off longer than a heartbeat is saved at once, so later
        // runs don't keep asking; shorter ones end before it would matter.
        if (err.retryAt - t >= HEARTBEAT_MS) write = true;
        s.retryAt = new Date(err.retryAt).toISOString();
      }
    }
  }));

  const d = state.dispatch;
  let dispatchLimitedNow = false;
  if (d.pending && !later(d.retryAt, t)) {
    try {
      const res = await request(f, dispatchUrl(env, "update.yml"), t, dispatchInit(env));
      await res.body?.cancel();
      state.dispatch = { pending: false };
      write = true;
    } catch (e: any) {
      const err = e instanceof SourceError ? e : new SourceError("network", String(e?.message ?? e));
      if (d.error?.kind !== err.kind) d.error = { kind: err.kind, message: err.message, since: d.error?.since ?? iso };
      if (err.kind === "rate-limit") dispatchLimitedNow = true;
      if (err.retryAt) {
        if (err.retryAt - t >= HEARTBEAT_MS) write = true;
        d.retryAt = new Date(err.retryAt).toISOString();
      }
    }
  }

  const deployed = env.CF_VERSION?.id ?? null;
  if (state.deployed !== deployed) {
    state.deployed = deployed;
    write = true;
  }
  if (deployed && state.polledBy !== deployed && sources.every((s) => !state.sources[s.name]?.error)) {
    state.polledBy = deployed;
    write = true;
  }
  if (!(t - Date.parse(state.written ?? "") < HEARTBEAT_MS)) write = true;
  if (!write) return { state, written: false };
  // Riding on this write, after one saved no more than TIMED_STALE_MS ago.
  // Not while the update dispatch is rate limited: they share the token.
  const dispatchLimited = dispatchLimitedNow || (state.dispatch.error?.kind === "rate-limit" && later(state.dispatch.retryAt, t));
  if (t - Date.parse(state.written ?? "") <= TIMED_STALE_MS && !dispatchLimited) await sendTimed(state, env, t, iso, f);
  state.written = iso;
  try {
    await env.STATE.put(KEY, JSON.stringify(state));
  } catch (e: any) {
    // Polling and dispatching go on; the stale heartbeat makes health.yml
    // report the watcher stalled.
    console.error(`KV write failed: ${e?.message ?? e}`);
    return { state, written: false };
  }
  return { state, written: true };
}

/** Equal strings, compared in time that doesn't depend on where they differ. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** GET /health with the bearer token: the deployed version and the state.
 * Anything else is a 404 that reads no KV, so nobody else can spend the
 * read quota. */
export async function health(req: Request, env: Env): Promise<Response> {
  const auth = req.headers.get("authorization") ?? "";
  if (req.method !== "GET" || new URL(req.url).pathname !== "/health" || !env.HEALTH_TOKEN || !same(auth, `Bearer ${env.HEALTH_TOKEN}`)) {
    return new Response("not found", { status: 404 });
  }
  return Response.json({ deployed: env.CF_VERSION?.id ?? null, state: load(await env.STATE.get(KEY)) }, { headers: { "cache-control": "no-store" } });
}
