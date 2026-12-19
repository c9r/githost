// What a comment box shows about an agent before someone writes to it (docs/api/runners.md,
// "Reaching an agent"), for api's GET /api/v3/users/:agent/reach and web's GET /-/read/reach.
//
// Judged for the viewer on the repository the comment is in. The agent's Account says what its own
// rows hold (its live session, whether its budget is spent, `manage`) and whether the viewer may
// read its sessions (`sees`); the repository's Tenant says whether the viewer reads the repository and
// whether the agent was given a role there (GET /reach/mentioned). Both take the front's `reach`
// service claim on the viewer's seal.
//
// Who is told: someone who reads the repository, of an agent that works there or whose sessions they
// may read. Anyone else is answered as for a name that's nobody's, so naming an agent on a public
// repository doesn't tell a stranger that it's asleep, or out of budget.
//
// The whole answer is for those whose words start the agent's turns as the Inbox judges it (repo's
// slots-ops.ts): its own tree, and whoever writes a repository where it works. Others read that it
// works here and whose it is, the same in every case: when it reads them depends on its budget,
// which is its owner's business.
//
// Subrequests, fixed (REACH_CALLS): the repository and the agent by name (one directory batch), the
// agent's Account (1), the names of its owner and creator with the repository's Tenant (one
// directory batch), the Tenant (1), and the goal's title (1, only for an issue goal in this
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
import { signedIn } from "./names.ts";

/** Its subrequests past the caller's: two directory batches, the Account, the Tenant, the title. */
const REACH_CALLS = 5;

/** The Account and Tenant objects on the front's `reach` service claim, acting on the viewer's seal. */
interface ReachAccess {
  readonly auth: () => Promise<AccountAccess>;
  readonly tenant: () => Promise<TenantClient.DomainAccess>;
}

/** `away`: asleep on a person's own machine, where githost can't wake it. */
type ReachState =
  | "working"
  | "elsewhere"
  | "asleep"
  | "away"
  | "stopped"
  | "exhausted";

interface AgentReach {
  /** The agent's whole name, `owner/name`, however the comment named it. */
  readonly login: string;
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

/** What someone outside is told, alike in every case. */
interface OutsideReach {
  readonly login: string;
  readonly state: "uncertain";
  readonly owner: string;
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
  if (s.state === "asleep") return s.machine ? "away" : "asleep";
  // Words alone say nothing of where it works: taken as working here.
  return s.goal !== null && "repo" in s.goal && lc(s.goal.repo) !== lc(r.here)
    ? "elsewhere"
    : "working";
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/**
 * How the agent `login` stands for a comment in `here`, for the viewer. One 404 for a repository they
 * can't read, an agent they may not see there, and a name that's nobody's.
 * A name with no owner is the repository owner's agent of that name, as a comment's mention reads it
 * (bodies.ts candidates).
 */
async function agentReach(
  deps: Deps,
  access: ReachAccess,
  here: { readonly owner: string; readonly name: string },
  login: string,
): Promise<AgentReach | OutsideReach> {
  const viewer = signedIn(deps);

  const [repos, agents] = await batch(deps.directory, [
    repoByNameQuery(here.owner, here.name),
    agentsByLoginsQuery([
      login.includes("/") ? login : here.owner + "/" + login,
    ]),
  ] as const);
  const repo = repos[0];
  const agent = agents[0];
  if (repo === undefined || agent === undefined) throw notFound();
  const full = repo.owner + "/" + repo.name;

  const agentView = await accountReach(await access.auth(), {
    accountId: agent.id,
  }).catch((e: unknown) => {
    // Retired or revoked: the same answer, whatever the Account's says.
    throw e instanceof HttpError && e.status === 404 ? notFound() : e;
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

  const { reads, works, writes } = await TenantClient.mentioned(
    await access.tenant(),
    { tenantId },
    { repoId: repo.id, agentId: agent.id, chain: agentView.chain },
  );
  // Outside its own grant's repositories an agent works nowhere, whatever someone gave it here.
  const within =
    agentView.grant === null ||
    agentView.grant.repos === "all" ||
    agentView.grant.repos.includes(repo.id);
  if (!reads || !(agentView.sees || (works && within))) throw notFound();
  const whole = agent.owner + "/" + agent.name;
  const owner = loginOf(agentView.ownerId) ?? "";
  const own =
    agentView.manage ||
    viewer.accountId === agent.id ||
    viewer.accountId === agentView.ownerId ||
    agentView.chain.includes(viewer.accountId) ||
    viewer.ownerId === agentView.ownerId;
  if (!own && !(writes && works && within))
    return { login: whole, state: "uncertain", owner };

  const g = agentView.session?.goal ?? null;
  let goal: AgentReach["goal"] = null;
  // A goal in words isn't shown here: its words are for those who answer for the agent.
  if (g !== null && "repo" in g && lc(g.repo) === lc(full)) {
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

  const creator =
    agentView.creatorId !== null && isAgentId(agentView.creatorId)
      ? loginOf(agentView.creatorId)
      : undefined;
  return {
    login: whole,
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
}

export type { AgentReach, OutsideReach, ReachAccess, ReachState };
export { REACH_CALLS, agentReach, stateOf };
