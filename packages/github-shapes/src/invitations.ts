// GitHub's repository invitation JSON (docs/api/repositories.md "Collaborators"), from the Tenant's
// invitation (apps/repo's Reach.Invitation) and the names a front resolved for it.
import { nodeId } from "./ids.ts";
import { repoNamedShape } from "./repos.ts";
import { iso } from "./time.ts";
import { simpleUser, type Account } from "./users.ts";

/** The parts of the Tenant's invitation the shape reads. */
export interface InvitationFacts {
  readonly inviteId: number;
  readonly role: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** What the shape needs besides the invitation: the repository's names, and the two people. */
export interface InvitationShaping {
  readonly origin: string;
  readonly repo: { readonly repoId: number; readonly name: string };
  readonly owner: Account;
  readonly cloneUrl: string;
  readonly invitee: Account;
  readonly inviter: Account;
  /** Now, to say whether it has expired. */
  readonly now: number;
}

export function invitationShape(s: InvitationShaping, v: InvitationFacts) {
  const repository = repoNamedShape(s.repo, s);
  return {
    id: v.inviteId,
    node_id: nodeId(
      "RepositoryInvitation",
      { id: s.repo.repoId, owner: s.owner.login, name: s.repo.name },
      v.inviteId,
    ),
    repository,
    invitee: simpleUser(s.origin, s.invitee),
    inviter: simpleUser(s.origin, s.inviter),
    // GitHub's names for a repository role are ours: read, triage, write, maintain, admin.
    permissions: v.role,
    created_at: iso(v.createdAt),
    expired: v.expiresAt <= s.now,
    url: s.origin + "/api/v3/user/repository_invitations/" + String(v.inviteId),
    html_url: repository.html_url + "/invitations",
  };
}
