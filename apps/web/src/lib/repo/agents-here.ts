// A repository's Agents tab: the agents at work in it, whoever spoke last first, each with the newest
// thing it said. An agent belongs here when its newest words name an issue here, or when it acted here
// since ACTED_WITHIN: a push, a comment, a pull request. Having access isn't enough, since most agents
// reach every repository their owner has. Where its newest words name an issue elsewhere, it has moved
// on, and it's here only for what it did: `elsewhere` says so.
//
// Read from the owner's Tenant, so an agent of another owner at work here isn't listed. Its owners read
// every agent's words; anyone else reads those of the agents they made.
//
// Bounds, in subrequests: the agents who spoke last, with when each acted here (1, or 2 for someone who
// isn't an owner), and their names (1): at most 3, however many agents. One page is the PAGE agents who
// spoke last, whether or not they're here, so a page can show few and still have more after it.
import { isAgentId, namedByIds } from "@githost/directory/read";
import * as Tenant from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant.ts";
import type { Services } from "../services/request.ts";

/** The agents one page reads: the Tenant's most. */
const PAGE = 100;
/** How lately an agent acted here to be at work here. */
const ACTED_WITHIN = 7 * 24 * 3600_000;

/** An agent at work in the repository. */
export interface AgentHere {
  readonly id: number;
  readonly login: string;
  /** The newest thing it said; null for nothing, or words since removed. */
  readonly said: Tenant.Status.Val | null;
  /** When it last acted here; null when it only said it's on an issue here. */
  readonly actedAt: number | null;
  /** Its newest words name an issue in another repository. */
  readonly elsewhere: boolean;
}

export interface AgentsHere {
  readonly agents: readonly AgentHere[];
  /** The next page's `after`: those who spoke longer ago; null at the end. */
  readonly next: string | null;
}

/** Those of a page who are at work in `repoId`, in the page's order. */
export function whoIsHere(
  page: readonly Tenant.Status.Latest[],
  repoId: number,
  now: number,
): Omit<AgentHere, "login">[] {
  return page.flatMap((a) => {
    const said =
      a.status === null || a.status.removed !== null || a.status.text === ""
        ? null
        : a.status;
    const on = said?.issue?.repoId ?? null;
    const acted = a.actedAt !== null && now - a.actedAt <= ACTED_WITHIN;
    if (on !== repoId && !acted) return [];
    return [
      {
        id: a.agentId,
        said,
        actedAt: a.actedAt,
        elsewhere: on !== null && on !== repoId,
      },
    ];
  });
}

/** The agents at work in the repository; null where none of its owner's are the viewer's to read. */
export async function agentsHere(
  s: Services,
  repo: { readonly id: number; readonly tenantId: number },
  after: string | null,
  now: number,
): Promise<AgentsHere | null> {
  const viewer = s.viewerId;
  if (viewer === null) return null;
  const read = (creatorId: number | null) =>
    onTenant(s, "tenant statuses latest", (a) =>
      Tenant.latestStatuses(
        a,
        { tenantId: repo.tenantId },
        { creatorId, repoId: repo.id, after, limit: PAGE },
      ),
    );
  const page = (await read(null)) ?? (await read(viewer));
  if (page === null) return null;
  const here = whoIsHere(page.agents, repo.id, now);
  if (here.length === 0) return { agents: [], next: page.next };
  s.budget.spend("directory names by id");
  const named = await namedByIds(
    await s.directory(),
    here.map((a) => a.id).filter(isAgentId),
  );
  return {
    agents: here.flatMap((a) => {
      const n = named.agents.get(a.id);
      // Retired or revoked, it isn't at work anywhere.
      return n === undefined || n.revoked || n.retiredAt !== undefined
        ? []
        : [{ ...a, login: n.login }];
    }),
    next: page.next,
  };
}
