// Home's agents: the agents the viewer answers for, each with the newest thing it said, in its own
// words, and where its session stands. Whose: a person's own, every agent of the organizations they
// own, and the ones they made at the others; an agent's, the ones it made (readsOf). Retired agents
// aren't listed.
//
// Bounds, in subrequests: where to read (1: the viewer's Tenant's sources, or the directory for an
// agent), then each Tenant's newest words (at most HOME_OWNERS, together). Names are the caller's
// people read, from the agent ids this returns.

import * as Tenant from "@githost/repo/tenant";
import { isAgentId, namedByIds } from "@githost/directory/read";
import type { Services } from "../services/request";
import { onTenant } from "../standing/agents";
import { orgReads } from "./whose";

/** The owners whose agents Home reads: the viewer's own, then organizations, in the order the Tenant keeps them. */
export const HOME_OWNERS = 3;
/** The agents of one owner Home reads, whoever spoke last first. */
const PER_OWNER = 100;

/** An agent's newest words, and where its session stands now. */
export interface AgentSaid {
  readonly agentId: number;
  /** The newest thing it said; null where it has said nothing (or it was removed). */
  readonly said: {
    readonly text: string;
    readonly at: number;
    readonly issue: Tenant.Status.Issue | null;
  } | null;
  /** Its newest session moment, whichever session; null when none is known. */
  readonly now: Tenant.Status.AgentNow | null;
}

/**
 * Which Tenants Home reads statuses at, and as whom. A Tenant answers every agent's words only to its
 * owners (status-ops readsAll: a person who owns it, or an org's owner); anyone else is answered the
 * agents they made (`creatorId`), and asking for all is a 404, which read as "hasn't said" for every
 * agent (walker and journey-walk, program#393). So: a person reads their own Tenant whole and each
 * org they own whole, owned ones first, and the agents they made at the orgs they're a member of; an
 * agent reads the agents it made, at its owner's. 1 call, none signed out.
 */
export async function readsOf(
  s: Services,
): Promise<readonly { tenantId: number; creatorId: number | null }[]> {
  const viewer = s.viewerId;
  if (viewer === null) return [];
  if (isAgentId(viewer)) {
    s.budget.spend("directory names by id");
    const a = (await namedByIds(await s.directory(), [viewer])).agents.get(
      viewer,
    );
    return a === undefined ? [] : [{ tenantId: a.ownerId, creatorId: viewer }];
  }
  const sources = await onTenant(s, "tenant view sources", (a) =>
    Tenant.viewSources(a, { tenantId: viewer }),
  );
  return [
    { tenantId: viewer, creatorId: null },
    ...orgReads(sources?.sources ?? [], viewer),
  ].slice(0, HOME_OWNERS);
}

/** What the agents the viewer answers for said last: at most 1 + HOME_OWNERS calls. */
export async function agentsSaid(s: Services): Promise<readonly AgentSaid[]> {
  const reads = await readsOf(s);
  const pages = await Promise.all(
    reads.map(({ tenantId, creatorId }) =>
      onTenant(s, "tenant statuses latest", (a) =>
        Tenant.latestStatuses(
          a,
          { tenantId },
          { creatorId, repoId: null, after: null, limit: PER_OWNER },
        ),
      ),
    ),
  );
  const seen = new Set<number>();
  return pages
    .flatMap((p) => p?.agents ?? [])
    .flatMap((x): AgentSaid[] => {
      if (seen.has(x.agentId)) return [];
      seen.add(x.agentId);
      const st = x.status;
      const now = st?.agentNow ?? null;
      // A retired agent no longer works here: Home doesn't list it.
      if (now !== null && now.moment === "ended" && now.why === "retired")
        return [];
      return [
        {
          agentId: x.agentId,
          said:
            st === null || st.removed !== null || st.text === ""
              ? null
              : { text: st.text, at: st.at, issue: st.issue },
          now,
        },
      ];
    });
}
