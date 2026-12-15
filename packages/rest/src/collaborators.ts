// Collaborators (docs/api/repositories.md "Collaborators"): `PUT /repos/:owner/:repo/collaborators/
// :username`. The owner's Tenant holds the repository's grants and invitations, and decides who
// may give them; rest resolves the names. As GitHub's: a person is invited (201 with the
// invitation) and becomes a collaborator on accepting; an owned agent is granted at once (204),
// since agents accept nothing.

import { isAgentId } from "@githost/directory/read";
import { invitationShape } from "@githost/github-shapes/invitations";
import type { Account } from "@githost/github-shapes/users";
import { createInvitation, putAccess, type Reach } from "@githost/repo/tenant";
import { invalid, oneOf, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { cloneUrl, namesOf, signedIn, writeNames } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  putCollaborator: 3,
} as const;

export type { Body } from "./body.ts";

/** GitHub's `permission` names, as the Tenant's roles. */
const ROLES = {
  pull: "read",
  read: "read",
  triage: "triage",
  push: "write",
  write: "write",
  maintain: "maintain",
  admin: "admin",
} as const satisfies Record<string, Reach.Role>;

const PERMISSIONS = Object.keys(ROLES) as (keyof typeof ROLES)[];

/**
 * `PUT /repos/:owner/:repo/collaborators/:username {permission?}` (push by default): an invitation
 * for a person, answered as GitHub's repository invitation; undefined (204) for an agent, granted
 * at once. Calls: the repository and the login in one directory batch (1), the Tenant (1), and for
 * an invitation the inviter's name (1).
 */
export async function putCollaborator(
  deps: Deps,
  owner: string,
  name: string,
  username: string,
  b: Body,
) {
  const viewer = signedIn(deps);
  const role = ROLES[oneOf(b, "permission", PERMISSIONS) ?? "push"];
  const found = await writeNames(deps, owner, name, [username]);
  const d = found.repo;
  // A repository's Tenant is its owner's; an agent's own repositories aren't reached this way yet.
  if (isAgentId(d.ownerId))
    throw invalid("an agent's repositories take no collaborators yet");
  const tenant = { tenantId: d.ownerId };
  const inviteeId = found.ids.get(username.toLowerCase()) ?? 0;
  if (isAgentId(inviteeId)) {
    await putAccess(deps.tenant, tenant, d.id, inviteeId, {
      role,
      refs: null,
      paths: null,
    });
    return undefined;
  }
  const invitation = await createInvitation(deps.tenant, tenant, {
    kind: "repo",
    repoId: d.id,
    inviteeId,
    role,
  });
  const names = await namesOf(deps, [], [viewer.accountId, inviteeId]);
  const person = (id: number): Account =>
    names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
  return invitationShape(
    {
      origin: deps.origin,
      repo: { repoId: d.id, name: d.name },
      owner: { id: d.ownerId, login: d.owner, type: d.ownerType },
      cloneUrl: cloneUrl(deps.origin, d.owner, d.name),
      invitee: person(inviteeId),
      inviter: person(viewer.accountId),
      now: invitation.createdAt,
    },
    { ...invitation, tenantId: d.ownerId },
  );
}
