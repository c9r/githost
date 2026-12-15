// What a comment box shows about an agent before someone writes to it (program
// projects/runner/notebooks/design.md, "The commenter chooses"; docs/api/runners.md, "Reaching an
// agent"), for api's GET /api/v3/users/:agent/reach and web's GET /-/read/reach.
//
// Judged for the viewer on the repository the comment is in. The agent's Account says what its own
// rows hold (its tree by id, its live session, whether its budget is spent, and `manage` from the
// viewer's seal); the repository's Tenant says the viewer's role and the agent's, the lowest over
// its chain (POST /reach/roles). Both take the front's `reach` service claim on the viewer's seal.
//
// Subrequests, fixed (REACH_CALLS): the repository and the agent by name (one directory batch), the
// agent's Account (1), the names of its owner and creator with the repository's Tenant (one
// directory batch), the Tenant's roles (1), and the goal's title (1, only for an issue goal in this
// repository).
import type { AccountAccess } from "@githost/auth/client";
import { getReach as accountReach } from "@githost/auth/session-client";
import type * as Session from "@githost/auth/session";
import {
  accountsByIdsQuery,
  agentsByIdsQuery,
  agentsByLoginsQuery,
  batch,
  isAgentId,
  repoByNameQuery,
  repoTenantQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import * as TenantClient from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";

/** Its subrequests past the caller's: two directory batches, the Account, the Tenant, the title. */
const REACH_CALLS = 5;

/** The Account and Tenant objects on the front's `reach` service claim, acting on the viewer's seal. */
interface ReachAccess {
  readonly auth: () => Promise<AccountAccess>;
  readonly tenant: () => Promise<TenantClient.DomainAccess>;
}

type ReachState = "working" | "elsewhere" | "asleep" | "stopped" | "exhausted";

interface AgentReach {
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

/** The agent `login` as a comment in `here` would reach it, for the viewer; 404 for what they can't read. */
async function agentReach(
  deps: Deps,
  access: ReachAccess,
  here: { readonly owner: string; readonly name: string },
  login: string,
): Promise<AgentReach> {
  if (deps.viewer === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  const viewer = deps.viewer.accountId;

  const [repos, agents] = await batch(deps.directory, [
    repoByNameQuery(here.owner, here.name),
    agentsByLoginsQuery([login]),
  ] as const);
  const repo = repos[0];
  const agent = agents[0];
  if (repo === undefined || agent === undefined) throw notFound();
  const full = repo.owner + "/" + repo.name;

  const agentView = await accountReach(await access.auth(), {
    accountId: agent.id,
  });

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
    await access.tenant(),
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
  let goal: AgentReach["goal"] = null;
  if (g !== null && lc(g.repo) === lc(full)) {
    if ("number" in g) {
      const title = await IssuesClient.get(deps.collab, repo.id, g.number).then(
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
  const out: AgentReach = {
    state: j.state,
    goal,
    owner,
    // Whose budget it spends: the agent that made it, else its person or organization.
    funder: creator ?? owner,
    may_now: j.mayNow,
    default: j.default,
    manage: agentView.manage,
  };
  return out;
}

export type { AgentReach, ReachAccess, ReachState };
export { REACH_CALLS, agentReach, judge };
