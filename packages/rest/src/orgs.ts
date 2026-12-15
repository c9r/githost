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
  members as tenantMembers,
  membersWhich,
  teams as tenantTeams,
  viewSources,
} from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { notFound, orgNamed, shapeAccount } from "./names.ts";
import {
  cursorOf,
  emptyPage,
  idKeyOf,
  limitOf,
  type Page,
  type PageQuery,
} from "./page.ts";
import { tenantRepoPage } from "./listing.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  getOrg: 3,
  orgRepos: 2,
  orgMembers: 4,
  orgTeams: 3,
  userOrgs: 2,
} as const;

/**
 * The caller's standing in `org`. Site administrators stand as owners and anonymous callers
 * nowhere, with no call; anyone else is asked of the org's Tenant (membersWhich: 1 call).
 */
async function standing(
  deps: Deps,
  org: DirectoryAccount,
): Promise<OrgStanding> {
  // The Tenant has no read of its base role yet (only PUT /reach/base), so members see "none".
  const baseRole = null;
  const v = deps.viewer;
  if (v === undefined) return { member: false, role: null, baseRole };
  if (v.siteAdmin) return { member: true, role: "owner", baseRole };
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
 * Calls: directory accountByLogin, then auth getAccount and Tenant membersWhich (3).
 */
export async function getOrg(deps: Deps, login: string) {
  const org = await orgNamed(deps, login);
  const [view, s] = await Promise.all([
    getAccount(deps.auth, { accountId: org.id }),
    standing(deps, org),
  ]);
  return orgShape(
    deps.origin,
    {
      id: org.id,
      login: org.login,
      name: view.name,
      createdAt: view.createdAt,
    },
    s,
  );
}

/**
 * `GET /orgs/:org/repos`: the org's repositories the caller reaches (its Tenant ranks them, so
 * members, the base role and outside grants all count there), by id. Calls: directory
 * accountByLogin, then Tenant listRepos (2).
 */
export async function orgRepos(
  deps: Deps,
  login: string,
  q: PageQuery,
): Promise<Page<ReturnType<typeof repoListShape>>> {
  const limit = limitOf(q);
  const after = idKeyOf(q);
  return tenantRepoPage(deps, await orgNamed(deps, login), after, limit);
}

/** `?role=` of `GET /orgs/:org/members`. */
export type MemberRoleFilter = "all" | "admin" | "member";

/**
 * `GET /orgs/:org/members`: members see the active members, by id (`admin`: the owners;
 * `member`: the rest); others see the public ones, and no membership is public here, so their
 * page is empty. Calls: directory accountByLogin, Tenant membersWhich, Tenant members, then
 * directory accountsByIds for the page (4).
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
    { after, limit },
  );
  // The Tenant pages every membership; the role is filtered here, so a page may come up short.
  const ids = answer.members
    .filter(
      (m) =>
        m.state === "active" &&
        (want === "all" || (want === "admin") === (m.role === "owner")),
    )
    .map((m) => m.accountId);
  const people = await accountsByIds(deps.directory, ids);
  const items: ReturnType<typeof simpleUser>[] = [];
  for (const id of ids) {
    const a = people.get(id);
    if (a !== undefined) items.push(simpleUser(deps.origin, shapeAccount(a)));
  }
  return {
    items,
    next: answer.next === null ? null : cursorOf("id", answer.next),
  };
}

/**
 * `GET /orgs/:org/teams`: members only (others 404), by id. Calls: directory accountByLogin,
 * Tenant membersWhich, Tenant teams (3).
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
        // The Tenant's team page doesn't count members.
        members: null,
      }),
    ),
    next: answer.next === null ? null : cursorOf("id", answer.next),
  };
}

/**
 * `GET /user/orgs`: the caller's organizations, by id: the sources their home Tenant reads
 * (each org they're a member of). None for an anonymous caller or an agent, which has no home of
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
  const ids = sources
    .map((s) => s.sourceId)
    .filter((id) => id > after)
    .sort((a, b) => a - b);
  const page = ids.slice(0, limit);
  const orgs = await accountsByIds(deps.directory, page);
  const items: ReturnType<typeof orgListShape>[] = [];
  for (const id of page) {
    const a = orgs.get(id);
    if (a?.type === "Organization") items.push(orgListShape(deps.origin, a));
  }
  const last = page.at(-1);
  return {
    items,
    next:
      ids.length > limit && last !== undefined ? cursorOf("id", last) : null,
  };
}
