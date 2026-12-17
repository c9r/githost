// What agents said they're on, as this viewer may read it, from two places. An agent's
// home (repo's status aspect, at the account it belongs to) has everything it said, for its owner. A
// repository has what was said about its own issues (repo's said aspect), for whoever reads those: so
// a teammate's agent is heard here when it names an issue here, and not otherwise.
//
// Bounds, in subrequests: agentsNow 2, or 3 when the repository's owner isn't the viewer.

import { HttpError } from "@githost/lib/http-error";
import type * as Said from "@githost/repo/said";
import * as SaidClient from "@githost/repo/said-client";
import * as Tenant from "@githost/repo/tenant";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";
import type { AgentNow, Status } from "./standing";

export interface AgentsNow {
  readonly agents: readonly AgentNow[];
  /** There are agents past the page read. */
  readonly more: boolean;
}

/** The most agents, and the most of one agent's statuses, one page reads (repo's Status.MAX_PAGE). */
const READ = 100;

/** A read of `tenantId`'s statuses with the viewer's seal; null where they aren't the viewer's to read. */
export async function onTenant<T>(
  s: Services,
  what: string,
  call: (access: Tenant.DomainAccess) => Promise<T>,
): Promise<T | null> {
  const { TenantDomain } = await s.env();
  return s
    .withSeal((on) => {
      s.budget.spend(what);
      return call({ TenantDomain, token: on ?? undefined });
    })
    .catch(refused);
}

/** Null where it isn't the viewer's to read; anything else is a failure. */
function refused(e: unknown): null {
  if (e instanceof HttpError && (e.status === 403 || e.status === 404))
    return null;
  throw e;
}

function statusHere(s: Said.Val, repoId: number, repo: string): Status | null {
  return s.removed !== null || s.issue === null
    ? null
    : {
        id: s.statusId,
        at: s.at,
        text: s.text,
        issue: { repoId, repo, ...s.issue },
        // A repository keeps no session: whether it's running is for those the agent answers to.
        session: null,
        sessionNow: null,
        agentNow: null,
      };
}

/**
 * The agents the viewer may read: the repository's owner's and their own, each with the newest thing
 * it said and when it last acted in `repoId`, and anyone's that named an issue here, with the newest
 * thing it said about one. Those may have said something since that names another repository.
 *
 * Call it only once the repository has been read as this viewer. Tenant answers for `repoId` without
 * checking that they can read it, so the caller's read is the only check: standing.astro's repoPage
 * returns its 404 before readStanding runs.
 */
export async function agentsNow(
  s: Services,
  repoId: number,
  ownerId: number,
  repo: string,
): Promise<AgentsNow> {
  const { viewerId } = s;
  if (viewerId === null) return { agents: [], more: false };
  const [said, ...pages] = await Promise.all([
    onRepo(s, "repo statuses", (a) =>
      SaidClient.list(a, repoId, {
        of: { kind: "newest" },
        before: null,
        limit: READ,
      }),
    ).catch(refused),
    ...[...new Set([viewerId, ownerId])].map(async (tenantId) => {
      const page = await onTenant(s, "tenant statuses latest", (a) =>
        Tenant.latestStatuses(
          a,
          { tenantId },
          { creatorId: null, repoId, after: null, limit: READ },
        ),
      );
      return {
        agents: (page?.agents ?? []).map((x) => ({
          ...x,
          status: x.status?.removed == null ? x.status : null,
          ownerId: tenantId,
        })),
        more: page !== null && page.next !== null,
      };
    }),
  ]);
  const own = pages.flatMap((p) => p.agents);
  const known = new Set(own.map((a) => a.agentId));
  const others = (said?.statuses ?? []).flatMap((s) => {
    const status = statusHere(s, repoId, repo);
    return status === null || known.has(s.agentId)
      ? []
      : [
          {
            agentId: s.agentId,
            ownerId: s.homeId,
            status,
            actedAt: null,
          },
        ];
  });
  return {
    agents: [...own, ...others],
    more: pages.some((p) => p.more) || (said?.next ?? null) !== null,
  };
}
