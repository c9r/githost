// What agents said they're on and assuming, as this viewer may read it: repo's status aspect, at the
// account each agent belongs to. A viewer reads the statuses of their own agents and of an account
// they own; another person's agents' aren't theirs to read, so a page never says "none" for those.
//
// Bounds, in subrequests: agentsNow 1, or 2 when the repository's owner isn't the viewer;
// assumedBy 1, or 0 when the author isn't an agent the viewer answers for.

import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { User } from "../collab";
import type { Services } from "../services/request";
import { assumedFor, type Assumed } from "./assumed";
import type { AgentNow } from "./standing";

export interface AgentsNow {
  readonly agents: readonly AgentNow[];
  /** There are agents past the page read. */
  readonly more: boolean;
}

/** The most agents, and the most of one agent's statuses, one page reads (repo's Status.MAX_PAGE). */
const READ = 100;

/** A read of `tenantId`'s statuses with the viewer's seal; null where they aren't the viewer's to read. */
async function onTenant<T>(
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
    .catch((e: unknown): null => {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404))
        return null;
      throw e;
    });
}

/**
 * Each agent the viewer may read, of the repository's owner's and their own, with the newest thing
 * it said and when it last acted in `repoId`.
 *
 * Call it only once the repository has been read as this viewer. Tenant answers for `repoId` without
 * checking that they can read it, so the caller's read is the only check: standing.astro's repoPage
 * returns its 404 before readStanding runs.
 */
export async function agentsNow(
  s: Services,
  repoId: number,
  ownerId: number,
): Promise<AgentsNow> {
  const { viewerId } = s;
  if (viewerId === null) return { agents: [], more: false };
  const pages = await Promise.all(
    [...new Set([viewerId, ownerId])].map(async (tenantId) => {
      const page = await onTenant(s, "tenant statuses latest", (a) =>
        Tenant.latestStatuses(
          a,
          { tenantId },
          { creatorId: null, repoId, after: null, limit: READ },
        ),
      );
      return {
        agents: (page?.agents ?? []).map((x) => ({ ...x, ownerId: tenantId })),
        more: page !== null && page.next !== null,
      };
    }),
  );
  return {
    agents: pages.flatMap((p) => p.agents),
    more: pages.some((p) => p.more),
  };
}

/** What a pull request's author was assuming as it opened it, and has said about it since. */
export async function assumedBy(
  s: Services,
  viewer: string,
  author: User,
  pull: {
    readonly authorId: number;
    readonly repoId: number;
    readonly number: number;
    readonly repo: string;
    readonly text: string;
    readonly openedAt: number;
    readonly mergedAt: number | null;
    /** The repository's owner, whose agents the viewer reads when they own it too. */
    readonly owner: { readonly id: number; readonly login: string };
  },
): Promise<readonly Assumed[]> {
  const home = author.agent_owner?.login;
  const tenantId =
    home === undefined || s.viewerId === null
      ? undefined
      : home.toLowerCase() === viewer.toLowerCase()
        ? s.viewerId
        : home.toLowerCase() === pull.owner.login.toLowerCase()
          ? pull.owner.id
          : undefined;
  if (tenantId === undefined) return [];
  const said = await onTenant(s, "tenant statuses", (a) =>
    Tenant.statuses(
      a,
      { tenantId },
      {
        of: { kind: "agent", accountId: pull.authorId },
        before: null,
        limit: READ,
      },
    ),
  );
  return said === null ? [] : assumedFor(said.statuses, pull);
}
