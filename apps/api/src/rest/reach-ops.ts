// What a comment box shows about an agent before someone writes to it (program
// projects/runner/notebooks/design.md, "The commenter chooses"; docs/api/runners.md, "Reaching an
// agent"), ported from the gateway's runners/reach-routes.ts:
//
//   GET /api/v3/users/:agent/reach?repo=owner/name → {state, goal, owner, funder, manage}
//
// Judged for the viewer on the repository the comment is in. The agent's Account says what its own
// rows hold (its live session, whether its budget is spent, and `manage` from the viewer's seal); the
// repository's Tenant says whether the viewer reads it (POST /reach/roles, S(api, reach)). Whoever may
// comment reaches the agent alike, so the state alone says when it reads the comment.
//
// Subrequests, fixed (routes.ts): the caller (CALLER_CALLS), then the repository and the agent by
// name (one directory batch), the agent's Account (1), the names of its owner and creator with the
// repository's Tenant (one directory batch), the Tenant's roles (1), and the goal's title (1, only
// for an issue goal in this repository): CALLER_CALLS + 5.
import { signInRefusal } from "@githost/rest/names";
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
  readonly manage: boolean;
}

const lc = (s: string): string => s.toLowerCase();

/** How the agent stands, from what's stored and where the comment is (no I/O; exported for its tests). */
function stateOf(r: {
  readonly session: Session.Reach["session"];
  readonly exhausted: boolean;
  readonly here: string;
}): ReachState {
  const s = r.session;
  if (r.exhausted) return "exhausted";
  if (s === null) return "stopped";
  if (s.state === "asleep") return "asleep";
  // Words alone say nothing of where it works: taken as working here.
  return s.goal !== null && "repo" in s.goal && lc(s.goal.repo) !== lc(r.here)
    ? "elsewhere"
    : "working";
}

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

/** @route GET /api/v3/users/:agent/reach */
async function getReach(call: RestCall, agentLogin: string): Promise<Response> {
  const { env, request, url } = call;
  const here = repoParam(url);
  const deps = await depsOf(call);
  const seal = deps.auth.token;
  if (deps.viewer === undefined || seal === undefined)
    throw signInRefusal(deps);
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

  // The viewer must be able to read this repository.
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
    { repos: [repo.id], accounts: [viewer] },
  );
  if (!roles.some((r) => r.accountId === viewer)) throw notFound();

  const g = agentView.session?.goal ?? null;
  let goal: Reach["goal"] = null;
  // A goal in words isn't shown here: its words are for those who answer for the agent.
  if (g !== null && "repo" in g && lc(g.repo) === lc(full)) {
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
    state: stateOf({
      session: agentView.session,
      exhausted: agentView.exhausted,
      here: full,
    }),
    goal,
    owner,
    // Whose budget it spends: the agent that made it, else its person or organization.
    funder: creator ?? owner,
    manage: agentView.manage,
  };
  return json(out);
}

export type { Reach, ReachState };
export { BOUNDS, getReach, stateOf };
