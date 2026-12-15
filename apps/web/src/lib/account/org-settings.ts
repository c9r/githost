// An organization's settings as its owners read and change them, on the org's Tenant with the
// viewer's seal (the Tenant decides who may: an org owner, or a repository admin for a grant):
// the base role, members and their roles (a PUT on someone who isn't a member yet invites them, as
// GitHub does), pending invitations, teams, a team's members, and a team's grant on a repository.
// Logins become account ids through the directory; ids become logins the same way.
//
// Bounds, in subrequests: the reads are each 1 to 2 (the Tenant, then the directory's names, at
// most one page of them); each action is 1 to 3 (the directory's id for a login or a repository,
// the team's id for its slug, then the Tenant).

import * as Tenant from "@githost/repo/tenant";
import {
  accountByLogin,
  agentsByLogins,
  isAgentId,
  namedByIds,
  repoByName,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Permission } from "../access";
import type { OrgMember } from "../orgs";
import type { Services } from "../services/request";
import type { OrgRef } from "./orgs";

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

/** Logins for account ids, agents as `owner/name`; an id the directory doesn't know is left out. */
async function named(
  s: Services,
  ids: readonly number[],
): Promise<Map<number, { login: string; type: "User" | "Bot" }>> {
  s.budget.spend("directory names by id");
  const n = await namedByIds(await s.directory(), ids);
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

/** The org's pending invitations to join it (not its repositories'). */
export async function orgInvites(
  s: Services,
  org: OrgRef,
): Promise<OrgInvite[]> {
  const a = await onTenant(s, "tenant invitations", (t) =>
    Tenant.invitations(t, { tenantId: org.id }),
  );
  const mine = a.invitations.filter((i) => i.kind === "org");
  const names = await named(s, [
    ...new Set(mine.flatMap((i) => [i.inviteeId, i.invitedBy])),
  ]);
  return mine.map((i) => ({
    id: i.inviteId,
    login: names.get(i.inviteeId)?.login ?? null,
    owner: i.role === "owner",
    inviter: names.get(i.invitedBy)?.login ?? null,
    createdAt: i.createdAt,
    expiresAt: i.expiresAt,
  }));
}

/** The team `slug` names: its id, or null when the org has none by that slug. */
export async function teamIdOf(
  s: Services,
  org: OrgRef,
  slug: string,
): Promise<number | null> {
  const a = await onTenant(s, "tenant teams which", (t) =>
    Tenant.teamsWhich(t, { tenantId: org.id }, { slugs: [slug] }),
  );
  return a.teams.find((x) => x.slug === slug)?.teamId ?? null;
}

/** A page of a team's members, by account id, named. */
export async function teamMembers(
  s: Services,
  org: OrgRef,
  teamId: number,
  after: number,
): Promise<{ items: OrgMember[]; next: number | null }> {
  const a = await onTenant(s, "tenant team members", (t) =>
    Tenant.teamMembers(t, { tenantId: org.id }, teamId, {
      after,
      limit: TEAM_PAGE,
    }),
  );
  const names = await named(s, a.accountIds);
  return {
    items: a.accountIds.flatMap((id) => {
      const n = names.get(id);
      return n === undefined ? [] : [{ ...n, role: null }];
    }),
    next: a.next,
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

/** Makes `login` a member or an owner: a role change for a member, an invitation for anyone else. */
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
