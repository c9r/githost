// Invitations as the invitee (or their agent's person owner) reads and answers them, on the
// inviting org's Tenant, or the Tenant of the repository's owner, with the viewer's seal: the Tenant
// shows a person their own invitations and their agents', each with who invited; accept joins,
// decline withdraws it. Names come from the directory.
//
// Bounds, in subrequests: invitationsTo and invitationsToRepo 3 each (the org or the repository by
// name, the Tenant's invitations, the directory's names); answerInvitation and answerRepoInvitation
// 2 each (the org or the repository by name, the Tenant).

import * as Tenant from "@githost/repo/tenant";
import {
  accountByLogin,
  isAgentId,
  namedByIds,
  repoByName,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { gap } from "../gaps";
import type { Services } from "../services/request";

/** A pending invitation to join an org, for the viewer or one of their agents. */
export interface OrgInvitation {
  readonly id: number;
  /** The invitee's login (an agent's as `owner/name`). */
  readonly invitee: string;
  /** Whether it's the viewer's own (else one of their agents'). */
  readonly self: boolean;
  readonly inviter: string | null;
  readonly owner: boolean;
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const tenantAccess = async (
  s: Services,
  on: string | null,
): Promise<Tenant.DomainAccess> => ({
  TenantDomain: (await s.env()).TenantDomain,
  token: on ?? undefined,
});

/** The organization `login` names: its id; 404 for none. */
async function orgId(s: Services, login: string): Promise<number> {
  s.budget.spend("directory account by login");
  const a = await accountByLogin(await s.directory(), login);
  if (a?.type !== "Organization") throw notFound();
  return a.id;
}

/** A pending invitation to a repository, for the viewer or one of their agents. */
export interface RepoInvitation {
  readonly id: number;
  /** The invitee's login (an agent's as `owner/name`). */
  readonly invitee: string;
  /** Whether it's the viewer's own (else one of their agents'). */
  readonly self: boolean;
  readonly inviter: string | null;
  readonly role: Tenant.Reach.Role;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** The repository `owner/name` names: its id and its owner's Tenant; 404 for none. */
async function repoOf(
  s: Services,
  owner: string,
  name: string,
): Promise<{ repoId: number; tenantId: number }> {
  s.budget.spend("directory repo by name");
  const r = await repoByName(await s.directory(), owner, name);
  if (r === undefined) throw notFound();
  return { repoId: r.id, tenantId: r.ownerId };
}

/** The pending invitations to join `org` the viewer may answer: their own and their agents'. */
export async function invitationsTo(
  s: Services,
  org: string,
): Promise<OrgInvitation[]> {
  if (s.viewerId === null) return [];
  const tenantId = await orgId(s, org);
  const mine = await pending(s, tenantId, (i) => i.kind === "org");
  return mine.map(({ i, invitee, self, inviter }) => ({
    id: i.inviteId,
    invitee,
    self,
    inviter,
    owner: i.role === "owner",
  }));
}

/** The pending invitations to `owner/name` the viewer may answer: their own and their agents'. */
export async function invitationsToRepo(
  s: Services,
  owner: string,
  name: string,
): Promise<RepoInvitation[]> {
  if (s.viewerId === null) return [];
  const { repoId, tenantId } = await repoOf(s, owner, name);
  const mine = await pending(
    s,
    tenantId,
    (i) => i.kind === "repo" && i.repoId === repoId,
  );
  return mine.flatMap(({ i, invitee, self, inviter }) =>
    i.role === "member" || i.role === "owner"
      ? []
      : [
          {
            id: i.inviteId,
            invitee,
            self,
            inviter,
            role: i.role,
            createdAt: i.createdAt,
            expiresAt: i.expiresAt,
          },
        ],
  );
}

/** The Tenant's pending invitations `keep` takes that the viewer answers, named. */
async function pending(
  s: Services,
  tenantId: number,
  keep: (i: Tenant.Reach.Invitation) => boolean,
): Promise<
  {
    i: Tenant.Reach.Invitation;
    invitee: string;
    self: boolean;
    inviter: string | null;
  }[]
> {
  const viewer = s.viewerId;
  if (viewer === null) return [];
  const a = await s.withSeal(async (on) => {
    s.budget.spend("tenant invitations");
    return Tenant.invitations(await tenantAccess(s, on), { tenantId });
  });
  const mine = a.invitations.filter(
    (i) => keep(i) && (i.inviteeId === viewer || isAgentId(i.inviteeId)),
  );
  s.budget.spend("directory names by id");
  const n = await namedByIds(await s.directory(), [
    ...new Set(mine.flatMap((i) => [i.inviteeId, i.invitedBy])),
  ]);
  const login = (id: number): string | undefined =>
    isAgentId(id) ? n.agents.get(id)?.login : n.accounts.get(id)?.login;
  // An org owner reads every invitation the org has out; the viewer answers only their own and
  // those of the agents they own. An org's agents' wait on the Tenant knowing the org's owners.
  const answers = (id: number): boolean => {
    const agent = n.agents.get(id);
    if (agent === undefined) return id === viewer;
    if (agent.ownerType === "Organization")
      return gap("invitation-agent-owner", false);
    return agent.ownerId === viewer;
  };
  return mine.flatMap((i) => {
    const invitee = login(i.inviteeId);
    return invitee === undefined || !answers(i.inviteeId)
      ? []
      : [
          {
            i,
            invitee,
            self: i.inviteeId === viewer,
            inviter: login(i.invitedBy) ?? null,
          },
        ];
  });
}

/** Accepts (joins) or declines the invitation `inviteId` to `org`. */
export async function answerInvitation(
  s: Services,
  org: string,
  inviteId: number,
  accept: boolean,
): Promise<void> {
  await answer(s, await orgId(s, org), inviteId, accept);
}

/** Accepts (joins) or declines the invitation `inviteId` to `owner/name`. */
export async function answerRepoInvitation(
  s: Services,
  owner: string,
  name: string,
  inviteId: number,
  accept: boolean,
): Promise<void> {
  await answer(s, (await repoOf(s, owner, name)).tenantId, inviteId, accept);
}

async function answer(
  s: Services,
  tenantId: number,
  inviteId: number,
  accept: boolean,
): Promise<void> {
  await s.withSeal(async (on) => {
    const t = await tenantAccess(s, on);
    if (accept) {
      s.budget.spend("tenant accept invitation");
      await Tenant.acceptInvitation(t, { tenantId }, inviteId);
    } else {
      s.budget.spend("tenant decline invitation");
      await Tenant.deleteInvitation(t, { tenantId }, inviteId);
    }
  });
}
