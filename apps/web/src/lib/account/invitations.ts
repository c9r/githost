// Invitations as the invitee (or their agent's person owner) reads and answers them, on the
// inviting org's Tenant, or the Tenant of the repository's owner, with the viewer's seal: the Tenant
// shows a person their own invitations and their agents', each with who invited; accept joins,
// decline withdraws it. Names come from the directory.
//
// Bounds, in subrequests: invitationsTo 3 (the org by login, the Tenant's invitations, the
// directory's names); invitationsToRepo 3, or 4 for an agent's repository (the repository by name,
// its agent's person, the Tenant's invitations, the names); waitingInvitations 2 (the viewer's home
// Tenant, the names), 1 with none; answerInvitation 2 and
// answerRepoInvitation 2 or 3 (the org or the repository by name, an agent's person, the Tenant).

import * as Tenant from "@githost/repo/tenant";
import {
  accountByLogin,
  isAgentId,
  namedByIds,
  repoByName,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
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

/**
 * The repository `owner/name` names: its id and the Tenant it lives in, its owner's, or for an
 * agent's repository its person's (or org's); 404 for none.
 */
async function repoOf(
  s: Services,
  owner: string,
  name: string,
): Promise<{ repoId: number; tenantId: number }> {
  const dir = await s.directory();
  s.budget.spend("directory repo by name");
  const r = await repoByName(dir, owner, name);
  if (r === undefined) throw notFound();
  if (!isAgentId(r.ownerId)) return { repoId: r.id, tenantId: r.ownerId };
  s.budget.spend("directory agent's owner");
  const agent = (await namedByIds(dir, [r.ownerId])).agents.get(r.ownerId);
  if (agent === undefined) throw notFound();
  return { repoId: r.id, tenantId: agent.ownerId };
}

/**
 * Pending invitations as a page shows them. `more`: the Tenant had more of the org's (or the
 * repository's) than it lists at once (100, everyone's for an owner or admin), so the viewer's own
 * may be past them.
 */
export interface Pending<T> {
  readonly invitations: T[];
  readonly more: boolean;
}

/** The pending invitations to join `org` the viewer may answer: their own and their agents'. */
export async function invitationsTo(
  s: Services,
  org: string,
): Promise<Pending<OrgInvitation>> {
  if (s.viewerId === null) return { invitations: [], more: false };
  const tenantId = await orgId(s, org);
  const p = await pending(s, tenantId, { kind: "org" });
  return {
    invitations: p.rows.map(({ i, invitee, self, inviter }) => ({
      id: i.inviteId,
      invitee,
      self,
      inviter,
      owner: i.role === "owner",
    })),
    more: p.more,
  };
}

/** An organization that has asked the viewer to join. */
export interface WaitingInvitation {
  readonly id: number;
  readonly org: string;
  readonly inviter: string | null;
  readonly owner: boolean;
  readonly createdAt: number;
}

/**
 * The organizations the viewer is invited to join, newest first, from their home Tenant, which keeps
 * what they've received. Their agents' aren't here: an agent doesn't join by invitation.
 */
export async function waitingInvitations(
  s: Services,
): Promise<WaitingInvitation[]> {
  const viewer = s.viewerId;
  if (viewer === null || isAgentId(viewer)) return [];
  const { invitations } = await s.withSeal(async (on) => {
    s.budget.spend("tenant received invitations");
    return Tenant.receivedInvitations(await tenantAccess(s, on), {
      tenantId: viewer,
    });
  });
  const mine = invitations.filter(
    (i) => i.kind === "org" && i.inviteeId === viewer,
  );
  if (mine.length === 0) return [];
  s.budget.spend("directory names by id");
  const n = await namedByIds(
    await s.directory(),
    mine.flatMap((i) => [i.tenantId, i.invitedBy]),
  );
  return mine
    .flatMap((i) => {
      const org = n.accounts.get(i.tenantId)?.login;
      return org === undefined
        ? []
        : [
            {
              id: i.inviteId,
              org,
              inviter: n.accounts.get(i.invitedBy)?.login ?? null,
              owner: i.role === "owner",
              createdAt: i.createdAt,
            },
          ];
    })
    .toSorted((a, b) => b.createdAt - a.createdAt);
}

/** The pending invitations to `owner/name` the viewer may answer: their own and their agents'. */
export async function invitationsToRepo(
  s: Services,
  owner: string,
  name: string,
): Promise<Pending<RepoInvitation>> {
  if (s.viewerId === null) return { invitations: [], more: false };
  const { repoId, tenantId } = await repoOf(s, owner, name);
  const p = await pending(s, tenantId, { kind: "repo", repoId });
  const invitations = p.rows.flatMap(({ i, invitee, self, inviter }) =>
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
  return { invitations, more: p.more };
}

/** The Tenant's pending invitations `q` asks for that the viewer answers, named. */
async function pending(
  s: Services,
  tenantId: number,
  q: Tenant.Reach.InvitationsQuery,
): Promise<{
  rows: {
    i: Tenant.Reach.Invitation;
    invitee: string;
    self: boolean;
    inviter: string | null;
  }[];
  more: boolean;
}> {
  const viewer = s.viewerId;
  if (viewer === null) return { rows: [], more: false };
  const a = await s.withSeal(async (on) => {
    s.budget.spend("tenant invitations");
    return Tenant.invitations(await tenantAccess(s, on), { tenantId }, q);
  });
  // The Tenant marks what the viewer answers: their own, their agents', and those of the agents of
  // an org they own (an org owner also reads every invitation the org has out, answered or not).
  const mine = a.invitations.filter((i) => i.answerable);
  s.budget.spend("directory names by id");
  const n = await namedByIds(await s.directory(), [
    ...new Set(mine.flatMap((i) => [i.inviteeId, i.invitedBy])),
  ]);
  const login = (id: number): string | undefined =>
    isAgentId(id) ? n.agents.get(id)?.login : n.accounts.get(id)?.login;
  const rows = mine.flatMap((i) => {
    const invitee = login(i.inviteeId);
    return invitee === undefined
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
  return { rows, more: a.more };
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
