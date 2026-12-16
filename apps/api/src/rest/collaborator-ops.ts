// A collaborator's role on a repository, as GitHub reads it (main's api/v3-repos.ts isCollaborator
// and collaboratorPermission): `GET /repos/:o/:r/collaborators/:username` (204 or 404) and
// `.../permission`. The owner's Tenant says the roles (POST /reach/roles, S(repo, reach) on the
// caller's seal), bounded by the viewer as GitHub's collaborator permission is: their own role on a
// repository they read, anyone's on one they write. An agent's role is the lowest over it and its
// chain, as the gateway's roleOfLogin judged it; its chain comes from its Account. And the teams
// granted a repository (`GET /repos/:o/:r/teams`, main's listRepoTeams), a page of the org
// Tenant's grants; and one team's grant on one repository by GitHub's org paths
// (`/orgs/:org/teams/:team_slug/repos/:o/:r`: GET 204 or 404, PUT, DELETE), the Tenant's by slug.
//
// Subrequests, fixed (routes.ts): the caller (CALLER_CALLS), the repository and the login (one
// directory batch), an agent's chain from its Account (1, for an agent only), the Tenant's roles (1).
// The permission of an agent its chain limits also reads who they are (1, the directory).
// The teams: the repository (1), then the Tenant's page (1), or for a repository no org owns, Repo's
// GET / to say whether the caller reads it (1). A team's grant: the repository (1), the Tenant (1).
import { getReach as accountReach } from "@githost/auth/session-client";
import { isAgentId, repoAndLogins, repoByName } from "@githost/directory/read";
import { teamShape } from "@githost/github-shapes/orgs";
import { simpleUser } from "@githost/github-shapes/users";
import { permissionsOf } from "@githost/github-shapes/permissions";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";
import { cursorOf, keyOf, limitOf } from "@githost/rest/page";
import { onlyFields } from "@githost/rest/body";
import { json, linkedResponse, pageQueryOf } from "./rest-http.ts";
import type { Deps } from "@githost/rest/deps";
import { namesOf } from "@githost/rest/names";

/** Each route's subrequests past the caller's. */
const BOUNDS = {
  getAssignee: 4,
  getCollaborator: 4,
  getCollaboratorPermission: 4,
  getRepoTeams: 2,
  teamRepo: 2,
} as const;

/** GitHub's name for a role on a team's grant (`permission`). */
const TEAM_PERMISSION: Readonly<Record<Role, string>> = {
  read: "pull",
  triage: "triage",
  write: "push",
  maintain: "maintain",
  admin: "admin",
};

type Role = TenantClient.Reach.Role;

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** Roles from lowest to highest: GitHub's five. */
const ROLES: readonly Role[] = ["read", "triage", "write", "maintain", "admin"];
const rankOf = (role: Role | undefined): number =>
  role === undefined ? -1 : ROLES.indexOf(role);

/** GitHub's legacy `permission`: admin, write or read, or none. */
function legacyPermission(role: Role | null): string {
  if (role === null) return "none";
  if (role === "admin") return "admin";
  return rankOf(role) >= rankOf("write") ? "write" : "read";
}

interface Found {
  readonly account: {
    readonly id: number;
    readonly login: string;
    readonly type: "User" | "Organization" | "Bot";
  };
  /** Their role on the repository from a grant, a membership or a team; null for none. */
  readonly role: Role | null;
  /** Where their writes are kept to some branches or paths: a write must pass every one. */
  readonly limits: readonly Limit[];
  /** The link of an agent's chain whose lower role caps it here; undefined when none does. */
  readonly cappedBy:
    | { readonly id: number; readonly role: Role | null }
    | undefined;
  readonly deps: Deps;
  /** The public origin answers' URLs start with. */
  readonly origin: string;
}

/** One limit on writes, by whose it is: the account's own grant or role, or a link of its chain's. */
interface Limit {
  readonly id: number;
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

/**
 * `login`'s role on `owner/name`, as the viewer may know it: 401 for a stranger, 404 for a
 * repository the viewer can't read or a login no one has, 403 for a reader asking about someone
 * else (GitHub: push access is needed to see another's permission).
 */
async function roleOfLogin(
  call: RestCall,
  owner: string,
  name: string,
  login: string,
  /** Whether a reader may ask of another (GitHub's assignee check); otherwise write access. */
  readers: boolean = false,
): Promise<Found> {
  const { env, request } = call;
  const deps = await depsOf(call);
  const seal = deps.auth.token;
  if (deps.viewer === undefined || seal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  const viewer = deps.viewer.accountId;
  const rid = request.headers.get("cf-ray") ?? crypto.randomUUID();
  const now = Date.now();
  const found = await repoAndLogins(deps.directory, owner, name, [login]);
  const repo = found.repo;
  if (repo === undefined || isAgentId(repo.ownerId)) throw notFound();
  const k = login.toLowerCase();
  const person = found.accounts.get(k);
  const agent = found.agents.get(k);
  const account =
    person !== undefined
      ? { id: person.id, login: person.login, type: person.type }
      : agent !== undefined
        ? { id: agent.id, login: agent.login, type: "Bot" as const }
        : undefined;
  // An agent's role is capped by its chain's (the gateway's roleOfLogin).
  const reach =
    agent === undefined
      ? undefined
      : await accountReach(
          {
            AccountDomain: env.AccountDomain,
            token: await serviceClaim(
              env.SERVICE_KEYS,
              {
                callee: "auth",
                purpose: "reach",
                acting: { kind: "on", seal },
                rid,
              },
              now,
            ),
          },
          { accountId: agent.id },
        );
  const chain = (reach?.chain ?? []).slice(
    0,
    TenantClient.Reach.MAX_ROLES_ACCOUNTS - 2,
  );
  const asked = account === undefined ? [] : [account.id, ...chain];
  const { roles } = await TenantClient.roles(
    {
      TenantDomain: env.TenantDomain,
      token: await serviceClaim(
        env.SERVICE_KEYS,
        { callee: "repo", purpose: "reach", acting: { kind: "on", seal }, rid },
        now,
      ),
    },
    { tenantId: repo.ownerId },
    {
      repos: [repo.id],
      accounts: [viewer, ...asked],
      granted: true,
      limits: true,
      chains: TenantClient.Reach.chainsOf(asked),
    },
  );
  const roleOf = (id: number): number =>
    rankOf(roles.find((r) => r.accountId === id)?.role);
  // The viewer reads the repository by a grant, or by its openness: the granted-only read leaves
  // the latter out, so a viewer with no granted role is asked again only through GET / below.
  const viewerRank = roleOf(viewer);
  if (viewerRank < 0) {
    const view = await deps.repo.get({ repoId: repo.id });
    // Roles are asked as the caller, never as the visitor its token or grant leaves it here.
    if (view.visitor === true)
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "This token or grant doesn't include this repository",
      });
  }
  if (account === undefined) throw notFound();
  if (!readers && account.id !== viewer && viewerRank < rankOf("write"))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Must have push access to view collaborator permission.",
    });
  const roleAt = (rank: number): Role | null =>
    rank < 0 ? null : (ROLES[rank] ?? null);
  // An agent asking of itself hears its own role with its chain and grant counted already
  // (reach-ops.ts rolesSeen), and its chain's only when it writes.
  const self = account.id === viewer;
  const own = roleOf(account.id);
  const capped = chain
    .filter((id) => !self || roles.some((r) => r.accountId === id))
    .map((id) => ({ id, rank: roleOf(id) }))
    .reduce<{ id: number; rank: number } | undefined>(
      (low, link) => (link.rank < (low?.rank ?? own) ? link : low),
      undefined,
    );
  const grant = reach?.grant ?? null;
  // Outside its grant's repositories an agent has no role, whatever someone gave it here.
  const within =
    grant === null || grant.repos === "all" || grant.repos.includes(repo.id);
  const rank = within ? (capped?.rank ?? own) : -1;
  const limits: Limit[] = [
    ...(grant === null
      ? []
      : [{ id: account.id, refs: grant.refs, paths: grant.paths }]),
    ...roles
      .filter((r) => asked.includes(r.accountId))
      .map((r) => ({
        id: r.accountId,
        refs: r.refs ?? null,
        paths: r.paths ?? null,
      })),
  ].filter((l) => l.refs !== null || l.paths !== null);
  return {
    account,
    role: roleAt(rank),
    limits: rank >= rankOf("write") ? limits : [],
    cappedBy:
      capped === undefined
        ? undefined
        : { id: capped.id, role: roleAt(capped.rank) },
    deps,
    origin: deps.origin,
  };
}

/**
 * @route GET /api/v3/repos/:owner/:repo/assignees/:assignee
 * 204 when the login may be assigned (a role of triage or more, an agent's capped by its chain's),
 * 404 otherwise; any reader may ask, as on GitHub.
 */
async function getAssignee(
  call: RestCall,
  owner: string,
  name: string,
  login: string,
): Promise<Response> {
  const { role } = await roleOfLogin(call, owner, name, login, true);
  if (rankOf(role ?? undefined) < rankOf("triage")) throw notFound();
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/repos/:owner/:repo/collaborators/:username */
async function getCollaborator(
  call: RestCall,
  owner: string,
  name: string,
  username: string,
): Promise<Response> {
  const { role } = await roleOfLogin(call, owner, name, username);
  if (role === null) throw notFound();
  return new Response(null, { status: 204 });
}

/**
 * @route GET /api/v3/repos/:owner/:repo/collaborators/:username/permission
 * GitHub's, and ours beside it: `limits`, the branches and paths their writes are kept to, and for
 * an agent `limited_by`, whose role caps it. A role alone reads as more than they can do.
 */
async function getCollaboratorPermission(
  call: RestCall,
  owner: string,
  name: string,
  username: string,
): Promise<Response> {
  const { account, role, limits, cappedBy, deps, origin } = await roleOfLogin(
    call,
    owner,
    name,
    username,
  );
  const others = [
    ...limits.map((l) => l.id),
    ...(cappedBy === undefined ? [] : [cappedBy.id]),
  ].filter((id) => id !== account.id);
  const names =
    others.length === 0
      ? undefined
      : (await namesOf(deps, [], others)).accounts;
  const loginOf = (id: number): string =>
    id === account.id ? account.login : (names?.get(id)?.login ?? "ghost");
  return json({
    permission: legacyPermission(role),
    role_name: role ?? "none",
    limits: limits.map((l) => ({
      login: loginOf(l.id),
      ref_patterns: l.refs,
      paths: l.paths,
    })),
    ...(account.type === "Bot"
      ? {
          limited_by:
            cappedBy === undefined
              ? null
              : { login: loginOf(cappedBy.id), role_name: cappedBy.role },
        }
      : {}),
    user: {
      ...simpleUser(origin, account),
      permissions: permissionsOf(role),
      role_name: role ?? "none",
    },
  });
}

/**
 * @route GET /api/v3/repos/:owner/:repo/teams
 *
 * The teams granted the repository, by team id, each with its grant's `permission`: a page of the
 * owning org's Tenant (GET /reach/repos/:id/teams), which shows them to the repository's maintainers
 * and admins (403 below, 404 to a non-reader). A repository no org owns has no teams: an empty list
 * to whoever reads it, as main answered.
 */
async function getRepoTeams(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const q = pageQueryOf(call.url);
  const limit = limitOf(q);
  const key = keyOf(q, "id");
  const after = key === undefined ? 0 : Number(key);
  if (!Number.isSafeInteger(after) || after < 0)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "cursor isn't one this list gave",
    });
  const deps = await depsOf(call);
  const seal = deps.auth.token;
  if (deps.viewer === undefined || seal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined || isAgentId(repo.ownerId)) throw notFound();
  if (repo.ownerType !== "Organization") {
    await deps.repo.get({ repoId: repo.id });
    return json([]);
  }
  const rid = call.request.headers.get("cf-ray") ?? crypto.randomUUID();
  const page = await TenantClient.repoTeams(
    {
      TenantDomain: call.env.TenantDomain,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        { callee: "repo", purpose: "reach", acting: { kind: "on", seal }, rid },
        Date.now(),
      ),
    },
    { tenantId: repo.ownerId },
    repo.id,
    { after, limit },
  );
  const org = { id: repo.ownerId, login: repo.owner };
  const teams = page.teams.map((t) => ({
    ...teamShape(deps.origin, org, {
      id: t.teamId,
      slug: t.slug,
      name: t.name,
      members: t.members,
    }),
    permission: TEAM_PERMISSION[t.role],
    permissions: permissionsOf(t.role),
  }));
  return linkedResponse(
    deps.origin,
    call.url,
    teams,
    page.next === null ? null : cursorOf("id", page.next),
  );
}

/** GitHub's `permission` for a team's grant, as the Tenant's role; custom roles aren't kept. */
const ROLE_OF: Readonly<Record<string, Role>> = {
  pull: "read",
  triage: "triage",
  push: "write",
  maintain: "maintain",
  admin: "admin",
};

/**
 * `GET`, `PUT {permission?}` and `DELETE /orgs/:org/teams/:team_slug/repos/:owner/:repo`: whether
 * the team has the repository (204, else 404), grant it (`push` unless asked; 204), withdraw it
 * (204). The org's Tenant decides who may: anyone inside the org reads, an org owner changes. The
 * repository must be the org's: 422 for a PUT, 404 otherwise.
 * @route /api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo
 */
async function teamRepo(
  call: RestCall,
  org: string,
  slug: string,
  owner: string,
  name: string,
): Promise<Response> {
  const method = call.request.method;
  if (method !== "GET" && method !== "PUT" && method !== "DELETE")
    throw new HttpError({
      status: 405,
      type: "method-not-allowed",
      message: "Method Not Allowed",
    });
  let role: Role = "write";
  if (method === "PUT") {
    const body = await bodyOf(call.request);
    // A team's grant has no limits on refs or paths, so one asked for is refused.
    onlyFields(body, ["permission"]);
    const asked = body["permission"];
    if (asked !== undefined) {
      const r = typeof asked === "string" ? ROLE_OF[asked] : undefined;
      if (r === undefined)
        throw new HttpError({
          status: 422,
          type: "validation",
          message:
            "permission must be one of pull, triage, push, maintain, admin",
        });
      role = r;
    }
  }
  const deps = await depsOf(call, method === "GET" ? READ_METER : WRITE_METER);
  const seal = deps.auth.token;
  if (deps.viewer === undefined || seal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  const repo = await repoByName(deps.directory, owner, name);
  const orgs =
    repo !== undefined &&
    repo.ownerType === "Organization" &&
    repo.owner.toLowerCase() === org.toLowerCase();
  if (repo === undefined || !orgs) {
    if (method === "PUT" && repo !== undefined)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "The repository must be owned by the organization",
      });
    throw notFound();
  }
  // The caller's own seal: the Tenant's team-slug routes take a principal, and decide (an org
  // owner writes; anyone inside reads), as PUT /api/repos/:repo/teams/:slug asks them.
  const access = { TenantDomain: call.env.TenantDomain, token: seal };
  const ref = { tenantId: repo.ownerId };
  if (method === "GET")
    await TenantClient.teamGrantBySlug(access, ref, slug, repo.id);
  else if (method === "PUT")
    await TenantClient.putTeamGrantBySlug(access, ref, slug, repo.id, role);
  else await TenantClient.deleteTeamGrantBySlug(access, ref, slug, repo.id);
  return new Response(null, { status: 204 });
}

export {
  BOUNDS,
  getAssignee,
  getCollaborator,
  getCollaboratorPermission,
  getRepoTeams,
  teamRepo,
};
