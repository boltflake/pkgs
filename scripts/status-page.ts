// The status page's HTML (scripts/status.ts builds its data). Pure, with no
// script and nothing loaded from elsewhere; every value is escaped.
import type { Released } from "./lib/util.ts";
import type { Live, PinState } from "./status-live.ts";

/** One of a browser pin's browsers. */
export interface Browser { name: string; version: string | null; unavailable: string[]; cache: string }
export interface Row {
  name: string;
  /** What's pinned, as people read it (a browser pin's is its NixOS channel). */
  version: string;
  /** Upstream's release page, when the pin has one. */
  notes: string | null;
  released: Released | null;
  /** The first commit on main with this version; `added` when no other
   * version came before it (the pin's first commit: not a delivery). */
  published: { at: string; commit: string; added: boolean } | null;
  /** Seconds from the release to that commit (null: not known, or added). */
  gap: number | null;
  /** Null for a browser pin: its browsers have their own. */
  license: "free" | "unfree" | null;
  /** The binary cache, in a few plain words. */
  cache: string;
  /** The browser pins only: ungoogled-chromium (the default) first. */
  browsers?: Browser[];
}

export const escape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** A duration in its two largest units: "42 min", "3 h 5 min", "2 d 4 h". */
export function duration(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} d ${h % 24} h`;
}

const time = (iso: string) => `<time datetime="${escape(iso)}">${escape(iso.slice(0, 16).replace("T", " "))} UTC</time>`;
const KIND: Record<Released["kind"], string> = { published: "released", uploaded: "uploaded", built: "built", seen: "first seen" };
const LABEL: Record<PinState["state"], string> = { "up-to-date": "up to date", testing: "testing", held: "held", found: "found", "not-checked": "not checked" };

function pill(s: PinState | undefined): string {
  if (!s) return "";
  const label = `${LABEL[s.state]}${s.version ? ` ${s.version}` : ""}${s.reason ? `: ${s.reason}` : ""}`;
  const text = s.link ? `<a href="${escape(s.link)}">${escape(label)}</a>` : escape(label);
  return ` · <span class="state ${s.state}">${text}</span>`;
}

export function page(rows: Row[], live: Live | null, repo: string): string {
  const sections = rows.map((r) => {
    const name = r.notes ? `<a href="${escape(r.notes)}">${escape(r.name)}</a>` : escape(r.name);
    const when = [
      r.released ? `${KIND[r.released.kind]} ${time(r.released.at)}` : "",
      r.published ? `on main since ${time(r.published.at)}` : "",
      r.gap !== null && r.released?.kind === "published" ? `packaged ${escape(duration(r.gap))} after the release` : "",
    ].filter(Boolean).join(" · ");
    const failing = live?.variants[r.name] ?? [];
    const browsers = (r.browsers ?? []).map((b) => {
      // Each note is HTML already.
      const notes = [
        ...b.unavailable.map((s) => escape(`unavailable on ${s}`)),
        ...failing.filter((v) => v.browser === b.name).map((v) => `<a href="${escape(v.link)}">failing on ${escape(v.system)}</a>`),
      ];
      return `<li>${escape(b.name)} ${escape(b.version ?? "unknown")} · ${escape(b.cache)}${notes.length ? ` · ${notes.join(", ")}` : ""}</li>`;
    });
    return `<section id="${escape(r.name)}"><h2>${name}</h2><p>${escape(r.version)}${pill(live?.states[r.name])}</p>${when ? `<p>${when}</p>` : ""}`
      + `<p>${r.license ? `${r.license === "unfree" ? "Unfree" : "Free"} · ` : ""}${escape(r.cache)}</p>${browsers.length ? `<ul>${browsers.join("")}</ul>` : ""}</section>`;
  });
  const checked = live ? `Upstream last checked ${time(live.checked)} by the release watcher.` : "No live reading of upstream: versions are as pinned on main.";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(repo)} package status</title><style>
:root { color-scheme:light dark; font:100%/1.55 system-ui,sans-serif }
body { margin:0; background:#14171f; color:#e6eaf3 }
main { max-width:60rem; margin:auto; padding:clamp(1rem,5vw,4rem) }
h1 { font-size:clamp(1.8rem,5vw,2.6rem); line-height:1.15 }
section { border:1px solid #333b4a; border-radius:.6rem; background:#1c212c; padding:1rem 1.5rem; margin:1rem 0; overflow-wrap:anywhere }
h2 { margin:.2rem 0 } p, ul { margin:.5rem 0 } a { color:#9db9ff; text-underline-offset:.2em }
.state { font-weight:600 } .held { color:#ffb86b } .testing, .found { color:#8fd3ff } .not-checked { opacity:.7 }
@media(prefers-color-scheme:light) { body { background:#f4f6fa;color:#1c2333 } section { background:white;border-color:#d5dbe5 } a { color:#2a4fa8 } .held { color:#a85800 } .testing, .found { color:#0a5c8f } }
</style><main><h1>${escape(repo)} package status</h1><p>${checked}</p>${sections.join("")}<p><a href="https://github.com/${escape(repo)}">github.com/${escape(repo)}</a></p></main></html>\n`;
}

/** A small two-part badge: the package's name and its pinned version. */
export function badge(label: string, value: string): string {
  const w = (s: string) => Math.round(s.length * 6.6) + 12;
  const [lw, vw] = [w(label), w(value)];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + vw}" height="20" role="img" aria-label="${escape(label)}: ${escape(value)}">`
    + `<rect width="${lw + vw}" height="20" rx="3" fill="#3b4252"/><rect x="${lw}" width="${vw}" height="20" rx="3" fill="#3f6cc0"/>`
    + `<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle">`
    + `<text x="${lw / 2}" y="14">${escape(label)}</text><text x="${lw + vw / 2}" y="14">${escape(value)}</text></g></svg>\n`;
}
