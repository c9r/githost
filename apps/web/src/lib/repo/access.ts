// A repository's Access settings on its owner's Tenant with the viewer's seal: its direct grants
// (people and agents, each with a role and, for writers, the refs their pushes are limited to), the
// invitations waiting on people, and the teams granted it. The Tenant decides who may: a
// repository admin reads and changes all of it. As platform's REST does, a person is invited (and
// holds the role once they accept) and an agent is granted at once, since agents accept nothing.
// Names come from the directory, in one call.
//
// Bounds, in subrequests: accessView 6 at most (the Tenant's direct grants, invitations, the
// repository's teams and the org's teams, under one seal, then one directory naming); each action
// 1 to 2 (the directory's id for a login, or the Tenant's for a team's slug, then the Tenant).

import * as Tenant from "@githost/repo/tenant";
import { isAgentId, namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Collaborator, Permission, RepoTeam } from "../access";
import { accountIdOf } from "../account/org-settings";
import { gap } from "../gaps";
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

/** An invitation waiting on a person, as the Invited list shows it. */
export interface AccessInvite {
  readonly id: number;
  readonly login: string;
  readonly type: "User" | "Bot";
  readonly permission: Permission;
  readonly inviter: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** Everything the page reads. `hidden`: the Tenant shows it only to the repository's admins. */
export interface AccessView {
  readonly collaborators: Collaborator[];
  /** The account id the next page of direct grants starts after; null on the last. */
  readonly next: number | null;
  readonly invites: AccessInvite[];
  /** The Tenant had more invitations than it lists at once (100). */
  readonly invitesMore: boolean;
  readonly teams: RepoTeam[];
  /** The org's teams not granted it yet, for the add menu; null when the owner isn't an org. */
  readonly orgTeams: { slug: string; name: string }[] | null;
  readonly orgTeamsMore: boolean;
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
  after: number,
): Promise<AccessView> {
  const ref = tenantOf(r);
  const repoId = r.repoId;
  const read = await onTenant(s, (t) => {
    s.budget.spend("tenant people");
    s.budget.spend("tenant invitations");
    s.budget.spend("tenant repository teams");
    s.budget.spend("tenant teams");
    return Promise.all([
      orNull(
        Tenant.people(t, ref, {
          repoId,
          via: "direct",
          after,
          limit: ACCESS_PAGE,
        }),
      ),
      orNull(Tenant.invitations(t, ref)),
      orNull(Tenant.repoTeams(t, ref, repoId)),
      // An org's teams, for the add menu; a person's Tenant has none and refuses.
      orNull(Tenant.teams(t, ref, { after: 0, limit: ORG_TEAMS })),
    ]);
  });
  const [people, invitations, repoTeams, orgTeams] = read;
  if (people === null)
    // Who holds a direct grant is the repository admins' to read for now (gap repo-people): a
    // maintainer sees that it's there, not who.
    return gap("repo-people", {
      collaborators: [],
      next: null,
      invites: [],
      invitesMore: false,
      teams: [],
      orgTeams: null,
      orgTeamsMore: false,
      hidden: true,
    });
  const invites = (invitations?.invitations ?? []).filter(
    (i) => i.kind === "repo" && i.repoId === repoId,
  );
  s.budget.spend("directory names by id");
  const n = await namedByIds(await s.directory(), [
    ...new Set([
      ...people.people.map((p) => p.accountId),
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
  const granted = new Set((repoTeams?.teams ?? []).map((t) => t.slug));
  return {
    collaborators: people.people.flatMap((p): Collaborator[] => {
      const who = named(p.accountId);
      return who === undefined
        ? []
        : [
            {
              login: who.login,
              type: who.type,
              permission: PERMISSION[p.role],
              refPatterns: p.refs === null ? null : [...p.refs],
              // What an agent's owner's own role caps it to waits on the Tenant saying so.
              limitedBy: gap("repo-access-limits", null),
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
    hidden: false,
  };
}

/**
 * Gives `login` the role `permission` (writes limited to `refs`, null: every ref). An agent, or
 * anyone already holding a direct grant (`change`), is granted at once; a person is invited, and
 * an invitation carries no ref limits: they're set with Change once the person accepts.
 */
export async function grantAccess(
  s: Services,
  r: FoundRepo,
  login: string,
  permission: Permission,
  refs: string[] | null,
  change: boolean,
): Promise<"granted" | "invited"> {
  const id = await accountIdOf(s, login);
  const role = ROLE[permission];
  return onTenant(s, async (t) => {
    if (change || isAgentId(id)) {
      s.budget.spend("tenant put access");
      await Tenant.putAccess(t, tenantOf(r), r.repoId, id, {
        role,
        refs,
        paths: null,
      });
      return "granted";
    }
    s.budget.spend("tenant create invitation");
    // An invitation carries no ref limits yet: Change sets them once the person accepts.
    gap("repo-access-limits", undefined);
    await Tenant.createInvitation(t, tenantOf(r), {
      kind: "repo",
      repoId: r.repoId,
      inviteeId: id,
      role,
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
