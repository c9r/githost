// An organization's settings as its owners read and change them, on the org's Tenant with the
// viewer's seal (the Tenant decides who may: an org owner, or a repository admin for a grant):
// the base role, members and their roles (a PUT on someone who isn't a member yet invites them, as
// GitHub does), pending invitations, teams, a team's members, and a team's grant on a repository.
// Logins become account ids through the directory; ids become logins the same way.
//
// Bounds, in subrequests: settingsPeople 4 with a team (the Tenant's members, invitations and the
// team's members, then one directory naming of them all), 3 without; ownerCount and teamIdOf 1
// each; each action 1 to 3 (the directory's id for a login or a repository, the team's id for its
// slug, then the Tenant).

import * as Tenant from "@githost/repo/tenant";
import {
  accountByLogin,
  agentsByLogins,
  isAgentId,
  namedByIds,
  repoByName,
  type Named,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Permission } from "../access";
import type { OrgMember } from "../orgs";
import type { Services } from "../services/request";
import {
  memberIds,
  membersNamed,
  orgMemberIds,
  type MembersPage,
  type OrgRef,
} from "./orgs";

/** How many team members a page lists. */
export const TEAM_PAGE = 50;

const tenantAccess = async (
  s: Services,
  on: string | null,
): Promise<Tenant.DomainAccess> => ({
  TenantDomain: (await s.env()).TenantDomain,
  token: on ?? undefined,
});

const refused = (message: string): HttpError =>
  new HttpError({ status: 422, type: "not-found", message });

/** The Tenant's call `f`, on the viewer's seal, counted as `what`. */
function onTenant<T>(
  s: Services,
  what: string,
  f: (access: Tenant.DomainAccess) => Promise<T>,
): Promise<T> {
  return s.withSeal(async (on) => {
    s.budget.spend(what);
    return f(await tenantAccess(s, on));
  });
}

/** A person's or an agent's (`owner/name`) account id; a 422 naming the login when there's none. */
export async function accountIdOf(s: Services, login: string): Promise<number> {
  const dir = await s.directory();
  s.budget.spend("directory account by login");
  const id = login.includes("/")
    ? (await agentsByLogins(dir, [login])).get(login.toLowerCase())?.id
    : (await accountByLogin(dir, login))?.id;
  if (id === undefined) throw refused(`there's no user or agent ${login}`);
  return id;
}

/** `ids`' logins from what the directory named, agents as `owner/name`. */
function loginsOf(
  n: Named,
  ids: readonly number[],
): Map<number, { login: string; type: "User" | "Bot" }> {
  const out = new Map<number, { login: string; type: "User" | "Bot" }>();
  for (const id of ids) {
    const agent = isAgentId(id) ? n.agents.get(id) : undefined;
    const person = n.accounts.get(id);
    if (agent !== undefined) out.set(id, { login: agent.login, type: "Bot" });
    else if (person !== undefined)
      out.set(id, { login: person.login, type: "User" });
  }
  return out;
}

/** How many owners the org has: the page offers the only one no way to step down. */
export async function ownerCount(s: Services, org: OrgRef): Promise<number> {
  const a = await onTenant(s, "tenant owners", (t) =>
    Tenant.members(
      t,
      { tenantId: org.id },
      { after: 0, limit: 1, role: "owner" },
    ),
  );
  return a.total;
}

/** A pending invitation to the org, named. */
export interface OrgInvite {
  readonly id: number;
  readonly login: string | null;
  readonly owner: boolean;
  readonly inviter: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** The org's pending invitations, as the Tenant answers them (an owner reads them all). */
const orgInviteIds = (
  s: Services,
  org: OrgRef,
): Promise<Tenant.Reach.InvitationsAnswer> =>
  onTenant(s, "tenant invitations", (t) =>
    Tenant.invitations(t, { tenantId: org.id }),
  );

/** The ids an invitation names: its invitee and who invited. */
const inviteIds = (a: Tenant.Reach.InvitationsAnswer): number[] => [
  ...new Set(
    a.invitations
      .filter((i) => i.kind === "org")
      .flatMap((i) => [i.inviteeId, i.invitedBy]),
  ),
];

/** The org's invitations, named. */
function invitesNamed(
  a: Tenant.Reach.InvitationsAnswer,
  names: Map<number, { login: string }>,
): OrgInvite[] {
  return a.invitations
    .filter((i) => i.kind === "org")
    .map((i) => ({
      id: i.inviteId,
      login: names.get(i.inviteeId)?.login ?? null,
      owner: i.role === "owner",
      inviter: names.get(i.invitedBy)?.login ?? null,
      createdAt: i.createdAt,
      expiresAt: i.expiresAt,
    }));
}

/** A team as its page reads it, with the viewer's role on it (null when they aren't on it). */
export interface TeamHere {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly viewerRole: Tenant.Reach.TeamRole | null;
}

/** The team `slug` names, and the viewer's role on it; null when the org has none by that slug. */
export async function teamBySlug(
  s: Services,
  org: OrgRef,
  slug: string,
): Promise<TeamHere | null> {
  try {
    const a = await onTenant(s, "tenant team named", (t) =>
      Tenant.teamNamed(t, { tenantId: org.id }, slug, s.viewerId ?? undefined),
    );
    return {
      id: a.team.teamId,
      slug: a.team.slug,
      name: a.team.name,
      viewerRole: a.role,
    };
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

/** The team `slug` names: its id, or null when the org has none by that slug. */
export async function teamIdOf(
  s: Services,
  org: OrgRef,
  slug: string,
): Promise<number | null> {
  return (await teamBySlug(s, org, slug))?.id ?? null;
}

/** A page of a team's members, by account id. */
const teamMemberIds = (
  s: Services,
  org: OrgRef,
  teamId: number,
  after: number,
): Promise<Tenant.Reach.TeamMembersAnswer> =>
  onTenant(s, "tenant team members", (t) =>
    Tenant.teamMembers(t, { tenantId: org.id }, teamId, {
      after,
      limit: TEAM_PAGE,
    }),
  );

/** One of a team's members, named, with their role on the team. */
export interface TeamPerson extends OrgMember {
  readonly teamRole: Tenant.Reach.TeamRole;
}

/** A page of a team's members, named; an id the directory doesn't know is left out. */
function teamNamed(
  a: Tenant.Reach.TeamMembersAnswer,
  names: Map<number, { login: string; type: "User" | "Bot" }>,
): { items: TeamPerson[]; next: number | null } {
  const roles = new Map(a.members.map((m) => [m.accountId, m.role]));
  return {
    items: a.accountIds.flatMap((id) => {
      const n = names.get(id);
      return n === undefined
        ? []
        : [{ ...n, role: null, teamRole: roles.get(id) ?? "member" }];
    }),
    next: a.next,
  };
}

/** A page of a team's members, named in one directory call (2 subrequests). */
export async function teamPeople(
  s: Services,
  org: OrgRef,
  teamId: number,
  after: number,
): Promise<{ items: TeamPerson[]; next: number | null }> {
  const t = await teamMemberIds(s, org, teamId, after);
  s.budget.spend("directory names by id");
  const n = await namedByIds(await s.directory(), [...t.accountIds]);
  return teamNamed(t, loginsOf(n, [...t.accountIds]));
}

/**
 * The settings page's people at once: a page of members, the pending invitations and, with
 * `teamId`, a page of that team's members, the Tenant's three reads side by side and every id
 * named in one directory call (4 subrequests, where each on its own would take 2).
 */
export async function settingsPeople(
  s: Services,
  org: OrgRef,
  q: {
    /** Where the members page resumes (the Tenant's login cursor); null from the start. */
    readonly membersCursor: string | null;
    readonly teamId: number | null;
    readonly teamAfter: number;
  },
): Promise<{
  members: MembersPage;
  invites: OrgInvite[];
  /** The Tenant had more invitations than one read lists (org and repository ones together). */
  invitesMore: boolean;
  team: { items: OrgMember[]; next: number | null } | null;
}> {
  const [m, i, t] = await Promise.all([
    orgMemberIds(s, org, q.membersCursor),
    orgInviteIds(s, org),
    q.teamId === null
      ? Promise.resolve(null)
      : teamMemberIds(s, org, q.teamId, q.teamAfter),
  ]);
  // At most 50 members, 50 of the team's and 200 for the invitations: well within MAX_NAMED.
  const ids = [
    ...new Set([...memberIds(m), ...(t?.accountIds ?? []), ...inviteIds(i)]),
  ];
  s.budget.spend("directory names by id");
  const n = await namedByIds(await s.directory(), ids);
  const logins = loginsOf(n, ids);
  return {
    members: membersNamed(m, n),
    invites: invitesNamed(i, logins),
    invitesMore: i.more,
    team: t === null ? null : teamNamed(t, logins),
  };
}

/** The base role every member gets on every org repository; "none" for none. */
export function setBase(
  s: Services,
  org: OrgRef,
  base: Tenant.Reach.Role | "none",
): Promise<void> {
  return onTenant(s, "tenant base", (t) =>
    Tenant.putBase(
      t,
      { tenantId: org.id },
      { base: base === "none" ? null : base },
    ),
  );
}

/**
 * Makes `login` a member or an owner: a role change for a member, an invitation for anyone else. An
 * agent the org or the viewer owns is a member at once, never an owner; the Tenant says why not.
 */
export async function setMember(
  s: Services,
  org: OrgRef,
  login: string,
  role: Tenant.Reach.MemberRole,
): Promise<"invited" | "set"> {
  const id = await accountIdOf(s, login);
  const m = await onTenant(s, "tenant put member", (t) =>
    Tenant.putMember(t, { tenantId: org.id }, id, { role }),
  );
  return m.state === "pending" ? "invited" : "set";
}

/** Removes `login` from the org, and so from its teams. */
export async function removeMember(
  s: Services,
  org: OrgRef,
  login: string,
): Promise<void> {
  const id = await accountIdOf(s, login);
  await onTenant(s, "tenant delete member", (t) =>
    Tenant.deleteMember(t, { tenantId: org.id }, id),
  );
}

/** Cancels the org's invitation `inviteId`. */
export function cancelInvite(
  s: Services,
  org: OrgRef,
  inviteId: number,
): Promise<void> {
  return onTenant(s, "tenant delete invitation", (t) =>
    Tenant.deleteInvitation(t, { tenantId: org.id }, inviteId),
  );
}

/** A team's slug for its name: lowercase letters, digits and hyphens. */
export const slugOf = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** Makes the team `name`: its slug. */
export async function createTeam(
  s: Services,
  org: OrgRef,
  name: string,
): Promise<string> {
  const slug = slugOf(name);
  if (slug === "") throw refused("a team's name needs a letter or a digit");
  const team = await onTenant(s, "tenant create team", (t) =>
    Tenant.createTeam(t, { tenantId: org.id }, { slug, name }),
  );
  return team.slug;
}

/** The team `slug`'s id; a 422 when the org has no such team. */
async function teamOf(s: Services, org: OrgRef, slug: string): Promise<number> {
  const id = await teamIdOf(s, org, slug);
  if (id === null) throw refused(`there's no team ${slug}`);
  return id;
}

export async function deleteTeam(
  s: Services,
  org: OrgRef,
  slug: string,
): Promise<void> {
  const id = await teamOf(s, org, slug);
  await onTenant(s, "tenant delete team", (t) =>
    Tenant.deleteTeam(t, { tenantId: org.id }, id),
  );
}

export async function addTeamMember(
  s: Services,
  org: OrgRef,
  slug: string,
  login: string,
): Promise<void> {
  const [team, id] = await Promise.all([
    teamOf(s, org, slug),
    accountIdOf(s, login),
  ]);
  await onTenant(s, "tenant put team member", (t) =>
    Tenant.putTeamMember(t, { tenantId: org.id }, team, id),
  );
}

export async function removeTeamMember(
  s: Services,
  org: OrgRef,
  slug: string,
  login: string,
): Promise<void> {
  const [team, id] = await Promise.all([
    teamOf(s, org, slug),
    accountIdOf(s, login),
  ]);
  await onTenant(s, "tenant delete team member", (t) =>
    Tenant.deleteTeamMember(t, { tenantId: org.id }, team, id),
  );
}

/** Makes `login`, on the team `slug` already, its maintainer or a member again. */
export async function setTeamRole(
  s: Services,
  org: OrgRef,
  slug: string,
  login: string,
  role: Tenant.Reach.TeamRole,
): Promise<void> {
  const [team, id] = await Promise.all([
    teamOf(s, org, slug),
    accountIdOf(s, login),
  ]);
  await onTenant(s, "tenant put team member", (t) =>
    Tenant.putTeamMember(t, { tenantId: org.id }, team, id, role),
  );
}

/** Renames the team `teamId` to `name`: its new slug, which comes from the name. */
export async function renameTeam(
  s: Services,
  org: OrgRef,
  teamId: number,
  name: string,
): Promise<string> {
  const slug = slugOf(name);
  if (slug === "") throw refused("a team's name needs a letter or a digit");
  const team = await onTenant(s, "tenant put team", (t) =>
    Tenant.putTeam(t, { tenantId: org.id }, teamId, { slug, name }),
  );
  return team.slug;
}

/** GitHub's permission names, as the form offers them, to the Tenant's roles. */
const ROLE: Record<Permission, Tenant.Reach.Role> = {
  pull: "read",
  triage: "triage",
  push: "write",
  maintain: "maintain",
  admin: "admin",
};

/** Grants the team `slug` a role on the org's repository `repo` (its name), every ref and path. */
export async function grantTeamRepo(
  s: Services,
  org: OrgRef,
  slug: string,
  repo: string,
  permission: Permission,
): Promise<void> {
  s.budget.spend("directory repo by name");
  const [team, found] = await Promise.all([
    teamOf(s, org, slug),
    s.directory().then((d) => repoByName(d, org.login, repo)),
  ]);
  if (found === undefined || found.ownerId !== org.id)
    throw refused(`${org.login} has no repository ${repo}`);
  await onTenant(s, "tenant put team grant", (t) =>
    Tenant.putTeamGrant(t, { tenantId: org.id }, team, found.id, {
      role: ROLE[permission],
      refs: null,
      paths: null,
    }),
  );
}

/** A repository a team is given, and its role there in GitHub's words ("Write"). */
export interface TeamRepoRow {
  readonly name: string;
  readonly visibility: string;
  readonly role: string;
}

/** The first page of what the team `slug` is given (1 subrequest): GitHub's team Repositories tab. */
export async function teamRepoPage(
  s: Services,
  org: OrgRef,
  slug: string,
): Promise<{ items: TeamRepoRow[]; more: boolean }> {
  const a = await onTenant(s, "tenant team repos", (t) =>
    Tenant.teamRepos(t, { tenantId: org.id }, slug, {
      after: 0,
      limit: TEAM_PAGE,
    }),
  );
  return {
    items: a.repos.map((r) => ({
      name: r.name,
      visibility: r.visibility,
      role: r.role.charAt(0).toUpperCase() + r.role.slice(1),
    })),
    more: a.next !== null,
  };
}
