// An agent that's stuck: it has stopped, or can't be reached, and won't go on until a person acts.
// One rule and one set of words for every page that says so (Home's and /agents' Ready for you, the
// tree's line, the agent's state), so they can't disagree.
//
// A stop someone chose, a renewal, a retirement or revocation, and waiting for a usage limit aren't
// stuck: nobody has to act for those. Read from what a page already has: auth's listing (its person
// left, its budget spent, nothing hearing its session) and the Tenant's newest session moment (a
// failed turn, a start or wake refused, a lost computer, a session that ended on its budget).

import type * as Tenant from "@githost/repo/tenant";
import { UNHEARD } from "./agent-state.ts";

export type StuckCause =
  | "left"
  | "budget"
  | "unheard"
  | "failed"
  | "start"
  | "wake-refused"
  | "runner-lost";

/** The one act that moves it on: fund it, read what went wrong, or open the agent. */
export type StuckAct = "fund" | "transcript" | "open";

export interface Stuck {
  readonly cause: StuckCause;
  /** Its cause standing alone, lowercase: "its budget is spent", as a line under its name says it. */
  readonly why: string;
  /** Its cause after its name: "is out of budget", so "runner-pool is out of budget". */
  readonly after: string;
  /** Since when, where known. */
  readonly since: number | null;
  readonly act: StuckAct;
}

const lower = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);

/** Each cause in a person's words: standing alone, after one name, after several, and its act. */
export const STUCK: Readonly<
  Record<
    StuckCause,
    {
      readonly why: string;
      readonly one: string;
      readonly many: string;
      readonly act: StuckAct;
    }
  >
> = {
  left: {
    why: "the person it worked for left the organization",
    one: "stopped: the person it worked for left the organization",
    many: "stopped: the people they worked for left the organization",
    act: "open",
  },
  budget: {
    why: "its budget is spent",
    one: "is out of budget",
    many: "are out of budget",
    act: "fund",
  },
  unheard: {
    why: lower(UNHEARD),
    one: lower(UNHEARD),
    many: "haven't heard you",
    act: "open",
  },
  failed: {
    why: "stopped: a turn failed",
    one: "stopped: a turn failed",
    many: "stopped: a turn failed",
    act: "transcript",
  },
  start: {
    why: "couldn't start",
    one: "couldn't start",
    many: "couldn't start",
    act: "transcript",
  },
  "wake-refused": {
    why: "couldn't be woken",
    one: "couldn't be woken",
    many: "couldn't be woken",
    act: "transcript",
  },
  "runner-lost": {
    why: "stopped: its computer stopped answering",
    one: "stopped: its computer stopped answering",
    many: "stopped: their computers stopped answering",
    act: "transcript",
  },
};

/** What a page knows of an agent, from auth's listing where it read one, and the Tenant's newest moment. */
export interface StuckFacts {
  /** The person it worked for left the organization (auth's listing); false where unread. */
  readonly creatorLeft: boolean;
  /** Someone stopped it, and the stop stands (auth's listing): meant, so not stuck; false where unread. */
  readonly stopped: boolean;
  /** Its compact state from auth's listing; null where unread (Home reads only the Tenant). */
  readonly compact: {
    readonly state: string;
    readonly since: number | null;
  } | null;
  /** When its budget ran out, where auth said. */
  readonly exhaustedAt: number | null;
  /** Its newest session moment, whichever session (the Tenant's agentNow). */
  readonly now: Tenant.Status.AgentNow | null;
}

const of = (cause: StuckCause, since: number | null): Stuck => ({
  cause,
  why: STUCK[cause].why,
  after: STUCK[cause].one,
  since,
  act: STUCK[cause].act,
});

/** Why an agent is stuck, or null when it isn't. Auth's state comes first; the moment only when auth has nothing live. */
export function stuckOf(f: StuckFacts): Stuck | null {
  if (f.creatorLeft) return of("left", null);
  if (f.stopped) return null;
  const c = f.compact;
  if (c !== null && c.state === "exhausted")
    return of("budget", f.exhaustedAt ?? c.since);
  if (c !== null && c.state === "unheard") return of("unheard", c.since);
  if (c !== null && c.state !== "none") return null;
  const now = f.now;
  if (now === null) return null;
  if (now.moment === "failed")
    return of(
      now.why === "start" || now.why === "wake-refused" ? now.why : "failed",
      now.at,
    );
  if (now.moment === "ended" && now.why === "runner-lost")
    return of("runner-lost", now.at);
  if (now.moment === "ended" && now.why === "budget")
    return of("budget", now.at);
  return null;
}

/** Agents stuck for one cause: Home's one line per cause. */
export interface StuckGroup {
  readonly cause: StuckCause;
  /** After the names: "is out of budget" for one, "are out of budget" for more. */
  readonly after: string;
  readonly act: StuckAct;
  /** Its agents, the latest stuck first. */
  readonly agents: readonly {
    readonly id: number;
    readonly login: string;
    readonly stuck: Stuck;
  }[];
  /** When the latest got stuck; 0 where none says. */
  readonly at: number;
}

/** Agents grouped by why they're stuck, the latest cause first; those not stuck are left out. */
export function stuckGroups(
  agents: readonly {
    readonly id: number;
    readonly login: string;
    readonly stuck: Stuck | null;
  }[],
): StuckGroup[] {
  const by = new Map<
    StuckCause,
    { id: number; login: string; stuck: Stuck }[]
  >();
  for (const a of agents) {
    if (a.stuck === null) continue;
    by.set(a.stuck.cause, [
      ...(by.get(a.stuck.cause) ?? []),
      { id: a.id, login: a.login, stuck: a.stuck },
    ]);
  }
  return [...by]
    .map(([cause, list]): StuckGroup => {
      const sorted = [...list].sort(
        (x, y) => (y.stuck.since ?? 0) - (x.stuck.since ?? 0),
      );
      return {
        cause,
        after: sorted.length === 1 ? STUCK[cause].one : STUCK[cause].many,
        act: STUCK[cause].act,
        agents: sorted,
        at: sorted[0]?.stuck.since ?? 0,
      };
    })
    .sort((x, y) => y.at - x.at);
}
