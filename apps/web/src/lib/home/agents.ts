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
import { ownersIn, type Owners } from "@githost/rest/home";
import type { Services } from "../services/request";
import { onTenant } from "../account/on-tenant";
import { orgReads, ownersRead } from "./whose";

/** The owners whose agents Home reads: the viewer's own, then organizations, in the order the Tenant keeps them. */
export const HOME_OWNERS = 3;
/**
 * The agents of one owner Home reads, whoever spoke last first: what Home shows of them (six, and
 * who's on the top of the order) and a margin. A hundred cost about 340 rows an owner, half of
 * Home’s budget of 650 for the whole page (measured on the seeded team of 206, 2026-12-19); 20 cost
 * about a quarter of that. Past them Home says more agents spoke, and a pull request by any agent of
 * an owner the reader is stays ready for them, from the review rows, not from this read.
 */
const PER_OWNER = 20;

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

/** One Tenant's statuses read: as whom, and whether a refusal there means "couldn't read". */
export interface Read {
  readonly tenantId: number;
  readonly creatorId: number | null;
  /** The viewer may read it, so a refusal is a failure, not "not yours". */
  readonly entitled: boolean;
}

/**
 * Which Tenants Home reads statuses at, and as whom. A Tenant answers every agent's words only to its
 * owners (status-ops readsAll: a person who owns it, or an org's owner); anyone else is answered the
 * agents they made (`creatorId`), and asking for all is a 404, which read as "hasn't said" for every
 * agent. So: a person reads their own Tenant whole and each
 * org they own whole, owned ones first, and the agents they made at the orgs they're a member of; an
 * agent reads the agents it made, at its owner's. 1 call, none signed out.
 */
export async function readsOf(s: Services): Promise<{
  readonly reads: readonly Read[];
  /** A read the viewer is entitled to failed: what Home shows of their agents is partial. */
  readonly unread: boolean;
  /** The owners whose agents the viewer answers for, for the totals (@githost/rest/home): those `reads` reads whole, and the rest in `past`; null for an agent, a stranger, or where it couldn't be read. */
  readonly owners: Owners | null;
}> {
  const viewer = s.viewerId;
  if (viewer === null) return { reads: [], unread: false, owners: null };
  if (isAgentId(viewer)) {
    s.budget.spend("directory names by id");
    const a = (await namedByIds(await s.directory(), [viewer])).agents.get(
      viewer,
    );
    return {
      reads:
        a === undefined
          ? []
          : [{ tenantId: a.ownerId, creatorId: viewer, entitled: true }],
      unread: false,
      owners: null,
    };
  }
  // The viewer's own sources: a refusal or a failure here is "couldn't read", never "none".
  const sources = await onTenant(s, "tenant view sources", (a) =>
    Tenant.viewSources(a, { tenantId: viewer }),
  ).catch(() => null);
  const reads = [
    { tenantId: viewer, creatorId: null, entitled: true },
    ...orgReads(sources?.sources ?? [], viewer),
  ].slice(0, HOME_OWNERS);
  return {
    reads,
    unread: sources === null,
    owners:
      sources === null
        ? null
        : ownersRead(ownersIn(viewer, sources.sources), reads),
  };
}

/** The agents the viewer answers for, with what they said last, and whether a read of theirs failed. */
export interface AgentsSaid {
  readonly agents: readonly AgentSaid[];
  /**
   * A read the viewer is entitled to (their own Tenant, an org they're in, their own agents) was
   * refused or failed: the page says it couldn't read them, never that they're silent or absent
   * (githost#135).
   */
  readonly unread: boolean;
  /**
   * Where an owner has more agents than PER_OWNER: when the quietest one read last spoke. Others may
   * have spoken before then, and Home hasn't read them. Null where every agent was read.
   */
  readonly readBackTo: number | null;
}

/** What the agents the viewer answers for said last, where readsOf says to read: at most HOME_OWNERS calls. */
export async function agentsSaid(
  s: Services,
  {
    reads,
    unread,
  }: Pick<Awaited<ReturnType<typeof readsOf>>, "reads" | "unread">,
): Promise<AgentsSaid> {
  const pages = await Promise.all(
    reads.map(async ({ tenantId, creatorId, entitled }) => {
      const page = await onTenant(s, "tenant statuses latest", (a) =>
        Tenant.latestStatuses(
          a,
          { tenantId },
          { creatorId, repoId: null, after: null, limit: PER_OWNER },
        ),
      ).catch(() => undefined);
      // undefined: it failed; null: refused, which is "couldn't read" only where it's theirs.
      return {
        page: page ?? null,
        failed: page === undefined || (page === null && entitled),
      };
    }),
  );
  const seen = new Set<number>();
  const agents = pages
    .flatMap((p) => p.page?.agents ?? [])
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
  const cuts = pages.flatMap(({ page }) =>
    page?.next == null ? [] : [page.agents.at(-1)?.status?.at ?? 0],
  );
  return {
    agents,
    unread: unread || pages.some((p) => p.failed),
    readBackTo: cuts.length === 0 ? null : Math.max(...cuts),
  };
}
