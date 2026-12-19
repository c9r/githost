// Home's agents: the agents the viewer answers for, each with the newest thing it said, in its own
// words, and where its session stands. Whose: the viewer's own and their organizations' (a person),
// or its owner's (an agent, which answers to them). Retired agents aren't listed.
//
// Bounds, in subrequests: who the owners are (1: the viewer's Tenant's sources, or the directory for
// an agent), then each owner's newest words (at most HOME_OWNERS, together). Names are the caller's
// people read, from the agent ids this returns.

import * as Tenant from "@githost/repo/tenant";
import { isAgentId, namedByIds } from "@githost/directory/read";
import type { Services } from "../services/request";
import { onTenant } from "../account/on-tenant";

/** The owners whose agents Home reads: the viewer's own, then organizations, in the order the Tenant keeps them. */
export const HOME_OWNERS = 3;
/** The agents of one owner Home reads, whoever spoke last first. */
const PER_OWNER = 40;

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

/** The owners whose agents the viewer answers for: 1 call, none signed out. */
async function ownersOf(s: Services): Promise<readonly number[]> {
  const viewer = s.viewerId;
  if (viewer === null) return [];
  if (isAgentId(viewer)) {
    s.budget.spend("directory names by id");
    const a = (await namedByIds(await s.directory(), [viewer])).agents.get(
      viewer,
    );
    return a === undefined ? [] : [a.ownerId];
  }
  const sources = await onTenant(s, "tenant view sources", (a) =>
    Tenant.viewSources(a, { tenantId: viewer }),
  );
  return [
    viewer,
    ...(sources?.sources ?? [])
      .map((x) => x.sourceId)
      .filter((id) => id !== viewer),
  ].slice(0, HOME_OWNERS);
}

/** What the agents the viewer answers for said last: at most 1 + HOME_OWNERS calls. */
export async function agentsSaid(s: Services): Promise<readonly AgentSaid[]> {
  const owners = await ownersOf(s);
  const pages = await Promise.all(
    owners.map((tenantId) =>
      onTenant(s, "tenant statuses latest", (a) =>
        Tenant.latestStatuses(
          a,
          { tenantId },
          { creatorId: null, repoId: null, after: null, limit: PER_OWNER },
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
