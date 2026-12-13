// What arrives on the search queue, in either of two shapes:
//   {repo, kind?}: our own follow-ups (the commit walk, reindex, a Repo DO asking for its index);
//   a platform RepoEvent (projects/platform/MODEL.md §5) that the events router forwards
//   (src/events/queue.ts): a push to the default branch, or a created repository.
// Either asks to index the repository's current state. A message only says which repository and
// which kind of work. Issue and pull request events, and the kinds "issues" and "deleted" that
// earlier releases queued, are acknowledged and dropped: issue text is indexed by the Repo DO's
// triggers, and a deleted repository's index went with its Repo DO's wipe.
import { handleOf } from "./names";

export interface IndexMessage {
  repo: string;
  /** Absent: index code, then walk commits. "commits": continue the walk. (Earlier releases' "issues" and "deleted" are dropped.) */
  kind?: "commits" | "issues" | "deleted";
  /** When the push or creation happened (ms). */
  at?: number;
}

export interface PushEnvelope {
  type: string;
  action?: string | null;
  at?: string;
  repo: { full_name: string };
  payload?: {
    ref?: string;
    after?: string;
    default_branch?: string | null;
    deleted?: boolean;
  };
}

export type SearchMessage = IndexMessage | PushEnvelope;

/** The work a message asks for, or null for one to acknowledge and drop. */
export function work(body: unknown): IndexMessage | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.repo === "string")
    return b.kind === "issues" || b.kind === "deleted"
      ? null
      : (body as IndexMessage);
  const r = b.repo;
  const full =
    typeof r === "object" && r !== null && "full_name" in r
      ? r.full_name
      : undefined;
  if (typeof b.type !== "string" || typeof full !== "string") return null;
  const ev = body as PushEnvelope;
  const repo = handleOf(full);
  // An unreadable time is no time (the queue's delay then counts from now).
  const at = typeof ev.at === "string" ? Date.parse(ev.at) : NaN;
  const msg: IndexMessage = Number.isNaN(at) ? { repo } : { repo, at };
  if (ev.type === "repository") return ev.action === "created" ? msg : null;
  if (ev.type !== "push") return null;
  const ref = ev.payload?.ref;
  if (typeof ref !== "string" || !ref.startsWith("refs/heads/")) return null;
  // Deleting a branch never moves the default branch's tip.
  if (
    ev.payload?.deleted === true ||
    (typeof ev.payload?.after === "string" && /^0{40}$/.test(ev.payload.after))
  )
    return null;
  const def = ev.payload?.default_branch;
  if (
    typeof def === "string" &&
    def !== "" &&
    ref !== (def.startsWith("refs/") ? def : `refs/heads/${def}`)
  )
    return null;
  return msg;
}

/** The repository a message asks to index, or null for one to drop. */
export function target(body: unknown): string | null {
  return work(body)?.repo ?? null;
}
