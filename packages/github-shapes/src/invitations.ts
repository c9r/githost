// GitHub's repository invitation JSON (docs/api/repositories.md "Collaborators"), from the Tenant's
// invitation (apps/repo's Reach.Invitation) and the names a front resolved for it.
import { nodeId } from "./ids.ts";
import { repoNamedShape } from "./repos.ts";
import { iso } from "./time.ts";
import { simpleUser, type Account } from "./users.ts";

/**
 * An invitation's id on the wire. The Tenant numbers its invitations itself, so GitHub's one number
 * carries both: the inviting Tenant's id (an account's, below 2^31) times 2^22, plus the
 * invitation's (below 2^22, about four million an owner), inside 2^53. The invitee's PATCH and
 * DELETE /user/repository_invitations/:id go straight to that Tenant with it.
 */
const TENANT_SHIFT = 2 ** 22;
const TENANT_LIMIT = 2 ** 31;

export function invitationId(tenantId: number, inviteId: number): number {
  if (
    !Number.isSafeInteger(tenantId) ||
    tenantId < 1 ||
    tenantId >= TENANT_LIMIT ||
    !Number.isSafeInteger(inviteId) ||
    inviteId < 1 ||
    inviteId >= TENANT_SHIFT
  )
    throw new RangeError(
      "invitation " +
        String(inviteId) +
        " at " +
        String(tenantId) +
        " has no wire id",
    );
  return tenantId * TENANT_SHIFT + inviteId;
}

/** The Tenant and its invitation a wire id names; undefined for a number no invitation has. */
export function invitationRef(
  id: number,
): { readonly tenantId: number; readonly inviteId: number } | undefined {
  if (!Number.isSafeInteger(id) || id < 1) return undefined;
  const tenantId = Math.floor(id / TENANT_SHIFT);
  const inviteId = id % TENANT_SHIFT;
  return tenantId < 1 || tenantId >= TENANT_LIMIT || inviteId < 1
    ? undefined
    : { tenantId, inviteId };
}

/** The parts of the Tenant's invitation the shape reads. */
export interface InvitationFacts {
  /** The inviting Tenant: the repository owner's. */
  readonly tenantId: number;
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
  const id = invitationId(v.tenantId, v.inviteId);
  return {
    id,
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
    url: s.origin + "/api/v3/user/repository_invitations/" + String(id),
    html_url: repository.html_url + "/invitations",
  };
}

/**
 * GitHub's organization invitation (`GET /orgs/:org/invitations`): `role` `admin` for an owner's,
 * `direct_member` for a member's, and ours, `expires_at`. Invitations go to accounts here, never to
 * an email address, so `email` is null and `login` the invitee's.
 */
export function orgInvitationShape(
  origin: string,
  org: { readonly id: number; readonly login: string },
  v: InvitationFacts,
  invitee: Account,
  inviter: Account,
) {
  const id = invitationId(v.tenantId, v.inviteId);
  const api =
    origin +
    "/api/v3/orgs/" +
    encodeURIComponent(org.login) +
    "/invitations/" +
    String(id);
  return {
    id,
    node_id: btoa("OI_" + String(id)).replace(/=+$/, ""),
    login: invitee.login,
    email: null,
    role: v.role === "owner" ? "admin" : "direct_member",
    created_at: iso(v.createdAt),
    failed_at: null,
    failed_reason: null,
    inviter: simpleUser(origin, inviter),
    team_count: 0,
    invitation_teams_url: api + "/teams",
    invitation_source: "member",
    // Ours.
    expires_at: iso(v.expiresAt),
  };
}
