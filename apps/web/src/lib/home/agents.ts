// Home's agents: the agents the viewer answers for, each with the newest thing it said, in its own
// words, and where its session stands. Whose: a person's own, every agent of the organizations they
// own, and the ones they made at the others; an agent's, the ones it made (readsOf). Retired agents
// aren't listed.
//
// Bounds, in subrequests: where to read (1: the viewer's Tenant's sources, or the directory for an
// agent), then each Tenant's newest words (at most HOME_OWNERS, together). Names are the caller's
// people read, from the agent ids this returns. And a person's own agents as auth lists them
// (ownAgents, 1): what only auth knows of a live session (a spent budget, nothing hearing it).

import * as AgentsClient from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import { isAgentId, namedByIds } from "@githost/directory/read";
import type { Services } from "../services/request";
import { onTenant } from "../account/on-tenant";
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
}> {
  const viewer = s.viewerId;
  if (viewer === null) return { reads: [], unread: false };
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
    };
  }
  // The viewer's own sources: a refusal or a failure here is "couldn't read", never "none".
  const sources = await onTenant(s, "tenant view sources", (a) =>
    Tenant.viewSources(a, { tenantId: viewer }),
  ).catch(() => null);
  return {
    reads: [
      { tenantId: viewer, creatorId: null, entitled: true },
      ...orgReads(sources?.sources ?? [], viewer),
    ].slice(0, HOME_OWNERS),
    unread: sources === null,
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
}

/** What the agents the viewer answers for said last: at most 1 + HOME_OWNERS calls. */
export async function agentsSaid(s: Services): Promise<AgentsSaid> {
  const { reads, unread } = await readsOf(s);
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
  return { agents, unread: unread || pages.some((p) => p.failed) };
}

/** One of the viewer's own agents, as auth lists it. */
export interface OwnAgent {
  readonly id: number;
  readonly login: string;
  readonly listed: Agents.Listed;
}

/** The agents of the viewer's own Home reads from auth: one page of the tree. */
const OWN_READ = 100;
/** How deep: every agent they answer for, whoever started it. */
const OWN_DEPTH = 8;

/**
 * A person's own agents, as auth lists them (revoked ones left out): 1 call; none for an agent or
 * no one. Refused (403, 404) is none of their own; any other failure throws, for Home to say so.
 */
export async function ownAgents(s: Services): Promise<readonly OwnAgent[]> {
  const viewer = s.viewerId;
  if (viewer === null || isAgentId(viewer)) return [];
  const page = await s
    .withSeal(async (on) => {
      s.budget.spend("auth agents tree");
      return AgentsClient.agentTree(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: viewer },
        { under: null, depth: OWN_DEPTH, after: null, limit: OWN_READ },
      );
    })
    .catch((e: unknown) => {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404))
        return null;
      throw e;
    });
  return (page?.agents ?? [])
    .filter((a) => !a.key.revoked)
    .map((a) => ({ id: a.key.accountId, login: a.key.login, listed: a }));
}
