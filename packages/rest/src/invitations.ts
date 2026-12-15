// A person's received repository invitations (docs/api/repositories.md "Collaborators"): GitHub's
// `GET /user/repository_invitations`, `PATCH` (accept) and `DELETE` (decline)
// `/user/repository_invitations/:invitation_id`. The person's home Tenant keeps what they've
// received; each invitation is held, accepted and declined at the inviting Tenant, which the wire
// id names (github-shapes invitationId), so accepting or declining is one call.

import {
  invitationRef,
  invitationShape,
} from "@githost/github-shapes/invitations";
import type { Account } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import {
  acceptInvitation,
  deleteInvitation,
  receivedInvitations,
  type Views,
} from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { cloneUrl, namesOf, notFound, signedIn } from "./names.ts";
import { cursorOf, keyOf, type Page, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listReceivedInvitations: 2,
  acceptReceivedInvitation: 1,
  declineReceivedInvitation: 1,
} as const;

/**
 * `GET /user/repository_invitations`: the caller's unexpired repository invitations, oldest first,
 * in the home Tenant's pages (up to 100; organization invitations are GitHub's other list). Calls:
 * the home's GET /views/invitations (1), the repositories' and people's names (1).
 */
export async function listReceivedInvitations(
  deps: Deps,
  q: PageQuery,
): Promise<Page<ReturnType<typeof invitationShape>>> {
  const viewer = signedIn(deps);
  const page = await receivedInvitations(
    deps.tenant,
    { tenantId: viewer.accountId },
    keyOf(q, "invitations") ?? null,
  );
  const repoInvitations = page.invitations.filter(
    (i): i is Views.ReceivedInvitation & { readonly repoId: number } =>
      i.kind === "repo" && i.repoId !== null,
  );
  const names = await namesOf(
    deps,
    repoInvitations.map((i) => i.repoId),
    [viewer.accountId, ...repoInvitations.map((i) => i.invitedBy)],
  );
  const person = (id: number): Account =>
    names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
  const now = Date.now();
  return {
    items: repoInvitations.flatMap((i) => {
      const d = names.repos.get(i.repoId);
      // A repository gone since: its invitation goes with it, at the next view item.
      if (d === undefined) return [];
      return [
        invitationShape(
          {
            origin: deps.origin,
            repo: { repoId: d.id, name: d.name },
            owner: { id: d.ownerId, login: d.owner, type: d.ownerType },
            cloneUrl: cloneUrl(deps.origin, d.owner, d.name),
            invitee: person(viewer.accountId),
            inviter: person(i.invitedBy),
            now,
          },
          i,
        ),
      ];
    }),
    next: page.cursor === null ? null : cursorOf("invitations", page.cursor),
  };
}

/**
 * The Tenant's refusal of someone else's invitation reads as GitHub's: there is none for you. A
 * refusal of the credential (an agent's own, or a fine-grained token) stays 403 with its reason, as
 * GitHub refuses a token that can't answer invitations: it's about the caller, not the invitation.
 */
async function asInvitee<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof HttpError && e.status === 403 && e.type !== "forbidden")
      throw notFound();
    throw e;
  }
}

/** The Tenant and invitation a wire id names, or 404. */
function refOf(id: number) {
  const ref = invitationRef(id);
  if (ref === undefined) throw notFound();
  return ref;
}

/**
 * `PATCH /user/repository_invitations/:invitation_id`: accept, as the invitee. 204. Calls: the
 * inviting Tenant's POST /reach/invitations/:inviteId/accept (1).
 */
export async function acceptReceivedInvitation(
  deps: Deps,
  id: number,
): Promise<void> {
  signedIn(deps);
  const ref = refOf(id);
  await asInvitee(() =>
    acceptInvitation(deps.tenant, { tenantId: ref.tenantId }, ref.inviteId),
  );
}

/**
 * `DELETE /user/repository_invitations/:invitation_id`: decline, as the invitee. 204. Calls: the
 * inviting Tenant's DELETE /reach/invitations/:inviteId (1).
 */
export async function declineReceivedInvitation(
  deps: Deps,
  id: number,
): Promise<void> {
  signedIn(deps);
  const ref = refOf(id);
  await asInvitee(() =>
    deleteInvitation(deps.tenant, { tenantId: ref.tenantId }, ref.inviteId),
  );
}
