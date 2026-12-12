// What arrives on the search queue, in either of two shapes:
//   {repo, kind?}: our own follow-ups (the commit walk, reindex, a Repo DO asking for its index);
//   a platform RepoEvent (projects/platform/MODEL.md §5) that the events router forwards
//   (src/events/queue.ts): a push to the default branch, or a created repository.
// Either asks to index the repository's current state. A message only says which repository and
// which kind of work; a deleted repository's event drops its rows from the Search DO (repository
// search, until S2). Issue and pull request events, and the kind "issues" that earlier releases
// queued, are acknowledged and dropped: issue text is indexed by the Repo DO's triggers.
import { handleOf } from "./names";

export interface IndexMessage {
  repo: string;
  /** Absent: index code, then walk commits. "commits": continue the walk. "deleted": drop the Search DO's rows. (Earlier releases' "issues" is dropped.) */
  kind?: "commits" | "issues" | "deleted";
  /** When the push or creation happened (ms). */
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
  if (typeof b.repo === "string") return b.kind === "issues" ? null : (body as IndexMessage);
  const ev = body as PushEnvelope;
  if (typeof ev.type !== "string" || typeof ev.repo?.full_name !== "string") return null;
  const repo = handleOf(ev.repo.full_name);
  const at = ev.at ? Date.parse(ev.at) || undefined : undefined;
  if (ev.type === "repository") return ev.action === "created" ? { repo, at } : ev.action === "deleted" ? { repo, kind: "deleted" } : null;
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

