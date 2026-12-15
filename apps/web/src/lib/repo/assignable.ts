// Who an issue or pull request in a repository may be assigned to, on repo's merged reads
// (GET /reads/assignable): anyone its Tenant ranks write or above, and the owning org's members who
// read it, named by the directory, by login. People as their login; an owned agent as a Bot named
// `owner/name`, acting for its owner. A stranger assigns no one, so asks nothing.
//
// Bounds, in subrequests: 1 (the merged reads' root; the directory and the Tenant are its own), or
// 0 for a stranger.

import { HttpError } from "@githost/lib/http-error";
import * as ReadsClient from "@githost/repo/reads";
import type { Assignable } from "@githost/directory/read";
import type { User } from "../collab";
import type { Services } from "../services/request";

/** The most a picker lists: repo's own limit. */
export const ASSIGNABLE_LISTED = 100;

/** Who may be assigned, and whether the Tenant stopped at its bound with some left out. */
export interface AssignablePeople {
  readonly items: User[];
  readonly more: boolean;
}

/** An assignable account as the pages' User. */
export function assigneeOf(a: Assignable): User {
  if (a.type !== "Bot") return { login: a.login, type: a.type };
  const owner = a.login.split("/")[0] ?? a.login;
  return {
    login: a.login,
    type: "Bot",
    agent_owner: { login: owner, type: null },
  };
}

/**
 * Who may be assigned in `fullName` (`owner/name`) whose login starts with `q`; none for a stranger.
 * A refusal (403, 404: the reads didn't find the repository for this viewer) is no one to offer,
 * never the page's own not-found: the page has already read the repository.
 */
export async function assignable(
  s: Services,
  signedIn: boolean,
  fullName: string,
  q: string,
): Promise<AssignablePeople> {
  const [owner, name] = fullName.split("/");
  if (!signedIn || owner === undefined || name === undefined)
    return { items: [], more: false };
  const answer = await s
    .withSeal(async (on) => {
      const { reads } = await s.rest(on);
      s.budget.spend("repo reads assignable");
      return ReadsClient.assignable(reads, {
        owner,
        name,
        q,
        limit: ASSIGNABLE_LISTED,
      });
    })
    .catch((e: unknown) => {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404))
        return { assignees: [], more: false };
      throw e;
    });
  return { items: answer.assignees.map(assigneeOf), more: answer.more };
}
