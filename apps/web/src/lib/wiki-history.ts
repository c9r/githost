// A wiki's edits (design w4-w6; program#395): each is one commit to the wiki. Who made it, the days
// a list is grouped by, and the versions a compare address names.
import type { Commit } from "./api.ts";
import { dayOf } from "./format.ts";

export interface Editor {
  name: string;
  kind: "agent" | "user" | undefined;
}

/** Who made an edit: whoever pushed it, else the commit's author. */
export function editorOf(commit: Commit): Editor {
  const pusher = commit.provenance?.pushed_by ?? undefined;
  return {
    name: pusher?.login ?? commit.pushedBy?.agent ?? commit.author.name,
    kind:
      pusher === undefined
        ? undefined
        : pusher.kind === "agent"
          ? "agent"
          : "user",
  };
}

const OID = /^[0-9a-f]{40}$/;
/** A whole commit id: what a version's address, and the forms about versions, carry. */
export const isOid = (s: unknown): s is string =>
  typeof s === "string" && OID.test(s);

/** What `_compare/<arg>` names: one edit, or two versions as `older...newer`; null for neither. */
export function versionsOf(
  arg: string,
): { edit: string } | { from: string; to: string } | null {
  if (OID.test(arg)) return { edit: arg };
  const [from, to, ...rest] = arg.split("...");
  return isOid(from) && isOid(to) && rest.length === 0 ? { from, to } : null;
}

/** Edits in the order given, in runs of the same day in the reader's zone. */
export function byDay(
  commits: readonly Commit[],
): { day: string; commits: Commit[] }[] {
  const days: { day: string; commits: Commit[] }[] = [];
  for (const c of commits) {
    const day = dayOf(c.committer.at);
    const last = days.at(-1);
    if (last?.day === day) last.commits.push(c);
    else days.push({ day, commits: [c] });
  }
  return days;
}
