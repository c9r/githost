// What Activity says about a feed event that isn't a ref update: one sentence about a pull request
// (or an issue comment), the same in the server-rendered list (components/EventItem.astro) and the
// live island (islands/ActivityFeed.tsx). Pull requests are named "pull request #n" everywhere.
import type { Api, EventPage, GitEvent } from "./api";
import { issuePath, pullPath } from "./format.ts";
import { queueRef } from "./queueref.ts";
export { queueRef };

type Conversation = Exclude<GitEvent, { type: "ref.updated" }>;

/** The sentence: `verb`, a link, optionally `: title` or `into <target>`, and a detail line under it. */
export interface Said {
  verb: string;
  href: string;
  label: string;
  /** The pull request's title, after the link (when it opened). */
  title?: string;
  /** A branch the change went into (a merge). */
  into?: string;
  detail?:
    | { path?: string | null; line?: number | null; body: string }
    | { method: string; oid: string };
}

const clip = (s: string) => (s.length > 240 ? `${s.slice(0, 240)}…` : s);

/** How Activity says it, or null for what it leaves out (labels, assignments, auto-merge, edits). */
export function said(e: Conversation): Said | null {
  const n = e.number;
  const pr = { href: pullPath(e.repo, n), label: `pull request #${n}` };
  switch (e.type) {
    case "pull_request":
      if (e.action === "opened")
        return {
          verb: "opened",
          ...pr,
          ...(e.title !== "" ? { title: e.title } : {}),
        };
      if (e.action === "synchronize")
        return {
          verb:
            e.revision !== undefined && e.revision !== 0
              ? `pushed revision ${e.revision} to`
              : "pushed to",
          ...pr,
        };
      if (e.action === "reopened") return { verb: "reopened", ...pr };
      if (e.action === "closed" && e.merged === true)
        return {
          verb: "merged",
          ...pr,
          ...(e.pull_request?.base?.ref !== undefined
            ? { into: e.pull_request.base.ref }
            : {}),
          ...(e.merge_commit_sha !== undefined && e.merge_commit_sha !== ""
            ? {
                detail: {
                  method: e.merge_method ?? "merge",
                  oid: e.merge_commit_sha,
                },
              }
            : {}),
        };
      if (e.action === "closed") return { verb: "closed", ...pr };
      return null;
    case "pull_request_review": {
      if (e.action !== "submitted") return null;
      const verb =
        e.state === "APPROVED"
          ? "approved"
          : e.state === "CHANGES_REQUESTED"
            ? "requested changes on"
            : "reviewed";
      return {
        verb,
        ...pr,
        ...(e.body !== null && e.body !== ""
          ? { detail: { body: clip(e.body) } }
          : {}),
      };
    }
    case "pull_request_review_comment":
      if (e.action !== "created") return null;
      return {
        verb: "commented on",
        ...pr,
        detail: { path: e.path, line: e.line, body: clip(e.body ?? "") },
      };
    case "issue_comment":
      if (e.action !== "created") return null;
      return {
        verb: "commented on",
        ...(e.pull ? pr : { href: issuePath(e.repo, n), label: `issue #${n}` }),
        ...(e.body !== null && e.body !== ""
          ? { detail: { body: clip(e.body) } }
          : {}),
      };
  }
}

/** Whether Activity shows the event at all. */
export const shown = (e: GitEvent): boolean =>
  e.type === "ref.updated" ? !queueRef(e.ref) : said(e) !== null;

/** What an event counts as in a summary ("2 pull requests opened, 1 merge"), or null if it isn't counted. */
export function tally(e: GitEvent): [one: string, many: string] | null {
  if (e.type === "ref.updated") return ["push", "pushes"];
  if (e.type === "pull_request") {
    if (e.action === "opened")
      return ["pull request opened", "pull requests opened"];
    if (e.action === "synchronize") return ["new revision", "new revisions"];
    if (e.action === "closed" && e.merged === true) return ["merge", "merges"];
    return null;
  }
  if (e.type === "pull_request_review")
    return e.action === "submitted" ? ["review", "reviews"] : null;
  return e.action === "created" ? ["comment", "comments"] : null;
}

/** The newest `n` events (oldest first) and the cursor to poll from: one call. */
export async function latest(
  load: (q: { last: number; limit: number }) => Promise<EventPage>,
  n: number,
): Promise<EventPage> {
  return load({ last: n, limit: n });
}

export const allEvents =
  (api: Api) => (q: { last: number; after?: string; limit: number }) =>
    api.events(q);
