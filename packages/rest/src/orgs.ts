// Organizations (docs/api/v3.md): `GET /orgs/:org`, its repositories, members and teams, and
// `GET /user/orgs`, ported from the gateway's api/v3-accounts.ts. An org's profile is its Account
// object's; its membership, teams and base role are its Tenant's (`t<orgId>`), never the Account's.

import { getAccount } from "@githost/auth/account-client";
import {
  accountsByIds,
  isAgentId,
  type DirectoryAccount,
} from "@githost/directory/read";
import {
  orgListShape,
  orgShape,
  teamShape,
  type OrgStanding,
} from "@githost/github-shapes/orgs";
import type { repoListShape } from "@githost/github-shapes/repos";
import { simpleUser } from "@githost/github-shapes/users";
import {
  get as getTenant,
  members as tenantMembers,
  membersWhich,
  teams as tenantTeams,
  viewSources,
} from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { namesOf, notFound, orgNamed } from "./names.ts";
import {
  cursorOf,
  emptyPage,
  idKeyOf,
  keyOf,
  limitOf,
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
  const which = await membersWhich(
    deps.tenant,
    { tenantId: org.id },
    { ids: [v.accountId] },
  );
  const role = which.owners.includes(v.accountId)
    ? "owner"
    : which.members.includes(v.accountId)
      ? "member"
      : null;
  return { member: role !== null, role, baseRole };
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
      : getTenant(deps.tenant, { tenantId: org.id }).then((t) => t.base),
  ]);
  return orgShape(
    deps.origin,
    {
      id: org.id,
      login: org.login,
      name: view.name,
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
  const limit = limitOf(q);
  const after = keyOf(q, "name");
  return tenantRepoPage(deps, await orgNamed(deps, login), after, limit);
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
  const limit = limitOf(q);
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
  const limit = limitOf(q);
  const after = idKeyOf(q);
  const org = await orgNamed(deps, login);
  if (!(await standing(deps, org)).member) throw notFound();
  const answer = await tenantTeams(
    deps.tenant,
    { tenantId: org.id },
    { after, limit },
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
 * `GET /user/orgs`: the caller's organizations, by id: the sources their home Tenant reads
 * (each org they're a member of), each with the caller's role as the source last said it. None for an anonymous caller or an agent, which has no home of
 * its own (0 calls). Calls: Tenant viewSources at the caller's home, then directory
 * accountsByIds for the page (2).
 */
export async function userOrgs(
  deps: Deps,
  q: PageQuery,
): Promise<Page<ReturnType<typeof orgListShape>>> {
  const limit = limitOf(q);
  const after = idKeyOf(q);
  const v = deps.viewer;
  if (v === undefined || isAgentId(v.accountId)) return emptyPage();
  const { sources } = await viewSources(deps.tenant, {
    tenantId: v.accountId,
  });
  const roles = new Map(sources.map((s) => [s.sourceId, s.role]));
  const ids = sources
    .map((s) => s.sourceId)
    .filter((id) => id > after)
    .sort((a, b) => a - b);
  const page = ids.slice(0, limit);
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
      ids.length > limit && last !== undefined ? cursorOf("id", last) : null,
  };
}
