// Organizations (docs/api/v3.md): `GET /orgs/:org`, its repositories, members and teams, and
// `GET /user/orgs`, ported from the gateway's api/v3-accounts.ts. An org's profile is its Account
// object's; its membership, teams and base role are its Tenant's (`t<orgId>`), never the Account's.

import { getAccount } from "@githost/auth/account-client";
import { HttpError } from "@githost/lib/http-error";
import {
  accountsByIds,
  accountsByLogins,
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  batch,
  isAgentId,
  type DirectoryAccount,
} from "@githost/directory/read";
import {
  orgListShape,
  orgMembershipShape,
  orgShape,
  teamMembershipShape,
  teamShape,
  type OrgStanding,
} from "@githost/github-shapes/orgs";
import { repoListShape } from "@githost/github-shapes/repos";
import { simpleUser } from "@githost/github-shapes/users";
import {
  get as getTenant,
  members as tenantMembers,
  membersWhich,
  teamMembers as tenantTeamMembers,
  teamNamed,
  teamRepos as tenantTeamRepos,
  teams as tenantTeams,
  viewSources,
} from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { cloneUrl, namesOf, notFound, orgNamed, signedIn } from "./names.ts";
import {
  cursorOf,
  emptyPage,
  idKeyOf,
  keyOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";
import { tenantRepoPage } from "./listing.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  getOrg: 4,
  orgRepos: 2,
  orgMembers: 4,
  orgTeams: 3,
  userOrgs: 2,
  orgMember: 2,
  orgMembership: 2,
  orgTeam: 3,
  orgTeamMembers: 5,
  orgTeamMembership: 3,
  orgTeamRepos: 2,
} as const;

/**
 * The caller's standing in `org`: anonymous callers stand nowhere, with no call; anyone else, a
 * site administrator too, is asked of the org's Tenant (membersWhich: 1 call). The base role is
 * getOrg's to read (only members see it); here it's null.
 */
async function standing(
  deps: Deps,
  org: DirectoryAccount,
): Promise<OrgStanding> {
  const baseRole = null;
  const v = deps.viewer;
  if (v === undefined) return { member: false, role: null, baseRole };
  // The Tenant tells only those inside who's a member, and how the caller itself stands (an agent
  // through its grant and its owner, never a member row of its own); to anyone else it isn't
  // there, which here means the caller isn't one.
  const which = await outsideIsNone(
    membersWhich(deps.tenant, { tenantId: org.id }, { ids: [v.accountId] }),
    null,
  );
  const role = which === null ? null : which.caller;
  return { member: role !== null, role, baseRole };
}

/** What a Tenant read answers, or `none` where the Tenant answers 404: the caller is outside it. */
async function outsideIsNone<T, N>(read: Promise<T>, none: N): Promise<T | N> {
  try {
    return await read;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return none;
    throw e;
  }
}

/**
 * `GET /orgs/:org`, with the caller's standing (members see the base role and their own).
 * Calls: directory accountByLogin, then auth getAccount, Tenant membersWhich and, for a signed-in
 * caller, the Tenant's GET / for the base role, together (4; 2 for an anonymous caller).
 */
export async function getOrg(deps: Deps, login: string) {
  const org = await orgNamed(deps, login);
  const [view, s, base] = await Promise.all([
    getAccount(deps.auth, { accountId: org.id }),
    standing(deps, org),
    deps.viewer === undefined
      ? null
      : outsideIsNone(
          getTenant(deps.tenant, { tenantId: org.id }).then((t) => t.base),
          null,
        ),
  ]);
  return orgShape(
    deps.origin,
    {
      id: org.id,
      login: org.login,
      name: view.name,
      description: view.bio,
      createdAt: view.createdAt,
    },
    { ...s, baseRole: s.member ? base : null },
  );
}

/**
 * `GET /orgs/:org/repos`: the org's repositories the caller reaches (its Tenant ranks them, so
 * members, the base role and outside grants all count there), by name. Calls: directory
 * accountByLogin, then Tenant listRepos (2).
 */
export async function orgRepos(
  deps: Deps,
  login: string,
  q: PageQuery,
): Promise<Page<ReturnType<typeof repoListShape>>> {
  const { limit, skip } = spanOf(q);
  const after = keyOf(q, "name");
  return tenantRepoPage(deps, await orgNamed(deps, login), after, {
    limit,
    skip,
  });
}

/** `?role=` of `GET /orgs/:org/members`. */
export type MemberRoleFilter = "all" | "admin" | "member";

/**
 * `GET /orgs/:org/members`: members see the active members, by id (`admin`: the owners;
 * `member`: the rest, filtered in the Tenant's read, so pages stay full); others see the public
 * ones, and no membership is public here, so their page is empty. `total` is the Tenant's count
 * of the role asked. An owned agent is named `owner/name`. Calls: directory accountByLogin,
 * Tenant membersWhich, Tenant members, then the directory batch of the page's names (4).
 */
export async function orgMembers(
  deps: Deps,
  login: string,
  q: PageQuery & { readonly role?: MemberRoleFilter | undefined },
): Promise<Page<ReturnType<typeof simpleUser>>> {
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  const org = await orgNamed(deps, login);
  if (!(await standing(deps, org)).member) return emptyPage();
  const want = q.role ?? "all";
  const answer = await tenantMembers(
    deps.tenant,
    { tenantId: org.id },
    {
      after,
      limit,
      skip,
      role: want === "all" ? null : want === "admin" ? "owner" : "member",
    },
  );
  const ids = answer.members
    .filter((m) => m.state === "active")
    .map((m) => m.accountId);
  const { accounts } = await namesOf(deps, [], ids);
  const items: ReturnType<typeof simpleUser>[] = [];
  for (const id of ids) {
    const a = accounts.get(id);
    if (a !== undefined) items.push(simpleUser(deps.origin, a));
  }
  return {
    items,
    next: answer.next === null ? null : cursorOf("id", answer.next),
    total: answer.total,
  };
}

/**
 * `GET /orgs/:org/teams`: members only (others 404), by id, with the Tenant's count of them.
 * Calls: directory accountByLogin, Tenant membersWhich, Tenant teams (3).
 */
export async function orgTeams(
  deps: Deps,
  login: string,
  q: PageQuery,
): Promise<Page<ReturnType<typeof teamShape>>> {
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  signedIn(deps);
  const org = await orgNamed(deps, login);
  if (!(await standing(deps, org)).member) throw notFound();
  const answer = await tenantTeams(
    deps.tenant,
    { tenantId: org.id },
    { after, limit, skip },
  );
  return {
    items: answer.teams.map((t) =>
      teamShape(deps.origin, org, {
        id: t.teamId,
        slug: t.slug,
        name: t.name,
        members: t.members,
      }),
    ),
    next: answer.next === null ? null : cursorOf("id", answer.next),
    total: answer.total,
  };
}

/** GitHub's name for a member's role in an org list: "admin" for an owner, as the gateway's. */
const listRole = (
  role: "owner" | "member" | null,
): "admin" | "member" | undefined =>
  role === "owner" ? "admin" : role === "member" ? "member" : undefined;

/**
 * `GET /user/orgs`: the caller's organizations, by id: the sources their home Tenant reads where it
 * knows them as a member (GitHub lists only those; a repository's collaborator isn't one), each with the caller's role as the source last said it. None for an anonymous caller or an agent, which has no home of
 * its own (0 calls). Calls: Tenant viewSources at the caller's home, then directory
 * accountsByIds for the page (2).
 */
export async function userOrgs(
  deps: Deps,
  q: PageQuery,
): Promise<Page<ReturnType<typeof orgListShape>>> {
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  const v = signedIn(deps);
  if (isAgentId(v.accountId)) return emptyPage();
  const { sources } = await viewSources(deps.tenant, {
    tenantId: v.accountId,
  });
  const member = sources.filter((s) => s.role !== null);
  const roles = new Map(member.map((s) => [s.sourceId, s.role]));
  const ids = member
    .map((s) => s.sourceId)
    .filter((id) => id > after)
    .sort((a, b) => a - b);
  const page = ids.slice(skip, skip + limit);
  const orgs = await accountsByIds(deps.directory, page);
  const items: ReturnType<typeof orgListShape>[] = [];
  for (const id of page) {
    const a = orgs.get(id);
    if (a?.type === "Organization")
      items.push(orgListShape(deps.origin, a, listRole(roles.get(id) ?? null)));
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

// ---- one member, one team (members only, as the gateway's v3-orgs.ts needMember) ----

/** A team slug as the Tenant keeps them (its teamOf); anything else names no team. */
const TEAM_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;

/**
 * The org and the person asked about, in one directory query, and of the signed-in caller and that
 * person which are the org's members (one Tenant membersWhich): 404 unless the caller is one, as
 * the gateway's needMember answered, and for no such org; `person` undefined when the login names
 * no user or agent. Anonymous callers are refused 401 before any call. 2 calls.
 */
async function memberAsking(
  deps: Deps,
  orgLogin: string,
  login: string,
): Promise<{
  readonly org: DirectoryAccount;
  readonly person: DirectoryAccount | undefined;
  readonly role: "owner" | "member" | null;
}> {
  const viewer = signedIn(deps);
  const found = await accountsByLogins(deps.directory, [orgLogin, login]);
  const org = found.get(orgLogin.toLowerCase());
  if (org?.type !== "Organization") throw notFound();
  const asked = found.get(login.toLowerCase());
  const person = asked?.type === "Organization" ? undefined : asked;
  const ids = [viewer.accountId];
  if (person !== undefined && person.id !== viewer.accountId)
    ids.push(person.id);
  const which = await membersWhich(deps.tenant, { tenantId: org.id }, { ids });
  // How the caller stands is the Tenant's to say: an agent inside has no member row of its own.
  if (which.caller === null) throw notFound();
  // Who's asked about is by the member rows: an agent reading here isn't a member for that.
  const roleOf = (id: number) =>
    which.owners.includes(id)
      ? "owner"
      : which.members.includes(id)
        ? "member"
        : null;
  return {
    org,
    person,
    role: person === undefined ? null : roleOf(person.id),
  };
}

/**
 * `GET /orgs/:org/members/:username`: true when they're a member (api answers 204), 404 when
 * not; members ask, anyone else 404, anonymous 401. Calls: memberAsking (2).
 */
export async function orgMember(
  deps: Deps,
  orgLogin: string,
  login: string,
): Promise<true> {
  const { role } = await memberAsking(deps, orgLogin, login);
  if (role === null) throw notFound();
  return true;
}

/**
 * `GET /orgs/:org/memberships/:username`: their membership, `admin` for an owner; 404 for one who
 * isn't a member. Members ask, anyone else 404, anonymous 401. Calls: memberAsking (2).
 */
export async function orgMembership(
  deps: Deps,
  orgLogin: string,
  login: string,
) {
  const { org, person, role } = await memberAsking(deps, orgLogin, login);
  if (person === undefined || role === null) throw notFound();
  return orgMembershipShape(deps.origin, org, shapeOf(person), role);
}

/** A directory account as the shapes name it. */
const shapeOf = (a: DirectoryAccount) => ({
  id: a.id,
  login: a.login,
  type: a.type,
});

/**
 * The org, once the signed-in caller is its member (404 otherwise, and for no such org; 401
 * anonymous), and the team `slug` names there with, given `accountId`, whether that account is on
 * it (404 for no such team). The Tenant's by-slug read refuses a non-member too. Calls: directory
 * accountByLogin, Tenant membersWhich, Tenant teamNamed (3).
 */
async function teamAsking(
  deps: Deps,
  orgLogin: string,
  slug: string,
  accountId?: number,
) {
  signedIn(deps);
  if (!TEAM_SLUG.test(slug)) throw notFound();
  const org = await orgNamed(deps, orgLogin);
  if (!(await standing(deps, org)).member) throw notFound();
  const named = await teamNamed(
    deps.tenant,
    { tenantId: org.id },
    slug,
    accountId,
  );
  return { org, ...named };
}

/** A Tenant team as teamShape takes it. */
const teamOf = (t: {
  readonly teamId: number;
  readonly slug: string;
  readonly name: string;
  readonly members: number;
}) => ({ id: t.teamId, slug: t.slug, name: t.name, members: t.members });

/**
 * `GET /orgs/:org/teams/:team_slug`: the team, members only (others 404, anonymous 401). Calls:
 * teamAsking (3).
 */
export async function orgTeam(deps: Deps, orgLogin: string, slug: string) {
  const { org, team } = await teamAsking(deps, orgLogin, slug);
  return teamShape(deps.origin, org, teamOf(team));
}

/** `?role=` of `GET /orgs/:org/teams/:team_slug/members`, GitHub's. */
export type TeamRoleFilter = "all" | "member" | "maintainer";

/**
 * `GET /orgs/:org/teams/:team_slug/members`: the team's members by id, members only (others
 * 404, anonymous 401); `role` `member` or `maintainer` keeps those with that role on the team,
 * filtered in the Tenant's read, so pages stay full. Calls: teamAsking (3), Tenant teamMembers,
 * then the directory batch of the page's names (5).
 */
export async function orgTeamMembers(
  deps: Deps,
  orgLogin: string,
  slug: string,
  q: PageQuery & { readonly role?: TeamRoleFilter | undefined },
): Promise<Page<ReturnType<typeof simpleUser>>> {
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  const { org, team } = await teamAsking(deps, orgLogin, slug);
  const answer = await tenantTeamMembers(
    deps.tenant,
    { tenantId: org.id },
    team.teamId,
    { after, limit, skip },
    q.role === undefined || q.role === "all" ? undefined : q.role,
  );
  const { accounts } = await namesOf(deps, [], answer.accountIds);
  const items: ReturnType<typeof simpleUser>[] = [];
  for (const id of answer.accountIds) {
    const a = accounts.get(id);
    if (a !== undefined) items.push(simpleUser(deps.origin, a));
  }
  return {
    items,
    next: answer.next === null ? null : cursorOf("id", answer.next),
  };
}

/**
 * `GET /orgs/:org/teams/:team_slug/memberships/:username`: their team membership (`active`, with
 * their role on the team, `member` or `maintainer`), 404 when they aren't on the team or there's no such user.
 * Members only (others 404, anonymous 401). An agent goes by its `owner/name`, as PUT takes it. Calls:
 * one directory batch (the org, and the person or the agent), Tenant membersWhich, Tenant teamNamed
 * with the account (3).
 */
export async function orgTeamMembership(
  deps: Deps,
  orgLogin: string,
  slug: string,
  login: string,
) {
  const viewer = signedIn(deps);
  if (!TEAM_SLUG.test(slug)) throw notFound();
  const agentLogin = login.includes("/");
  const [accounts, agents] = await batch(deps.directory, [
    accountsByLoginsQuery(agentLogin ? [orgLogin] : [orgLogin, login]),
    agentsByLoginsQuery(agentLogin ? [login] : []),
  ] as const);
  const org = accounts.find((a) => a.asked === orgLogin.toLowerCase());
  if (org?.type !== "Organization") throw notFound();
  const which = await membersWhich(
    deps.tenant,
    { tenantId: org.id },
    { ids: [viewer.accountId] },
  );
  if (which.caller === null) throw notFound();
  const user = agentLogin
    ? undefined
    : accounts.find((a) => a.asked === login.toLowerCase());
  const agent = agents[0];
  const person =
    user !== undefined && user.type !== "Organization"
      ? { id: user.id, login: user.login }
      : agent !== undefined
        ? { id: agent.id, login: agent.owner + "/" + agent.name }
        : undefined;
  if (person === undefined) throw notFound();
  const { onTeam, role } = await teamNamed(
    deps.tenant,
    { tenantId: org.id },
    slug,
    person.id,
  );
  if (onTeam !== true || role === null) throw notFound();
  return teamMembershipShape(deps.origin, org.login, slug, person.login, role);
}

/**
 * `GET /orgs/:org/teams/:team_slug/repos`: the team's repositories by id, each with the team's role
 * in `permissions` and `role_name`; members only (the Tenant answers anyone else, and an unknown
 * team, 404; anonymous 401). A token limited to some repositories (`only`) lists those alone, as
 * every list does. Calls: directory accountByLogin, Tenant teamRepos (2).
 */
export async function orgTeamRepos(
  deps: Deps,
  orgLogin: string,
  slug: string,
  q: PageQuery,
  only: readonly number[] | "all",
): Promise<Page<ReturnType<typeof repoListShape>>> {
  signedIn(deps);
  const { limit, skip } = spanOf(q);
  const after = idKeyOf(q);
  if (!TEAM_SLUG.test(slug)) throw notFound();
  const org = await orgNamed(deps, orgLogin);
  const answer = await tenantTeamRepos(
    deps.tenant,
    { tenantId: org.id },
    slug,
    { after, limit, skip },
  );
  const owner = { id: org.id, login: org.login, type: org.type };
  return {
    items: answer.repos
      .filter((r) => only === "all" || only.includes(r.repoId))
      .map((r) =>
        repoListShape(
          {
            repoId: r.repoId,
            name: r.name,
            visibility:
              r.visibility === "public" || r.visibility === "internal"
                ? r.visibility
                : "private",
            createdAt: r.createdAt,
            role: r.role,
          },
          {
            origin: deps.origin,
            owner,
            cloneUrl: cloneUrl(deps.origin, org.login, r.name),
          },
        ),
      ),
    next: answer.next === null ? null : cursorOf("id", answer.next),
  };
}
