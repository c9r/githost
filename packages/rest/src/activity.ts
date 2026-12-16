// A repository's activity (docs/api/repositories.md "Activity"): GitHub's `GET /repos/:owner/:repo/
// activity`, the Repo's ref log as GitHub's repository activities. Who moved which ref, from what to
// what, when, in order: the attributed record people and the battery read. The Repo decides who may
// read it (contents:read), so its not-found covers a repository the caller can't see.

import { repoByName } from "@githost/directory/read";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { logAfter, logBefore } from "@githost/repo/refs-client";
import type * as Repo from "@githost/repo/repo";
import { invalid } from "./body.ts";
import type { Deps } from "./deps.ts";
import { namesOf, notFound } from "./names.ts";
import {
  cursorOf,
  idKeyOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listActivity: 3,
} as const;

/** GitHub's activity_type for one ref update. */
function activityType(u: Repo.RefUpdate): string {
  if (u.old !== null && /^0+$/.test(u.old)) return "branch_creation";
  if (u.new !== null && /^0+$/.test(u.new)) return "branch_deletion";
  if (u.reason === "merge") return "pr_merge";
  if (u.reason === "queue") return "merge_queue_merge";
  return u.replaced ? "force_push" : "push";
}

function activityShape(
  origin: string,
  people: (id: number) => Account,
  u: Repo.RefUpdate,
) {
  return {
    id: u.seq,
    // null for what a later force push or deletion took back, to a reader who can't write.
    before: u.old,
    after: u.new,
    ref: u.ref,
    timestamp: new Date(u.at).toISOString(),
    activity_type: activityType(u),
    actor: u.by === null ? null : simpleUser(origin, people(u.by.accountId)),
    // githost's own: why it moved, as the ref log says (a protection bypass is "bypass"). GitHub's
    // activities have no such field, and activity_type stays its enum.
    reason: u.reason,
  };
}

/** What the list takes besides its page: GitHub's `direction` and `ref`. */
export interface ActivityFilter {
  /** "desc" (newest first, GitHub's default) or "asc". */
  readonly direction?: string | undefined;
  /** A full ref (`refs/heads/main`) or a branch's short name. */
  readonly ref?: string | undefined;
}

/**
 * `GET /repos/:owner/:repo/activity?direction=&ref=&per_page=`: the ref log as GitHub's activities,
 * a page at a time with Link's next. `ref` filters newest-first pages only (the Repo's log reads
 * one ref's history backwards). Calls: directory repoByName (1), the Repo's GET /log (1), the
 * actors' names (1).
 */
export async function listActivity(
  deps: Deps,
  owner: string,
  name: string,
  f: ActivityFilter,
  q: PageQuery,
): Promise<Page<ReturnType<typeof activityShape>>> {
  const direction = f.direction ?? "desc";
  if (direction !== "asc" && direction !== "desc")
    throw invalid("direction must be asc or desc");
  const ref =
    f.ref === undefined || f.ref === ""
      ? undefined
      : f.ref.startsWith("refs/")
        ? f.ref
        : "refs/heads/" + f.ref;
  if (ref !== undefined && direction === "asc")
    throw invalid("ref filters direction=desc only");
  const { limit, skip } = spanOf(q);
  const key = idKeyOf(q);
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const page =
    direction === "asc"
      ? await logAfter(deps.collab, d.id, { after: key, limit, skip })
      : await logBefore(deps.collab, d.id, {
          before: key === 0 ? undefined : key,
          limit,
          skip,
          ref,
        });
  const names = await namesOf(
    deps,
    [],
    page.items.flatMap((u) =>
      u.by === null
        ? []
        : u.by.ownerId === null
          ? [u.by.accountId]
          : [u.by.accountId, u.by.ownerId],
    ),
  );
  const people = (id: number): Account =>
    names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
  const next = page.next === null ? NaN : Number(page.next);
  return {
    items: page.items.map((u) => activityShape(deps.origin, people, u)),
    next: Number.isSafeInteger(next) ? cursorOf("id", next) : null,
  };
}
