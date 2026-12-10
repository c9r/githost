// What arrives on the search queue, in either of two shapes:
//   {repo}: our own enqueue after a push or merge that moved the default branch;
//   a platform RepoEvent (projects/platform/MODEL.md §5) of type "push", which the events
//   router forwards for every refs/heads/* update, merges included.
// Either way the consumer indexes the repository's current default-branch tip, so a message only
// needs to say which repository, and whether it can matter.
import { OWNER } from "./query";

export interface IndexMessage {
  repo: string;
}

export interface PushEnvelope {
  type: string;
  repo: { full_name: string };
  payload?: { ref?: string; after?: string; default_branch?: string };
}

export type SearchMessage = IndexMessage | PushEnvelope;

/** The repository a message asks to index, or null for one to acknowledge and drop. */
export function target(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (typeof b.repo === "string") return b.repo;
  const ev = body as PushEnvelope;
  if (ev.type !== "push" || typeof ev.repo?.full_name !== "string") return null;
  const ref = ev.payload?.ref;
  if (typeof ref !== "string" || !ref.startsWith("refs/heads/")) return null;
  // Deleting a branch never moves the default branch's tip.
  if (ev.payload?.after && /^0{40}$/.test(ev.payload.after)) return null;
  const def = ev.payload?.default_branch;
  if (typeof def === "string" && def && ref !== (def.startsWith("refs/") ? def : `refs/heads/${def}`)) return null;
  // Today's repositories are named without their owner (all belong to `acceptance`).
  const full = ev.repo.full_name;
  const slash = full.indexOf("/");
  return slash >= 0 && full.slice(0, slash).toLowerCase() === OWNER ? full.slice(slash + 1) : full;
}
