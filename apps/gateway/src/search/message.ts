// What arrives on the search queue, in either of two shapes:
//   {repo, kind?}: our own follow-ups (the commit walk, an issue walk's next page, reindex);
//   a platform RepoEvent (projects/platform/MODEL.md §5) that the events router forwards
//   (src/events/queue.ts): a push to the default branch, a created repository, or an issue /
//   pull request event (SEARCH_EVENT_TYPES).
// A push or creation asks to index the repository's current state; an issue event asks to
// walk its changed issues. A message only says which repository and which kind of work.
import { SEARCH_EVENT_TYPES } from "../issues/search";
import { OWNER } from "./query";

export interface IndexMessage {
  repo: string;
  /** Absent: index code and the repository row, then walk commits. "commits": continue the walk. "issues": index changed issues and pull requests. */
  kind?: "commits" | "issues";
  /** With kind "issues": rebuild every document (a reindex), not only what changed. */
  full?: boolean;
  /** When the push or creation happened (ms), for the repository's pushed_at/created_at. */
  at?: number;
}

export interface PushEnvelope {
  type: string;
  action?: string | null;
  at?: string;
  repo: { full_name: string };
  payload?: { ref?: string; after?: string; default_branch?: string | null; deleted?: boolean };
}

export type SearchMessage = IndexMessage | PushEnvelope;

/** The work a message asks for, or null for one to acknowledge and drop. */
export function work(body: unknown): IndexMessage | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (typeof b.repo === "string") return body as IndexMessage;
  const ev = body as PushEnvelope;
  if (typeof ev.type !== "string" || typeof ev.repo?.full_name !== "string") return null;
  const repo = handleOf(ev.repo.full_name);
  const at = ev.at ? Date.parse(ev.at) || undefined : undefined;
  if (SEARCH_EVENT_TYPES.includes(ev.type)) return { repo, kind: "issues" };
  if (ev.type === "repository") return ev.action === "created" ? { repo, at } : null;
  if (ev.type !== "push") return null;
  const ref = ev.payload?.ref;
  if (typeof ref !== "string" || !ref.startsWith("refs/heads/")) return null;
  // Deleting a branch never moves the default branch's tip.
  if (ev.payload?.deleted || (ev.payload?.after && /^0{40}$/.test(ev.payload.after))) return null;
  const def = ev.payload?.default_branch;
  if (typeof def === "string" && def && ref !== (def.startsWith("refs/") ? def : `refs/heads/${def}`)) return null;
  return { repo, at };
}

/** The repository a message asks to index, or null for one to drop. */
export function target(body: unknown): string | null {
  return work(body)?.repo ?? null;
}

/** Today's repository handles: `<name>` for acceptance's, `owner/name` otherwise. */
function handleOf(full: string): string {
  const slash = full.indexOf("/");
  return slash >= 0 && full.slice(0, slash).toLowerCase() === OWNER ? full.slice(slash + 1) : full;
}
