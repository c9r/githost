// A person's received repository invitations (docs/api/repositories.md "Collaborators"): GitHub's
// `GET /user/repository_invitations`, `PATCH` (accept) and `DELETE` (decline)
// `/user/repository_invitations/:invitation_id`. The person's home Tenant keeps what they've
// received; each invitation is held, accepted and declined at the inviting Tenant, which the wire
// id names (github-shapes invitationId), so accepting or declining is one call.

import {
  accountsByIdsQuery,
  accountsByLoginsQuery,
  batch,
  isAgentId,
  repoByName,
} from "@githost/directory/read";
import {
  invitationRef,
  invitationShape,
  orgInvitationShape,
} from "@githost/github-shapes/invitations";
import { orgMembershipShape } from "@githost/github-shapes/orgs";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import {
  acceptInvitation,
  deleteInvitation,
  invitations,
  membersWhich,
  receivedInvitations,
  viewSources,
  type Views,
} from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { cloneUrl, namesOf, notFound, orgNamed, signedIn } from "./names.ts";
import {
  cursorOf,
  emptyPage,
  idKeyOf,
  keyOf,
  limitOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listReceivedInvitations: 2,
  acceptReceivedInvitation: 1,
  declineReceivedInvitation: 1,
  repoInvitations: 3,
  cancelRepoInvitation: 2,
  orgInvitations: 3,
  cancelOrgInvitation: 2,
  userMemberships: 3,
  userMembership: 4,
  answerMembership: 3,
} as const;

/**
 * `GET /user/repository_invitations`: the caller's unexpired repository invitations, oldest first,
 * in the home Tenant's pages (up to 100; organization invitations are GitHub's other list). Calls:
 * the home's GET /views/invitations (1), the repositories' and people's names (1).
 */
export async function listReceivedInvitations(
  deps: Deps,
  q: PageQuery,
  agent: { readonly accountId: number; readonly ownerId: number } | null = null,
): Promise<Page<ReturnType<typeof invitationShape>>> {
  const viewer = signedIn(deps);
  // The home Tenant cuts the pages, so there's no counting to one by its number: refused.
  limitOf(q);
  // An agent's are at its home, its owner's Tenant, which shows them to whoever answers for it; a
  // person's own list holds their agents' too, each with its invitee.
  const page = await receivedInvitations(
    deps.tenant,
    { tenantId: agent?.ownerId ?? viewer.accountId },
    keyOf(q, "invitations") ?? null,
    agent === null ? null : agent.accountId,
  );
  const repoInvitations = page.invitations.filter(
    (i): i is Views.ReceivedInvitation & { readonly repoId: number } =>
      i.kind === "repo" && i.repoId !== null,
  );
  const names = await namesOf(
    deps,
    repoInvitations.map((i) => i.repoId),
    repoInvitations.flatMap((i) => [i.inviteeId, i.invitedBy]),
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
            invitee: person(i.inviteeId),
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

// ---- a repository's and an organization's open invitations, as their admins see them ----

/**
 * `GET /repos/:owner/:repo/invitations`: the repository's open invitations, oldest first (the
 * Tenant's first 100), for its admins; anyone else, an invitee too, is answered 404, as for a
 * repository that isn't (the Tenant says whether the caller `administers` it). Calls: directory repoByName (1), the owner's Tenant's
 * GET /reach/invitations (1), the people's names (1).
 */
export async function repoInvitations(
  deps: Deps,
  owner: string,
  name: string,
): Promise<Page<ReturnType<typeof invitationShape>>> {
  signedIn(deps);
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined || isAgentId(d.ownerId)) throw notFound();
  const answer = await invitations(
    deps.tenant,
    { tenantId: d.ownerId },
    { kind: "repo", repoId: d.id },
  );
  // The repository's list is its admins' (docs/api/v3.md, `members:admin`): to anyone else, an
  // invitee too (theirs is at /user/repository_invitations), it isn't there, as a name that isn't.
  if (!answer.administers) throw notFound();
  const open = answer.invitations.filter((i) => i.repoId === d.id);
  const names = await namesOf(
    deps,
    [],
    open.flatMap((i) => [i.inviteeId, i.invitedBy]),
  );
  const person = (id: number): Account =>
    names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
  const now = Date.now();
  return {
    items: open.map((i) =>
      invitationShape(
        {
          origin: deps.origin,
          repo: { repoId: d.id, name: d.name },
          owner: { id: d.ownerId, login: d.owner, type: d.ownerType },
          cloneUrl: cloneUrl(deps.origin, d.owner, d.name),
          invitee: person(i.inviteeId),
          inviter: person(i.invitedBy),
          now,
        },
        { ...i, tenantId: d.ownerId },
      ),
    ),
    next: null,
  };
}

/**
 * `DELETE /repos/:owner/:repo/invitations/:invitation_id`: withdrawn, by the repository's admins (the
 * Tenant decides). 404 for an id that isn't this repository's owner's. Calls: directory repoByName
 * (1), the Tenant's DELETE /reach/invitations/:inviteId (1).
 */
export async function cancelRepoInvitation(
  deps: Deps,
  owner: string,
  name: string,
  id: number,
): Promise<void> {
  signedIn(deps);
  const ref = refOf(id);
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined || d.ownerId !== ref.tenantId) throw notFound();
  await deleteInvitation(deps.tenant, { tenantId: ref.tenantId }, ref.inviteId);
}

/**
 * `GET /orgs/:org/invitations`: the org's open invitations to join it, oldest first (the Tenant's
 * first 100), for its owners (the Tenant answers others with only their own; outside, 404).
 * Calls: directory accountByLogin (1), the Tenant's GET /reach/invitations (1), the names (1).
 */
export async function orgInvitations(
  deps: Deps,
  orgLogin: string,
): Promise<Page<ReturnType<typeof orgInvitationShape>>> {
  signedIn(deps);
  const org = await orgNamed(deps, orgLogin);
  const answer = await invitations(
    deps.tenant,
    { tenantId: org.id },
    { kind: "org" },
  );
  const open = answer.invitations.filter((i) => i.kind === "org");
  const names = await namesOf(
    deps,
    [],
    open.flatMap((i) => [i.inviteeId, i.invitedBy]),
  );
  const person = (id: number): Account =>
    names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
  return {
    items: open.map((i) =>
      orgInvitationShape(
        deps.origin,
        org,
        { ...i, tenantId: org.id },
        person(i.inviteeId),
        person(i.invitedBy),
      ),
    ),
    next: null,
  };
}

/**
 * `DELETE /orgs/:org/invitations/:invitation_id`: withdrawn, by its owners (the Tenant decides).
 * 404 for an id that isn't the org's. Calls: directory accountByLogin (1), the Tenant's DELETE (1).
 */
export async function cancelOrgInvitation(
  deps: Deps,
  orgLogin: string,
  id: number,
): Promise<void> {
  signedIn(deps);
  const ref = refOf(id);
  const org = await orgNamed(deps, orgLogin);
  if (org.id !== ref.tenantId) throw notFound();
  await deleteInvitation(deps.tenant, { tenantId: org.id }, ref.inviteId);
}

// ---- the caller's own org memberships: active, and pending invitations to accept ----

/** GitHub's membership for the caller, pending (with ours, its `inviter`) or active. */
function membershipOf(
  deps: Deps,
  org: Account,
  user: Account,
  m:
    | { readonly state: "active"; readonly role: "owner" | "member" }
    | {
        readonly state: "pending";
        readonly role: "owner" | "member";
        readonly inviter: Account;
      },
) {
  const shape = orgMembershipShape(deps.origin, org, user, m.role);
  return m.state === "active"
    ? shape
    : {
        ...shape,
        state: "pending",
        inviter: simpleUser(deps.origin, m.inviter),
      };
}

/** The caller's received org invitations (their home's view, its first 100). */
async function pendingOf(deps: Deps, viewerId: number) {
  const page = await receivedInvitations(deps.tenant, { tenantId: viewerId });
  return page.invitations.filter(
    (i) => i.kind === "org" && i.inviteeId === viewerId,
  );
}

const memberRole = (role: string): "owner" | "member" =>
  role === "owner" ? "owner" : "member";

/**
 * `GET /user/memberships/orgs?state=active|pending`: the caller's pending invitations (their
 * home's first 100) then their memberships (the orgs their home reads from as a member, a page by id). An
 * agent has no home of its own here, and no memberships listed. Calls: the home's
 * GET /views/invitations and GET /views/sources (2), the names (1).
 */
export async function userMemberships(
  deps: Deps,
  state: "active" | "pending" | undefined,
  q: PageQuery,
): Promise<Page<ReturnType<typeof membershipOf>>> {
  const viewer = signedIn(deps);
  if (isAgentId(viewer.accountId)) return emptyPage();
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  const [pending, sources] = await Promise.all([
    state === "active" || after > 0 || skip > 0
      ? []
      : pendingOf(deps, viewer.accountId),
    state === "pending"
      ? []
      : viewSources(deps.tenant, { tenantId: viewer.accountId }).then(
          (v) => v.sources,
        ),
  ]);
  // Only those it's a member of: a repository's collaborator (no member role) isn't one, as on GitHub
  // and as GET /user/orgs and the single read answer.
  const member = sources.filter((s) => s.role !== null);
  const ids = member
    .map((s) => s.sourceId)
    .filter((id) => id > after)
    .sort((a, b) => a - b);
  const page = ids.slice(skip, skip + limit);
  const roles = new Map(member.map((s) => [s.sourceId, s.role]));
  const names = await namesOf(
    deps,
    [],
    [
      viewer.accountId,
      ...page,
      ...pending.flatMap((i) => [i.tenantId, i.invitedBy]),
    ],
  );
  const account = (id: number): Account =>
    names.accounts.get(id) ?? { id, login: "ghost", type: "User" };
  const user = account(viewer.accountId);
  const items: ReturnType<typeof membershipOf>[] = [];
  for (const i of pending)
    items.push(
      membershipOf(deps, account(i.tenantId), user, {
        state: "pending",
        role: memberRole(i.role),
        inviter: account(i.invitedBy),
      }),
    );
  for (const id of page) {
    const org = names.accounts.get(id);
    if (org?.type === "Organization")
      items.push(
        membershipOf(deps, org, user, {
          state: "active",
          role: memberRole(roles.get(id) ?? "member"),
        }),
      );
  }
  const last = page.at(-1);
  return {
    items,
    next:
      ids.length > skip + limit && last !== undefined
        ? cursorOf("id", last)
        : null,
  };
}

/**
 * The org and the caller, in one directory batch (1), and whether the caller is its member: the
 * org's Tenant's membersWhich, whose 404 for someone outside is no membership (1).
 */
async function orgAndViewer(deps: Deps, orgLogin: string) {
  const viewer = signedIn(deps);
  const [orgs, viewers] = await batch(deps.directory, [
    accountsByLoginsQuery([orgLogin]),
    accountsByIdsQuery([viewer.accountId]),
  ] as const);
  const o = orgs[0];
  if (o === undefined || o.type !== "Organization") throw notFound();
  const v = viewers[0];
  const org: Account = { id: o.id, login: o.login, type: "Organization" };
  const user: Account =
    v === undefined
      ? { id: viewer.accountId, login: "ghost", type: "User" }
      : { id: v.id, login: v.login, type: "User" };
  return { viewer, org, user };
}

/**
 * `GET /user/memberships/orgs/:org`: the caller's membership, active, or pending while they have
 * an invitation to accept; 404 for neither. Calls: orgAndViewer (1), the org's membersWhich (1),
 * and for someone not a member their home's received invitations (1) and the inviter's name (1).
 */
export async function userMembership(deps: Deps, orgLogin: string) {
  const { viewer, org, user } = await orgAndViewer(deps, orgLogin);
  let role: "owner" | "member" | null = null;
  try {
    const which = await membersWhich(
      deps.tenant,
      { tenantId: org.id },
      { ids: [viewer.accountId] },
    );
    role = which.owners.includes(viewer.accountId)
      ? "owner"
      : which.members.includes(viewer.accountId)
        ? "member"
        : null;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 404) throw e;
  }
  if (role !== null)
    return membershipOf(deps, org, user, { state: "active", role });
  const invitation = (await pendingOf(deps, viewer.accountId)).find(
    (i) => i.tenantId === org.id,
  );
  if (invitation === undefined) throw notFound();
  const names = await namesOf(deps, [], [invitation.invitedBy]);
  return membershipOf(deps, org, user, {
    state: "pending",
    role: memberRole(invitation.role),
    inviter: names.accounts.get(invitation.invitedBy) ?? {
      id: invitation.invitedBy,
      login: "ghost",
      type: "User",
    },
  });
}

/**
 * `PATCH /user/memberships/orgs/:org {state: "active"}` (accept) and `DELETE` (decline, ours): the
 * caller's own pending invitation to the org, at the org's Tenant; 404 for none. Accepting answers
 * the membership, now active. Calls: orgAndViewer (1), the home's received invitations (1), the
 * org's accept or decline (1).
 */
export async function answerMembership(
  deps: Deps,
  orgLogin: string,
  accept: boolean,
) {
  const { viewer, org, user } = await orgAndViewer(deps, orgLogin);
  const invitation = (await pendingOf(deps, viewer.accountId)).find(
    (i) => i.tenantId === org.id,
  );
  if (invitation === undefined) throw notFound();
  if (!accept) {
    await asInvitee(() =>
      deleteInvitation(deps.tenant, { tenantId: org.id }, invitation.inviteId),
    );
    return undefined;
  }
  const member = await asInvitee(() =>
    acceptInvitation(deps.tenant, { tenantId: org.id }, invitation.inviteId),
  );
  return membershipOf(deps, org, user, {
    state: "active",
    role: memberRole(member?.role ?? invitation.role),
  });
}
