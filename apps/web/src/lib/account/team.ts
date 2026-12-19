// Who started whom (/agents/tree): the agents an owner's agents make, in tree order, each with its
// state, its newest words and its spend.
import * as AgentsClient from "@githost/auth/agents-client";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { Listing } from "@githost/repo/tenant";
import type { Services } from "../services/request";
import { onTenant } from "./on-tenant";
import type { AgentsOwner } from "./agents";
import { goalsRead } from "./tree";
import { causeWords } from "./cause-words";
import type { ShownCompact } from "./people-index";
import { UNHEARD } from "./agent-state";

/** Agents the page reads of the tree: auth's most. */
export const TEAM_READ = 100;
/** An agent's newest words, and the issue they name. */
export interface Said {
  readonly text: string;
  readonly at: number;
  /** `owner/name#12`, or an issue file's repository and name. */
  readonly issue:
    | { readonly repo: string; readonly number: number }
    | { readonly repo: string; readonly path: string }
    | null;
}

/** How an agent stands, in one word, and whether that's something to look at. */
export interface Condition {
  /** The session state StateLabel shows, or "stopped" for an agent that can't act. */
  readonly state: ShownCompact["state"] | "stopped";
  /** The word, where it isn't StateLabel's own. */
  readonly label: string | null;
  /** Why, lower case for a page to start a sentence with (so never with a login, which is written as it is), where it's gone wrong or someone stopped it; null otherwise. */
  readonly why: string | null;
  /** Someone stopped it: a state they chose, with who and why, and nothing gone wrong. */
  readonly chosen: boolean;
  readonly since: number | null;
  /** Its newest session, live or not; null for none. */
  readonly session: string | null;
}

export interface TeamAgent {
  readonly id: number;
  readonly login: string;
  readonly depth: number;
  /** How many agents it started. */
  readonly started: number;
  readonly condition: Condition;
  readonly said: Said | null;
  /** The viewer may not read its statuses, so `said` null says nothing. */
  readonly withheld: boolean;
  /** Notional dollars spent, all told; null before it has a budget or spends. */
  readonly spent: number | null;
  /** Its budget in dollars; null for none. */
  readonly budget: number | null;
  readonly revoked: boolean;
}

/** An agent and those it started, nested: the tree as a list inside a list. */
export interface TeamNode {
  readonly agent: TeamAgent;
  readonly below: readonly TeamNode[];
}

/** A page in tree order (depth first) nested: each under the nearest before it that's shallower. */
export function nestTeam(agents: readonly TeamAgent[]): TeamNode[] {
  const roots: TeamNode[] = [];
  const open: { agent: TeamAgent; below: TeamNode[] }[] = [];
  for (const agent of agents) {
    while (open.length > 0 && open.at(-1)!.agent.depth >= agent.depth)
      open.pop();
    const node = { agent, below: [] as TeamNode[] };
    (open.at(-1)?.below ?? roots).push(node);
    open.push(node);
  }
  return roots;
}

const micro = (n: number): number => Math.max(0, n) / 1_000_000;

/**
 * Which count an agent falls in, for the lede and the tree's header: one of each. "stopped" is a stop
 * nobody chose; one someone stopped is "chosen". One that hasn't heard you is running and wants
 * attention; one out of budget wants funding. Neither is stopped.
 */
export type Tally =
  | "working"
  | "asleep"
  | "unheard"
  | "budget"
  | "stopped"
  | "chosen"
  | "idle";
export function tallyOf(a: TeamAgent): Tally {
  const s = a.condition;
  if (s.state === "running" || s.state === "starting") return "working";
  if (s.state === "asleep") return "asleep";
  if (s.state === "unheard") return "unheard";
  if (s.state === "exhausted") return "budget";
  if (s.chosen) return "chosen";
  if (s.state === "stopped" || s.why !== null) return "stopped";
  return "idle";
}

/** An agent's state, with why where something's wrong or someone stopped it. */
export function conditionOf(a: Listing.Listed): Condition {
  const { since, session } = a.run;
  if (a.creatorLeft)
    return {
      state: "stopped",
      label: "Stopped",
      why: "the person it worked for left the organization",
      chosen: false,
      since: null,
      session,
    };
  // A stop that stands on it, as the owner's list keeps it (who, when, and why in their words).
  if (a.stop !== null)
    return {
      state: "stopped",
      label: "Stopped",
      why:
        a.stop.why.trim() === ""
          ? `stopped by ${a.stop.by}`
          : `stopped by ${a.stop.by}: ${a.stop.why.trim()}`,
      chosen: true,
      since: a.stop.at,
      session,
    };
  const exhaustedAt = a.spend?.exhaustedAt ?? null;
  if (exhaustedAt !== null)
    return {
      state: "exhausted",
      label: null,
      why: "its budget is spent",
      chosen: false,
      since: exhaustedAt,
      session,
    };
  if (a.incident !== null)
    return {
      state: "stopped",
      label: "Stopped",
      why: causeWords(a.incident.cause),
      chosen: false,
      since: a.incident.since,
      session,
    };
  return {
    // An ended session is no live one.
    state: a.run.state === "ended" ? "none" : a.run.state,
    label: null,
    // The shared word (agent-state.ts), as the agent page says it.
    why:
      a.run.state === "unheard"
        ? UNHEARD.charAt(0).toLowerCase() + UNHEARD.slice(1)
        : null,
    chosen: false,
    since,
    session,
  };
}

/** Where the tree reads from: below one agent, after a cursor (null: from the top). */
export interface TreeAt {
  readonly under: number | null;
  readonly after: string | null;
}

/** A page of the team: its agents in tree order, the next cursor, or null where auth refuses the viewer. */
export interface Members {
  readonly agents: readonly TeamAgent[];
  readonly next: string | null;
}

/**
 * Whether `owner` has any agent the viewer may see: one read of a one-agent page. A person whose
 * team is all in an organization opens /agents on it, never on an empty "Yours".
 */
export async function hasAgents(
  s: Services,
  owner: AgentsOwner,
): Promise<boolean> {
  const page = await s
    .withSeal(async (on) => {
      s.budget.spend("auth agents tree");
      return AgentsClient.agentTree(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: owner.id },
        { under: null, depth: 1, after: null, limit: 1 },
      );
    })
    .catch((e: unknown) => {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404))
        return null;
      throw e;
    });
  return page !== null && page.agents.length > 0;
}

/**
 * A page of `owner`'s team in tree order, each agent with its state, its newest words and its spend:
 * the Tenant's listing (1) and which of the repositories their issues are in the viewer reads (1, when
 * any names one). Null where the listing isn't the viewer's to read.
 */
export async function readMembers(
  s: Services,
  owner: AgentsOwner,
  at: TreeAt,
): Promise<Members | null> {
  const page = await onTenant(s, "tenant agents listing", (a) =>
    Tenant.listing(
      a,
      { tenantId: owner.id },
      {
        sort: "tree",
        incident: null,
        below: at.under,
        ready: false,
        creator: null,
        // A place in the tree is a path of hex digits (creator-path.ts): anything else reads from the top.
        after:
          at.after !== null && /^[0-9a-f]+$/.test(at.after) ? at.after : null,
        limit: TEAM_READ,
      },
    ),
  );
  if (page === null) return null;
  // The issue a status names shows only where the viewer reads its repository: one read, or none.
  const reads = await goalsRead(
    s,
    page.agents.flatMap((a) =>
      a.status === null || a.status.issue === null
        ? []
        : [{ goal: `${a.status.issue.repo}#1` }],
    ),
  );
  const agents = page.agents
    .filter((a) => a.revokedAt === null)
    .map((a): TeamAgent => {
      const st = a.status;
      return {
        id: a.accountId,
        login: `${owner.login}/${a.login}`,
        depth: a.depth,
        started: a.created,
        condition: conditionOf(a),
        said:
          st === null || st.text === ""
            ? null
            : {
                text: st.text,
                at: st.at,
                issue:
                  st.issue === null || !reads.has(st.issue.repo.toLowerCase())
                    ? null
                    : "number" in st.issue
                      ? { repo: st.issue.repo, number: st.issue.number }
                      : { repo: st.issue.repo, path: st.issue.path },
              },
        withheld: a.statusWithheld,
        spent: a.spend === null ? null : micro(a.spend.spent),
        budget:
          a.spend === null || a.spend.budget === null
            ? null
            : micro(a.spend.budget),
        revoked: false,
      };
    });
  return { agents, next: page.next };
}
