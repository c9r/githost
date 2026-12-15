// GitHub's users and organizations, read side (/api/v3; docs/api/v3.md, "REST API v3"): profiles,
// an account's repositories, an org's members and teams. Data: Account DOs (profile, members,
// teams; accounts/account.ts) and the directory's index (repositories the viewer reads). Every
// handler makes at most 3 subrequests of its own, named on each (plus the router's one to
// authenticate a caller); every list is one bounded DO call.
import type { AccountInfo, Narrowed } from "../accounts/account";
import { repoNames } from "../accounts/grant";
import { grantJson } from "../accounts/grant";
import { ensureAcceptanceOrg } from "../accounts/create";
import {
  ACCEPTANCE_ORG,
  parseRepo,
  validAccountLogin,
} from "../accounts/names";
import { rank, type Role } from "../auth/actions";
import { tokenHandles } from "../auth/can";
import { grantIds } from "../auth/authorize";
import { type Env, accountStub, accountStubByLogin } from "../env";
import type { RepoListItem } from "../events/feed";
import type { AccountRef, Principal } from "../directory/directory";
import {
  fullUser,
  iso,
  nodeId,
  provisionalId,
  repoShape,
  simpleUser,
  textOrNull,
} from "./shapes";
import {
  ghFail,
  ghJson,
  keyPage,
  keyPageResponse,
  keyPaging,
  pageResponse,
  paging,
  type Route,
  type V3Ctx,
} from "./v3";
import { param } from "./param";
import { lookupAccounts } from "../registry-client";
import { tenantStub } from "../env";
import { homeOf, homeTenant, tenantOfAccount } from "../events/tenant-reads";

/** An account's profile, or 404. The built-in org is made on first use. 1 call (2 for it). */
export async function profile(env: Env, login: string): Promise<AccountInfo> {
  const builtIn = login.toLowerCase() === ACCEPTANCE_ORG;
  if (!validAccountLogin(login) && !builtIn) return ghFail(404, "Not Found");
  if (builtIn) await ensureAcceptanceOrg(env);
  return (
    (await accountStubByLogin(env, login).profile()) ?? ghFail(404, "Not Found")
  );
}

const userOf = (a: AccountInfo) => ({
  id: a.id,
  login: a.login,
  type: a.type,
  siteAdmin: a.siteAdmin,
  name: textOrNull(a.name),
  createdAt: a.createdAt,
  owner: a.owner,
  ownerType: a.ownerType,
});

/** GitHub's organization; members also see `default_repository_permission` and our `viewer_role`. */
export function orgShape(
  origin: string,
  a: AccountInfo,
  view: { member: boolean; role: string | null },
) {
  const api = `${origin}/api/v3/orgs/${encodeURIComponent(a.login)}`;
  return {
    login: a.login,
    id: a.id,
    node_id: nodeId("O", a.id),
    url: api,
    repos_url: `${api}/repos`,
    events_url: `${api}/events`,
    hooks_url: `${api}/hooks`,
    issues_url: `${api}/issues`,
    members_url: `${api}/members{/member}`,
    public_members_url: `${api}/public_members{/member}`,
    avatar_url: `${origin}/avatars/${encodeURIComponent(a.login)}`,
    description: null,
    name: textOrNull(a.name),
    company: null,
    blog: "",
    location: null,
    email: null,
    is_verified: false,
    has_organization_projects: false,
    has_repository_projects: false,
    public_repos: 0,
    public_gists: 0,
    followers: 0,
    following: 0,
    html_url: `${origin}/${encodeURIComponent(a.login)}`,
    created_at: iso(a.createdAt),
    updated_at: iso(a.createdAt),
    type: "Organization",
    ...(view.member
      ? {
          default_repository_permission: a.baseRole ?? "none",
          members_can_create_repositories: false,
          // Ours: the caller's role in the org, "owner" or "member".
          viewer_role: view.role,
        }
      : {}),
  };
}

/**
 * A team's id: the org's id and the team's own never-reused number (accounts/account.ts `tid`),
 * as one integer, so it is unique across orgs and stable for the team's life.
 */
export const teamId = (orgId: number, tid: number) => orgId * 1_000_000 + tid;

export function teamShape(
  origin: string,
  org: AccountInfo,
  t: { id: number; slug: string; name: string; members: number },
) {
  const api = `${origin}/api/v3/orgs/${encodeURIComponent(org.login)}/teams/${encodeURIComponent(t.slug)}`;
  // Every team has its tid: the Account DO's migration numbered the teams made before tids were.
  const id = teamId(org.id, t.id);
  return {
    id,
    node_id: nodeId("T", id),
    url: api,
    html_url: `${origin}/orgs/${encodeURIComponent(org.login)}/teams/${encodeURIComponent(t.slug)}`,
    name: t.name,
    slug: t.slug,
    description: null,
    privacy: "closed",
    notification_setting: "notifications_enabled",
    permission: "pull",
    members_url: `${api}/members{/member}`,
    repositories_url: `${api}/repos`,
    parent: null,
    members_count: t.members,
  };
}

/** The org and the caller's standing in it. 2 calls in sequence (3 on the built-in org's first use). */
export async function orgView(c: V3Ctx, org: string) {
  return standing(c, await profile(c.env, org));
}

/** The caller's standing in an org whose profile is in hand. 1 call (none for anonymous callers and site admins). */
async function standing(c: V3Ctx, a: AccountInfo) {
  if (a.type !== "Organization") ghFail(404, "Not Found");
  const s = c.subject;
  const v =
    s.type === "Anonymous" || s.siteAdmin
      ? null
      : await accountStub(c.env, a).ownerView(s.login);
  const role = s.siteAdmin ? "owner" : (v?.membership?.role ?? null);
  return { org: a, member: role !== null, role };
}

// ---- repositories ----

const ROLE: Record<string, Role> = {
  admin: "admin",
  writer: "write",
  reader: "read",
};

type Row = Omit<RepoListItem, "role"> & {
  visibility?: string;
  role: string | null;
};

/**
 * One page of repositories the viewer reads, by name: one Tenant DO (1 call; + 1 directory query for another owner's). With `owner`, that
 * account's (its public ones too); without, those the caller reads directly. Pages follow `after`
 * (the last name of the page before) in the Link's `next`, so a deep page costs what the first
 * does; `page` alone reaches the first 1000.
 */
async function repoList(
  c: V3Ctx,
  p: Principal | null,
  owner?: AccountInfo,
  view: Reach = { all: false, floor: null },
): Promise<Response> {
  const pg = paging(c.url);
  if (p === null && owner === undefined) return pageResponse(c, pg, [], false);
  const after = c.url.searchParams.get("after") ?? "";
  const skip = after === "" ? (pg.page - 1) * pg.perPage : 0;
  if (skip > 1000) ghFail(422, "follow the Link header's next to page further");
  // A fine-grained token's repository list narrows it (the Tenant DO filters, in the same query).
  const reader = {
    name: p?.name ?? "",
    admin: p?.admin ?? false,
    repos: tokenHandles(c.subject.token),
    grant: grantIds(c.subject),
    home: homeOf(c.subject),
  };
  // The owner's tenant (its repositories), or the caller's home (theirs, and what's fed to it).
  const t =
    owner === undefined
      ? await homeTenant(c.env, reader)
      : await tenantOfAccount(c.env, owner);
  const rows: Row[] =
    t === undefined
      ? []
      : owner === undefined
        ? await tenantStub(c.env, t).repoPage(
            reader,
            after,
            skip + pg.perPage + 1,
          )
        : await tenantStub(c.env, t).ownerRepoPage(
            reader,
            owner.login,
            view.all,
            after,
            skip + pg.perPage + 1,
          );
  const page = rows.slice(skip, skip + pg.perPage);
  const more = rows.length > skip + pg.perPage;
  // Owners' ids: the account in hand, else one D1 query for the page's owners.
  const owners =
    owner === undefined
      ? await ownerIds(
          c,
          page.map((r) => parseRepo(r.name)!.owner),
        )
      : null;
  const items = page.map((r) => repoItem(c, r, owner, view.floor, owners));
  const res = pageResponse(c, pg, items, more);
  const link = res.headers.get("link");
  const last = page.at(-1);
  if (more && link !== null && last !== undefined)
    res.headers.set(
      "link",
      link.replace(/<([^>]*)>; rel="next"/, (_m, u: string) => {
        const n = new URL(u);
        n.searchParams.set("after", last.name);
        return `<${n.href}>; rel="next"`;
      }),
    );
  return res;
}

/** Directory ids and types of `logins` (≤ 100), by lowercased login. 1 call (none for none). */
export async function ownerIds(
  c: V3Ctx,
  logins: string[],
): Promise<Map<string, AccountRef>> {
  const uniq = [...new Set(logins.map((l) => l.toLowerCase()))];
  if (uniq.length === 0) return new Map();
  return new Map(
    (await lookupAccounts(c.env, uniq)).map((a) => [a.login.toLowerCase(), a]),
  );
}

function repoItem(
  c: V3Ctx,
  r: Row,
  owner: AccountInfo | undefined,
  floor: Role | null,
  owners: Map<string, AccountRef> | null,
) {
  const rn = parseRepo(r.name)!;
  const pub = r.visibility === "public";
  const base: Role | null = floor ?? (pub ? "read" : null);
  const direct = r.role === null ? null : (ROLE[r.role] ?? null);
  const role =
    direct === null
      ? base
      : base === null
        ? direct
        : rank(direct) >= rank(base)
          ? direct
          : base;
  const o = owners?.get(rn.owner.toLowerCase());
  const ownerType =
    owner !== undefined
      ? owner.type
      : rn.owner.toLowerCase() === ACCEPTANCE_ORG
        ? "Organization"
        : "User";
  return repoShape(c.origin, {
    id: r.id ?? undefined,
    owner:
      owner !== undefined
        ? { id: owner.id, login: owner.login, type: owner.type }
        : {
            id: o?.id,
            login: o?.login ?? rn.owner,
            type: o?.type ?? ownerType,
          },
    name: rn.name,
    description: r.description ?? null,
    // `/user/repos` rows don't carry visibility; those are repositories granted to the caller.
    visibility: pub ? "public" : "private",
    defaultBranch: r.defaultBranch,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt ?? r.createdAt,
    pushedAt: r.lastPush?.at ?? null,
    role,
    cloneUrl: `${c.origin}${rn.handle === rn.name ? `/${rn.name}` : `/${rn.owner}/${rn.name}`}.git`,
  });
}

/** `GET /user/repos`: the caller's readable repositories. 1 call. */
const listUserRepos = (c: V3Ctx) => repoList(c, c.principal);

/**
 * What the viewer reads of an account's repositories: all of them (their own account; an org
 * they own, or whose base role reaches them), at least at `floor`; otherwise those granted to
 * them directly, and the public ones.
 */
interface Reach {
  all: boolean;
  floor: Role | null;
}

/** `GET /users/:username/repos` (an org's too, as GitHub). 2 calls (3 for an org). */
async function listAccountRepos(c: V3Ctx): Promise<Response> {
  const a = await profile(c.env, param(c, "username"));
  if (a.type === "Organization") return orgRepos(c, a);
  const self =
    c.principal !== null &&
    c.principal.name.toLowerCase() === a.login.toLowerCase();
  return repoList(c, c.principal, a, {
    all: self,
    floor: self ? "admin" : null,
  });
}

/** `GET /orgs/:org/repos`. 3 calls (4 on the built-in org's first use). */
async function listOrgRepos(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  return orgRepos(c, v.org, v);
}

async function orgRepos(
  c: V3Ctx,
  org: AccountInfo,
  known?: Awaited<ReturnType<typeof orgView>>,
): Promise<Response> {
  const v = known ?? (await standing(c, org));
  const floor: Role | null =
    v.role === "owner" ? "admin" : v.member ? org.baseRole : null;
  return repoList(c, c.principal, org, { all: floor !== null, floor });
}

// ---- users and organizations ----

/** `GET /users/:username` (users, Bots, organizations). 1 call. */
async function getUserByLogin(c: V3Ctx): Promise<Response> {
  const a = await profile(c.env, param(c, "username"));
  if (a.type === "Organization")
    return ghJson(orgShape(c.origin, a, { member: false, role: null }));
  return ghJson({
    ...fullUser(c.origin, userOf(a)),
    ...(a.type === "Bot" ? await agentTree(c, a) : {}),
  });
}

/**
 * Ours, on an agent (V2, docs/api/accounts.md "Agents"): its creator and chain for anyone who sees it; its
 * grant and where its chain narrowed what it held only for itself, its chain, its owner and site
 * administrators (they name repositories). One D1 query when its grant lists repositories.
 */
async function agentTree(
  c: V3Ctx,
  a: AccountInfo & {
    narrowed?: Narrowed[];
    narrowedMore?: boolean | undefined;
    cascade?: unknown;
  },
) {
  const s = c.subject;
  const chain = a.chain.map((l) => ({
    login: l.login,
    id: l.id,
    type: l.type,
  }));
  // V2-3: a retired agent says so. A cascade (V2-3's move up, or V2-2's revoke) shows how far it has got while it runs.
  const retired = a.retiredAt === null ? {} : { retired_at: iso(a.retiredAt) };
  // V2-2: an org's agent whose creator left the org says so, until it's adopted.
  const out = {
    creator:
      a.creator === null ? null : { login: a.creator.login, id: a.creator.id },
    chain,
    ...retired,
    cascade: a.cascade ?? null,
    stopped: a.stopped ?? null,
  };
  const near =
    s.type !== "Anonymous" &&
    (s.siteAdmin ||
      s.id === a.id ||
      s.id === a.ownerId ||
      chain.some((l) => l.id === s.id));
  if (!near) return out;
  const names =
    a.grant !== null && a.grant.repositories !== "all"
      ? await repoNames(c.env, a.grant.repositories)
      : new Map<number, string>();
  return {
    ...out,
    grant: grantJson(a.grant, names),
    narrowed: (a.narrowed ?? []).map((n) => ({
      repository: n.repo,
      was: n.was,
      now: n.now,
      limited_by: n.by,
      at: iso(n.at),
    })),
    ...(a.narrowedMore === true ? { narrowed_truncated: true } : {}),
  };
}

/** `GET /orgs/:org`. 2 calls. */
async function getOrg(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  return ghJson(orgShape(c.origin, v.org, v));
}

/**
 * `GET /orgs/:org/members?role=all|admin|member`. Members see every member; others see the
 * public ones, and no membership is public here, so their list is empty. 3 calls; the first 1000
 * (of the role asked for), and a page past them is refused with 422 saying so.
 */
async function listMembers(c: V3Ctx): Promise<Response> {
  const want = c.url.searchParams.get("role") ?? "all";
  if (want !== "all" && want !== "admin" && want !== "member")
    ghFail(422, "role must be all, admin or member");
  const v = await orgView(c, param(c, "org"));
  const p = paging(c.url);
  if (!v.member) return pageResponse(c, p, [], false);
  const end = p.page * p.perPage;
  if (end > 1000) ghFail(422, "only the first 1000 members are listed");
  // `role` filters in the read, so owners are counted and paged however many members come first;
  // up to 1001 of them, so the total is exact through 1000.
  const rows = await accountStub(c.env, v.org).members(
    "",
    1001,
    want === "all" ? undefined : want === "admin" ? "owner" : "member",
  );
  const slice = rows.slice((p.page - 1) * p.perPage, end);
  const ids = new Map(
    (slice.length > 0
      ? await lookupAccounts(
          c.env,
          slice.map((m) => m.login),
        )
      : []
    ).map((a) => [a.login.toLowerCase(), a]),
  );
  const page = slice.map((m) => {
    const a = ids.get(m.login.toLowerCase());
    return simpleUser(c.origin, {
      login: m.login,
      id: a?.id,
      type: a?.type === "Bot" ? "Bot" : "User",
      owner: a?.owner ?? null,
      ownerType: a?.ownerType ?? null,
    });
  });
  // Every member of the role read (up to 1000): the total is exact, so the Link has `last` and the
  // answer x-total-count. Past 1000 it's unknown, and only `next` says there's more.
  return pageResponse(
    c,
    p,
    page,
    rows.length > end,
    rows.length <= 1000 ? rows.length : undefined,
  );
}

/** `GET /orgs/:org/teams` (members; others 404), by slug, a page read from the org (keyPaging). 3 calls. */
async function listTeams(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  if (!v.member) ghFail(404, "Not Found");
  const p = keyPaging(c.url);
  const { rows, total } = await accountStub(c.env, v.org).teamsPage(
    p.after,
    p.perPage + 1,
    p.offset,
  );
  const { page, next } = keyPage(rows, p, (t) => t.slug);
  return keyPageResponse(
    c,
    p,
    page.map((t) => teamShape(c.origin, v.org, t)),
    next,
    total,
  );
}

/**
 * `GET /user/orgs`: the caller's organizations, by login (a page of the copy on the caller's own
 * Account DO; keyPaging), with their directory ids. 2 calls in sequence.
 */
async function listUserOrgs(c: V3Ctx): Promise<Response> {
  const p = keyPaging(c.url);
  const login = c.auth?.account?.login;
  if (login === undefined) return keyPageResponse(c, p, [], null);
  const { page: slice, next } = keyPage(
    await accountStubByLogin(c.env, login).memberships(
      p.after,
      p.perPage + 1,
      p.offset,
    ),
    p,
    (m) => m.org.toLowerCase(),
  );
  const ids = await ownerIds(
    c,
    slice.map((m) => m.org),
  );
  return keyPageResponse(
    c,
    p,
    slice.map((m) => {
      const a = ids.get(m.org.toLowerCase());
      const api = `${c.origin}/api/v3/orgs/${encodeURIComponent(a?.login ?? m.org)}`;
      return {
        login: a?.login ?? m.org,
        id: a?.id ?? provisionalId(m.org),
        node_id: nodeId("O", a?.id ?? provisionalId(m.org)),
        url: api,
        repos_url: `${api}/repos`,
        events_url: `${api}/events`,
        hooks_url: `${api}/hooks`,
        issues_url: `${api}/issues`,
        members_url: `${api}/members{/member}`,
        public_members_url: `${api}/public_members{/member}`,
        avatar_url: `${c.origin}/avatars/${encodeURIComponent(a?.login ?? m.org)}`,
        description: null,
        // Ours: the caller's role in the org, GitHub's names ("admin" for owners).
        role: m.role === "owner" ? "admin" : "member",
      };
    }),
    next,
  );
}

export const routes: Route[] = [
  {
    method: "GET",
    pattern: "/user/repos",
    action: "user",
    handler: listUserRepos,
  },
  {
    method: "GET",
    pattern: "/user/orgs",
    action: "user",
    handler: listUserOrgs,
  },
  {
    method: "GET",
    pattern: "/users/:username",
    action: "any",
    handler: getUserByLogin,
  },
  {
    method: "GET",
    pattern: "/users/:username/repos",
    action: "any",
    handler: listAccountRepos,
  },
  { method: "GET", pattern: "/orgs/:org", action: "any", handler: getOrg },
  {
    method: "GET",
    pattern: "/orgs/:org/repos",
    action: "any",
    handler: listOrgRepos,
  },
  {
    method: "GET",
    pattern: "/orgs/:org/members",
    action: "any",
    handler: listMembers,
  },
  {
    method: "GET",
    pattern: "/orgs/:org/teams",
    action: "user",
    handler: listTeams,
  },
];
