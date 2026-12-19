// A repository's Access settings on its owner's Tenant with the viewer's seal: its direct grants
// (people and agents, each with a role and, for writers, the refs and paths their pushes are limited to), the
// invitations not yet accepted, and the teams granted it. The Tenant decides who may: a
// repository admin reads and changes all of it. As platform's REST does, a person is invited (and
// holds the role once they accept) and an agent is granted at once, since agents accept nothing.
// Names come from the directory, in one call.
//
// Bounds, in subrequests: accessView 5 at most (the Tenant's direct grants, invitations, the
// repository's teams and the org's teams, under one seal, then one directory naming); each action
// 1 to 2 (the directory's id for a login, or the Tenant's for a team's slug, then the Tenant).

import * as Tenant from "@githost/repo/tenant";
import { agentsByLogins, isAgentId, namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Collaborator, Permission, RepoTeam } from "../access";
import { accountIdOf } from "../account/org-settings";
import type { Services } from "../services/request";
import type { FoundRepo } from "./page";

/** Direct grants a page lists; the Tenant's page. */
export const ACCESS_PAGE = 100;

/** Teams of the org the add-a-team menu suggests. */
const ORG_TEAMS = 100;

/** The Tenant's roles as the page's GitHub-named permissions. */
const PERMISSION: Record<Tenant.Reach.Role, Permission> = {
  read: "pull",
  triage: "triage",
  write: "push",
  maintain: "maintain",
  admin: "admin",
};

/** The page's permissions as the Tenant's roles. */
export const ROLE: Record<Permission, Tenant.Reach.Role> = {
  pull: "read",
  triage: "triage",
  push: "write",
  maintain: "maintain",
  admin: "admin",
};

/** An invitation not yet accepted, as the Invited list shows it. */
export interface AccessInvite {
  readonly id: number;
  readonly login: string;
  readonly type: "User" | "Bot";
  readonly permission: Permission;
  readonly inviter: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** Everything the page reads. `hidden`: the repository's teams, which the Tenant shows its admins only. */
export interface AccessView {
  readonly collaborators: Collaborator[];
  /** Agents of this page that would act with their maker's role here, but are shut out. */
  readonly shutOut: readonly {
    readonly login: string;
    readonly maker: string;
  }[];
  /** The Tenant's cursor the next page of direct grants starts after; null on the last. */
  readonly next: string | null;
  readonly invites: AccessInvite[];
  /** The Tenant had more invitations than it lists at once (100). */
  readonly invitesMore: boolean;
  readonly teams: RepoTeam[];
  /** The org's teams not granted it yet, for the add menu; null when the owner isn't an org. */
  readonly orgTeams: { slug: string; name: string }[] | null;
  readonly orgTeamsMore: boolean;
  /** The viewer owns the org: only its owners grant its teams, as on main. */
  readonly orgOwner: boolean;
  readonly hidden: boolean;
}

const tenantOf = (r: FoundRepo): Tenant.Ref => ({
  tenantId: r.view.repo.tenantId,
});

/** `f` on the repository's Tenant with the viewer's seal. */
async function onTenant<T>(
  s: Services,
  f: (t: Tenant.DomainAccess) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) =>
    f({ TenantDomain: e.TenantDomain, token: on ?? undefined }),
  );
}

/** `p`, or null for the Tenant's refusal (a 4xx): not an org, or not the viewer's to read. */
const orNull = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e: unknown) => {
    if (e instanceof HttpError && e.status < 500) return null;
    throw e;
  });

/** The page's reads: direct grants after account id `after`, invitations, and teams. */
export async function accessView(
  s: Services,
  r: FoundRepo,
  after: string | null,
): Promise<AccessView> {
  const ref = tenantOf(r);
  const repoId = r.repoId;
  const read = await onTenant(s, (t) => {
    s.budget.spend("tenant people");
    s.budget.spend("tenant invitations");
    s.budget.spend("tenant repository teams");
    s.budget.spend("tenant teams");
    s.budget.spend("tenant members which");
    const viewer = s.viewerId;
    return Promise.all([
      // Direct grants and the owner, a page by login; the owner's row is the owner's, not a grant.
      Tenant.people(t, ref, {
        repoId,
        affiliation: "direct",
        after,
        limit: ACCESS_PAGE,
      }),
      orNull(Tenant.invitations(t, ref, { kind: "repo", repoId })),
      orNull(Tenant.repoTeams(t, ref, repoId)),
      // An org's teams, for the add menu; a person's Tenant has none and refuses.
      orNull(Tenant.teams(t, ref, { after: 0, limit: ORG_TEAMS })),
      viewer === null
        ? Promise.resolve(null)
        : orNull(Tenant.membersWhich(t, ref, { ids: [viewer] })),
    ]);
  });
  const [people, invitations, repoTeams, orgTeams, which] = read;
  const invites = invitations?.invitations ?? [];
  const direct = people.people.filter((p) =>
    p.sources.some((x) => x.kind === "direct" || x.kind === "maker"),
  );
  s.budget.spend("directory names by id");
  const n = await namedByIds(await s.directory(), [
    ...new Set([
      ...direct.flatMap((p) => [
        p.accountId,
        ...(p.limitedBy === null ? [] : [p.limitedBy.accountId]),
        ...p.sources.flatMap((x) => (x.maker === undefined ? [] : [x.maker])),
      ]),
      ...people.shutOut.flatMap((a) => [a.accountId, a.maker]),
      ...invites.flatMap((i) => [i.inviteeId, i.invitedBy]),
    ]),
  ]);
  const named = (
    id: number,
  ): { login: string; type: "User" | "Bot" } | undefined => {
    if (!isAgentId(id)) {
      const a = n.accounts.get(id);
      return a === undefined ? undefined : { login: a.login, type: "User" };
    }
    const a = n.agents.get(id);
    return a === undefined ? undefined : { login: a.login, type: "Bot" };
  };
  // One an agent made away from here is kept a while after it retires: never shown.
  const retired = (id: number): boolean =>
    n.agents.get(id)?.retiredAt !== undefined;
  const granted = new Set((repoTeams?.teams ?? []).map((t) => t.slug));
  return {
    collaborators: direct.flatMap((p): Collaborator[] => {
      const who = named(p.accountId);
      const source =
        p.sources.find((x) => x.kind === "direct") ??
        p.sources.find((x) => x.kind === "maker");
      const maker = source?.maker;
      return who === undefined || (maker !== undefined && retired(p.accountId))
        ? []
        : [
            {
              login: who.login,
              type: who.type,
              maker:
                maker === undefined
                  ? null
                  : (named(maker)?.login ?? `account ${String(maker)}`),
              direct: source?.kind === "direct",
              // The direct grant's own role, which the row changes; the highest is People's.
              permission: PERMISSION[source?.role ?? p.role ?? "read"],
              refPatterns: p.refs === null ? null : [...p.refs],
              paths: p.paths === null ? null : [...p.paths],
              // An agent's owner ranking below its grant caps it (null: the owner has no role).
              limitedBy:
                p.limitedBy === null
                  ? null
                  : {
                      login:
                        named(p.limitedBy.accountId)?.login ??
                        `account ${String(p.limitedBy.accountId)}`,
                      type: isAgentId(p.limitedBy.accountId) ? "Bot" : "User",
                      permission:
                        p.limitedBy.role === null
                          ? null
                          : PERMISSION[p.limitedBy.role],
                    },
            },
          ];
    }),
    shutOut: people.shutOut.flatMap((a) => {
      const who = named(a.accountId);
      return who === undefined || retired(a.accountId)
        ? []
        : [
            {
              login: who.login,
              maker: named(a.maker)?.login ?? `account ${String(a.maker)}`,
            },
          ];
    }),
    next: people.next,
    invites: invites.flatMap((i): AccessInvite[] => {
      const who = named(i.inviteeId);
      return who === undefined || i.role === "member" || i.role === "owner"
        ? []
        : [
            {
              id: i.inviteId,
              login: who.login,
              type: who.type,
              permission: PERMISSION[i.role],
              inviter: named(i.invitedBy)?.login ?? null,
              createdAt: i.createdAt,
              expiresAt: i.expiresAt,
            },
          ];
    }),
    invitesMore: invitations?.more ?? false,
    // The repository's teams, which its maintainers and admins read.
    teams: (repoTeams?.teams ?? []).map((t) => ({
      slug: t.slug,
      name: t.name,
      permission: PERMISSION[t.role],
    })),
    orgTeams:
      orgTeams === null
        ? null
        : orgTeams.teams
            .filter((t) => !granted.has(t.slug))
            .map((t) => ({ slug: t.slug, name: t.name })),
    orgTeamsMore: orgTeams !== null && orgTeams.next !== null,
    orgOwner:
      orgTeams !== null &&
      which !== null &&
      s.viewerId !== null &&
      which.owners.includes(s.viewerId),
    hidden: repoTeams === null,
  };
}

/**
 * The agent `login`, to be given access. Not one of the organization's own in its own repository: its
 * grant alone decides what it does there, so a role or a limit stored here would do nothing while the
 * page said it did (422 `own-agent`). One shut out is let back in by giving it a role (`readmit`).
 */
async function agentToAdd(
  s: Services,
  r: FoundRepo,
  login: string,
  readmit: boolean,
): Promise<number> {
  const dir = await s.directory();
  s.budget.spend("directory account by login");
  const agent = (await agentsByLogins(dir, [login])).get(login.toLowerCase());
  if (agent === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `there's no user or agent ${login}`,
    });
  if (
    !readmit &&
    agent.ownerType === "Organization" &&
    agent.ownerId === r.view.repo.ownerId
  )
    throw new HttpError({
      status: 422,
      type: "own-agent",
      message: `${agent.login} is the organization's own agent: its grant decides what it does here`,
    });
  return agent.id;
}

/** A direct grant as a form showed it. */
export interface GrantSeen {
  readonly role: Permission;
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

/**
 * Gives `login` the role `permission` (writes limited to `limits`' refs and paths, null: every
 * one). The grant is replaced whole, so a limit left out is lifted. An agent, or anyone already
 * holding a direct grant (`change`), is granted at once; a person is invited, with the limits. `was`
 * is the grant the form showed, null for none: what it left alone stays as stored, and the Tenant
 * refuses (409) what someone else changed meanwhile.
 */
export async function grantAccess(
  s: Services,
  r: FoundRepo,
  login: string,
  permission: Permission,
  limits: {
    readonly refs: readonly string[] | null;
    readonly paths: readonly string[] | null;
  },
  change: boolean,
  was: GrantSeen | null,
): Promise<"granted" | "invited"> {
  const readmit = change && was === null;
  const id = login.includes("/")
    ? await agentToAdd(s, r, login, readmit)
    : await accountIdOf(s, login);
  const role = ROLE[permission];
  return onTenant(s, async (t) => {
    if (change || isAgentId(id)) {
      s.budget.spend("tenant put access");
      await Tenant.putAccess(t, tenantOf(r), r.repoId, id, {
        role,
        ...limits,
        was: was === null ? null : { ...was, role: ROLE[was.role] },
      });
      return "granted";
    }
    s.budget.spend("tenant create invitation");
    // The invitation carries the limits, which the grant takes on accepting.
    await Tenant.createInvitation(t, tenantOf(r), {
      kind: "repo",
      repoId: r.repoId,
      inviteeId: id,
      role,
      ...limits,
    });
    return "invited";
  });
}

/** Takes `login`'s direct grant away. */
export async function removeAccess(
  s: Services,
  r: FoundRepo,
  login: string,
): Promise<void> {
  const id = await accountIdOf(s, login);
  await onTenant(s, (t) => {
    s.budget.spend("tenant delete access");
    return Tenant.deleteAccess(t, tenantOf(r), r.repoId, id);
  });
}

/** Withdraws the invitation `inviteId`. */
export async function cancelInvitation(
  s: Services,
  r: FoundRepo,
  inviteId: number,
): Promise<void> {
  await onTenant(s, (t) => {
    s.budget.spend("tenant delete invitation");
    return Tenant.deleteInvitation(t, tenantOf(r), inviteId);
  });
}

/** The org team `slug`'s id; a 422 naming it when the org has none. */
async function teamId(
  s: Services,
  r: FoundRepo,
  slug: string,
): Promise<number> {
  const a = await onTenant(s, (t) => {
    s.budget.spend("tenant teams which");
    return Tenant.teamsWhich(t, tenantOf(r), { slugs: [slug] });
  });
  const id = a.teams.find((x) => x.slug === slug)?.teamId;
  if (id === undefined)
    throw new HttpError({
      status: 422,
      type: "not-found",
      message: `there's no team ${slug}`,
    });
  return id;
}

/** Grants the org team `slug` the role `permission` on the repository. */
export async function grantTeam(
  s: Services,
  r: FoundRepo,
  slug: string,
  permission: Permission,
): Promise<void> {
  const id = await teamId(s, r, slug);
  await onTenant(s, (t) => {
    s.budget.spend("tenant put team grant");
    return Tenant.putTeamGrant(t, tenantOf(r), id, r.repoId, {
      role: ROLE[permission],
      refs: null,
      paths: null,
    });
  });
}

/** Takes the org team `slug`'s grant away. */
export async function removeTeam(
  s: Services,
  r: FoundRepo,
  slug: string,
): Promise<void> {
  const id = await teamId(s, r, slug);
  await onTenant(s, (t) => {
    s.budget.spend("tenant delete team grant");
    return Tenant.deleteTeamGrant(t, tenantOf(r), id, r.repoId);
  });
}
