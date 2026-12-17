// An agent's work in people's terms (journey 3, "Its work"): what it landed, opened, reviewed and
// said on pull requests and issues, and the branches it pushed to, folded; never ref plumbing (the
// land queue's refs, hashes). From the events its page already read.
import type { GitEvent } from "../api";
import { queueRef } from "../feed";
import { commitsPath, issuePath, pullPath } from "../format";

export interface WorkRow {
  /** What it did, in a word: Landed, Opened, Approved, Commented, Pushed… */
  readonly kind: string;
  /** The tone of the word: done for landed, accent for the rest. */
  readonly tone: "done" | "default";
  /** What it did it to: a pull request's or issue's title, or a branch. */
  readonly title: string;
  readonly href: string;
  readonly repo: string;
  /** What it said, for a comment: its first words, as the drawing's "Said" row quotes them. */
  readonly said?: string | undefined;
  /** For a fold: how many times ("4 pushes"). */
  readonly times: number;
  readonly at: number;
}

/** How many rows "Its work" shows. */
export const WORK_SHOWN = 8;

const branchOf = (ref: string): string => ref.replace(/^refs\/heads\//, "");

/** Its newest work first, one row per thing it touched, at most `limit`. */
export function workOf(
  events: readonly GitEvent[],
  limit = WORK_SHOWN,
): WorkRow[] {
  const rows = new Map<string, WorkRow>();
  // Newest first: the page reads them oldest first.
  for (const e of [...events].sort((a, b) => b.at - a.at)) {
    const row = rowOf(e);
    if (row === null) continue;
    const key = `${row.kind}\u0000${row.href}`;
    const had = rows.get(key);
    rows.set(key, had === undefined ? row : { ...had, times: had.times + 1 });
  }
  return [...rows.values()].slice(0, limit);
}

/** How much of a comment a row quotes. */
const SAID_CHARS = 160;

/** A comment's first paragraph as one line, cut at a word; undefined for none. */
function saidOf(body: string | null): string | undefined {
  if (body === null) return undefined;
  const first = (body.trim().split(/\n\s*\n/)[0] ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (first === "") return undefined;
  if (first.length <= SAID_CHARS) return first;
  const cut = first.slice(0, SAID_CHARS);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), SAID_CHARS / 2))}…`;
}

function rowOf(e: GitEvent): WorkRow | null {
  const at = e.at;
  const repo = e.repo;
  if (e.type === "ref.updated") {
    // Only branches it moved: the land queue's refs, tags and deletions say nothing to a person.
    if (queueRef(e.ref) || !e.ref.startsWith("refs/heads/") || e.new === null)
      return null;
    const branch = branchOf(e.ref);
    return {
      kind: "Pushed",
      tone: "default",
      title: branch,
      href: commitsPath(repo, { ref: branch }),
      repo,
      times: 1,
      at,
    };
  }
  const href = e.pull ? pullPath(repo, e.number) : issuePath(repo, e.number);
  const on = (kind: string, tone: WorkRow["tone"] = "default"): WorkRow => ({
    kind,
    tone,
    title: e.title,
    href,
    repo,
    times: 1,
    at,
  });
  switch (e.type) {
    case "pull_request":
      if (e.action === "opened") return on("Opened");
      if (e.action === "closed")
        return e.merged === true ? on("Landed", "done") : on("Closed");
      if (e.action === "reopened") return on("Reopened");
      return null;
    case "pull_request_review":
      if (e.action !== "submitted") return null;
      return on(
        e.state === "APPROVED"
          ? "Approved"
          : e.state === "CHANGES_REQUESTED"
            ? "Asked for changes"
            : "Reviewed",
      );
    case "pull_request_review_comment":
    case "issue_comment": {
      if (e.action !== "created") return null;
      const said = saidOf(e.body);
      return said === undefined ? on("Commented") : { ...on("Said"), said };
    }
  }
}
