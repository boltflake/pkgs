// Minimal GitHub REST API client for CI scripts, with DRY_RUN recording.
import { fail, request } from "../lib/util.ts";

export interface Issue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: string;
}

export interface Client {
  actions: unknown[] | null;
  dispatch: (workflow: string, ref: string, inputs?: Record<string, string>) => Promise<void>;
  commitStatus: (sha: string, context: string, state: "success" | "failure", description: string, targetUrl?: string) => Promise<void>;
  listIssues: (label: string) => Promise<Issue[]>;
  createIssue: (title: string, body: string, labels: string[]) => Promise<void>;
  updateIssue: (number: number, body: string) => Promise<void>;
  closeIssue: (number: number, comment?: string) => Promise<void>;
}

const repo = () => process.env.GITHUB_REPOSITORY ?? fail("GITHUB_REPOSITORY is not set");
const api = (path: string) => `https://api.github.com/repos/${repo()}${path}`;

export function client(dryRun = process.env.DRY_RUN === "true"): Client {
  if (dryRun) {
    const actions: unknown[] = [];
    return {
      actions,
      dispatch: async (workflow, ref, inputs = {}) => { actions.push({ action: "dispatch", workflow, ref, inputs }); },
      commitStatus: async (sha, context, state, description, targetUrl) => { actions.push({ action: "status", sha, context, state, description, targetUrl }); },
      listIssues: async () => [],
      createIssue: async (title, body, labels) => { actions.push({ action: "create_issue", title, body, labels }); },
      updateIssue: async (number, body) => { actions.push({ action: "update_issue", number, body }); },
      closeIssue: async (number, comment) => { actions.push({ action: "close_issue", number, comment }); },
    };
  }
  return {
    actions: null,
    dispatch: async (workflow, ref, inputs = {}) => {
      await request(api(`/actions/workflows/${encodeURIComponent(workflow)}/dispatches`), { method: "POST", body: { ref, inputs } });
    },
    commitStatus: async (sha, context, state, description, targetUrl) => {
      await request(api(`/statuses/${sha}`), {
        method: "POST",
        body: { state, context, description: description.slice(0, 140), ...(targetUrl ? { target_url: targetUrl } : {}) },
      });
    },
    listIssues: async (label) => {
      const all: Issue[] = [];
      for (let page = 1; page <= 10; page++) {
        const raw = JSON.parse((await request(api(`/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100&page=${page}`))).toString("utf8"));
        if (!Array.isArray(raw) || raw.length === 0) break;
        for (const i of raw) {
          if (i.pull_request) continue;
          all.push({
            number: i.number,
            title: String(i.title ?? ""),
            body: String(i.body ?? ""),
            labels: (i.labels ?? []).map((l: any) => String(l?.name ?? l)),
            state: String(i.state ?? "open"),
          });
        }
        if (raw.length < 100) break;
      }
      return all;
    },
    createIssue: async (title, body, labels) => {
      await request(api("/issues"), { method: "POST", body: { title, body, labels } });
    },
    updateIssue: async (number, body) => {
      await request(api(`/issues/${number}`), { method: "PATCH", body: { body } });
    },
    closeIssue: async (number, comment) => {
      if (comment) await request(api(`/issues/${number}/comments`), { method: "POST", body: { body: comment } });
      await request(api(`/issues/${number}`), { method: "PATCH", body: { state: "closed" } });
    },
  };
}
