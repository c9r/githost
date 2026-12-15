// What a comment box shows about an agent before someone writes to it (program
// projects/runner/notebooks/design.md, "The commenter chooses"; docs/api/runners.md, "Reaching an
// agent"), ported from the gateway's runners/reach-routes.ts:
//
//   GET /api/v3/users/:agent/reach?repo=owner/name → {state, goal, owner, funder, may_now, default, manage}
//
// Judged for the viewer on the repository the comment is in. The agent's Account says what its own
// rows hold (its tree by id, its live session, whether its budget is spent, and `manage` from the
// viewer's seal); the repository's Tenant says the viewer's role and the agent's, the lowest over
// its chain (POST /reach/roles, S(api, reach)). api judges only what the gateway's judge() did.
//
// Subrequests, fixed (routes.ts): the caller (CALLER_CALLS), then the repository and the agent by
// name (one directory batch), the agent's Account (1), the names of its owner and creator with the
// repository's Tenant (one directory batch), the Tenant's roles (1), and the goal's title (1, only
// for an issue goal in this repository): CALLER_CALLS + 5.
import { getReach as accountReach } from "@githost/auth/session-client";
import type * as Session from "@githost/auth/session";
import { batch, type Query } from "@githost/directory/d1";
import {
  accountsByIdsQuery,
  agentsByIdsQuery,
  agentsByLoginsQuery,
  isAgentId,
  repoByNameQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import type { RestCall } from "./rest-ops.ts";
import { depsOf } from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/** Its subrequests past the caller's: two directory batches, the Account, the Tenant, the title. */
const BOUNDS = { getReach: 5 } as const;

type ReachState = "working" | "elsewhere" | "asleep" | "stopped" | "exhausted";

interface Reach {
  readonly state: ReachState;
  readonly goal:
    | {
        readonly repo: string;
        readonly number: number;
        readonly title: string | null;
      }
    | {
        readonly repo: string;
        readonly path: string;
        readonly title: string | null;
      }
    | null;
  readonly owner: string;
  readonly funder: string;
  readonly may_now: boolean;
  readonly default: "now" | "send";
  readonly manage: boolean;
}

const lc = (s: string): string => s.toLowerCase();

/** The state and default, from what's stored and who's asking (no I/O; exported for its tests). */
function judge(r: {
  readonly session: Session.Reach["session"];
  readonly exhausted: boolean;
  readonly here: string;
  readonly tree: boolean;
  readonly writers: boolean;
}): { state: ReachState; mayNow: boolean; default: "now" | "send" } {
  const s = r.session;
  const state: ReachState = r.exhausted
    ? "exhausted"
    : s === null
      ? "stopped"
      : s.state === "asleep"
        ? "asleep"
        : s.goal !== null && lc(s.goal.repo) !== lc(r.here)
          ? "elsewhere"
          : "working";
  const mayNow =
    state !== "stopped" && state !== "exhausted" && (r.tree || r.writers);
  // Working or elsewhere: now. Asleep: now only for its tree (a wake spends someone else's budget).
  const now = mayNow && (state !== "asleep" || r.tree);
  return { state, mayNow, default: now ? "now" : "send" };
}

const ROLES = TenantClient.Reach.ROLES;
const rankOf = (role: string | undefined): number =>
  role === undefined ? -1 : ROLES.findIndex((r) => r === role);

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** `?repo=owner/name`: the comment's repository, or 422. */
function repoParam(url: URL): { owner: string; name: string } {
  const full = url.searchParams.get("repo") ?? "";
  const slash = full.indexOf("/");
  if (
    slash <= 0 ||
    slash !== full.lastIndexOf("/") ||
    slash === full.length - 1
  )
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "repo is the owner/name the comment is in",
    });
  return { owner: full.slice(0, slash), name: full.slice(slash + 1) };
}

/** The repository's Tenant, by id: one row of the directory's repo_tenants. */
const repoTenantQuery = (repoId: number): Query<{ tenant: number }[]> => ({
  sql: "SELECT tenant FROM repo_tenants WHERE id = ?",
  params: [repoId],
});

/** @route GET /api/v3/users/:agent/reach */
async function getReach(call: RestCall, agentLogin: string): Promise<Response> {
  const { env, request, url } = call;
  const here = repoParam(url);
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

  const [repos, agents] = await batch(deps.directory, [
    repoByNameQuery(here.owner, here.name),
    agentsByLoginsQuery([agentLogin]),
  ] as const);
  const repo = repos[0];
  const agent = agents[0];
  if (repo === undefined || agent === undefined) throw notFound();
  const full = repo.owner + "/" + repo.name;

  const agentView = await accountReach(
    {
      AccountDomain: env.AccountDomain,
      token: await serviceClaim(
        env.SERVICE_KEYS,
        { callee: "auth", purpose: "reach", acting: { kind: "on", seal }, rid },
        now,
      ),
    },
    { accountId: agent.id },
  );

  const named = [
    agentView.ownerId,
    ...(agentView.creatorId === null ? [] : [agentView.creatorId]),
  ];
  const [people, owned, tenants] = await batch(deps.directory, [
    accountsByIdsQuery(named.filter((id) => !isAgentId(id))),
    agentsByIdsQuery(named.filter(isAgentId)),
    repoTenantQuery(repo.id),
  ] as const);
  const tenantId = tenants[0]?.tenant ?? repo.owner_id;
  const loginOf = (id: number): string | undefined =>
    people.find((p) => p.id === id)?.login ??
    owned.filter((g) => g.id === id).map((g) => g.owner + "/" + g.name)[0];

  // The viewer, the agent and its chain, on this repository: the viewer must be able to read it.
  const chain = agentView.chain.slice(
    0,
    TenantClient.Reach.MAX_ROLES_ACCOUNTS - 2,
  );
  const { roles } = await TenantClient.roles(
    {
      TenantDomain: env.TenantDomain,
      token: await serviceClaim(
        env.SERVICE_KEYS,
        { callee: "repo", purpose: "reach", acting: { kind: "on", seal }, rid },
        now,
      ),
    },
    { tenantId },
    { repos: [repo.id], accounts: [viewer, agent.id, ...chain] },
  );
  const roleOf = (id: number): number =>
    rankOf(roles.find((r) => r.accountId === id)?.role);
  const viewerRank = roleOf(viewer);
  if (viewerRank < 0) throw notFound();
  const write = rankOf("write");
  // The agent writes here when it and every account in its chain do (the gateway's authorizeAs).
  const agentWrites = [agent.id, ...chain].every((id) => roleOf(id) >= write);

  const j = judge({
    session: agentView.session,
    exhausted: agentView.exhausted,
    here: full,
    tree: agentView.manage,
    writers: viewerRank >= write && agentWrites,
  });

  const g = agentView.session?.goal ?? null;
  let goal: Reach["goal"] = null;
  if (g !== null && lc(g.repo) === lc(full)) {
    if ("number" in g) {
      const title = await IssuesClient.get(
        { RepoDomain: env.RepoDomain, token: seal },
        repo.id,
        g.number,
      ).then(
        (issue) => issue.title,
        () => null,
      );
      goal = { repo: g.repo, number: g.number, title };
    } else
      // An issue file's title by path isn't one of repo's reads yet: named without it.
      goal = { repo: g.repo, path: g.path, title: null };
  }

  const owner = loginOf(agentView.ownerId) ?? "";
  const creator =
    agentView.creatorId !== null && isAgentId(agentView.creatorId)
      ? loginOf(agentView.creatorId)
      : undefined;
  const out: Reach = {
    state: j.state,
    goal,
    owner,
    // Whose budget it spends: the agent that made it, else its person or organization.
    funder: creator ?? owner,
    may_now: j.mayNow,
    default: j.default,
    manage: agentView.manage,
  };
  return json(out);
}

export type { Reach, ReachState };
export { BOUNDS, getReach, judge };
