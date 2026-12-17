// What agents said they're on and assuming, as this viewer may read it, from two places. An agent's
// home (repo's status aspect, at the account it belongs to) has everything it said, for its owner. A
// repository has what was said about its own issues (repo's said aspect), for whoever reads those: so
// a teammate's agent is heard here when it names an issue here, and not otherwise.
//
// Bounds, in subrequests: agentsNow 2, or 3 when the repository's owner isn't the viewer;
// assumedBy 1, or 0 when the author isn't an agent.

import { HttpError } from "@githost/lib/http-error";
import type * as Said from "@githost/repo/said";
import * as SaidClient from "@githost/repo/said-client";
import * as Tenant from "@githost/repo/tenant";
import type { User } from "../collab";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";
import { assumedFor, type Assumed } from "./assumed";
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

/** What was said about `repoId`'s issues, as a status; its words are gone once it's removed. */
function statusesHere(
  list: Said.List | null,
  repoId: number,
  repo: string,
): (Status & { readonly agentId: number; readonly ownerId: number })[] {
  return (list?.statuses ?? []).flatMap((s) => {
    const status = statusHere(s, repoId, repo);
    return status === null
      ? []
      : [{ ...status, agentId: s.agentId, ownerId: s.homeId }];
  });
}

function statusHere(s: Said.Val, repoId: number, repo: string): Status | null {
  return s.removed !== null || s.issue === null
    ? null
    : {
        id: s.statusId,
        at: s.at,
        text: s.text,
        issue: { repoId, repo, ...s.issue },
        assuming: s.assuming,
        // A repository keeps no session: whether it's running is for those the agent answers to.
        session: null,
        sessionNow: null,
        agentNow: null,
        // Where an answer kept elsewhere is, isn't this repository's to say.
        answered: s.answered.map((a) => ({
          ...a,
          repoId: a.path === null ? null : repoId,
        })),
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
            earlier:
              s.earlier == null ? null : statusHere(s.earlier, repoId, repo),
            actedAt: null,
          },
        ];
  });
  return {
    agents: [...own, ...others],
    more: pages.some((p) => p.more) || (said?.next ?? null) !== null,
  };
}

/**
 * What a pull request's author was assuming as it opened it, and has said about it since. An agent the
 * viewer doesn't answer for is read where it spoke: the repository whose issue the pull request names,
 * or its own.
 */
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
    /** The other repository whose issue its text names, where the viewer may read it. */
    readonly elsewhere: { readonly id: number; readonly name: string } | null;
  },
): Promise<readonly Assumed[]> {
  const home = author.agent_owner?.login;
  const tenantId =
    home === undefined || s.viewerId === null
      ? null
      : home.toLowerCase() === viewer.toLowerCase()
        ? s.viewerId
        : home.toLowerCase() === pull.owner.login.toLowerCase()
          ? pull.owner.id
          : undefined;
  if (tenantId === null) return [];
  if (tenantId === undefined) {
    const at = pull.elsewhere ?? { id: pull.repoId, name: pull.repo };
    const here = await onRepo(s, "repo statuses", (a) =>
      SaidClient.list(a, at.id, {
        of: { kind: "agent", agentId: pull.authorId },
        before: null,
        limit: READ,
      }),
    ).catch(refused);
    return assumedFor(statusesHere(here, at.id, at.name), pull);
  }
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
