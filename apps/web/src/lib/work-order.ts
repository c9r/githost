// How the work stands against what was put first: the board's ranked cards in one order, each with
// the agents whose newest status names it, and everyone else beside them. Everything here is either
// in the issue files or in an agent's own words, and where neither says, the page says so: an agent
// that named no card, or said nothing, is never counted as being somewhere else.
//
// Pure, so the counting is tested without a server (test/work-order.test.ts). /agents and an agent's
// pages read it (lib/account/at-work.ts, stopped.ts).

import { runOf, speaksNow, type Run, type Sessions } from "./statuses/run.ts";
import {
  firstDifference,
  firstsOf,
  inRankOrder,
  rankNumber,
} from "./board-order.ts";

/** The issue a status names, in whichever repository: an issue file by its path, or an issue by number. */
export type NamedIssue = { readonly repoId: number; readonly repo: string } & (
  | { readonly path: string }
  | { readonly number: number }
);

/**
 * A status, as an agent left it. It never changes, so a belief is addressed by its agent's owner, `id`
 * and its place. Its sessions are known only where it was read at the agent's home.
 */
export interface Status extends Sessions {
  readonly id: number;
  readonly at: number;
  readonly text: string;
  readonly issue: NamedIssue | null;
  readonly assuming: readonly string[];
}

/** An agent as the statuses' reader answers: its newest status, and when it last acted in this repository. */
export interface AgentNow {
  readonly agentId: number;
  /** Whose agent it is: the account its statuses sit with. */
  readonly ownerId: number;
  readonly status: Status | null;
  /** Its last status on the same issue that was assuming something, when `status` no longer says. */
  readonly earlier: Status | null;
  readonly actedAt: number | null;
}

/**
 * Past this, words under a card read as an agent's last word rather than what it's doing now. A
 * guess: agents at work say what they're on every hour or so, and someone back after a day read a
 * 22-hour-old status about since-landed work as current (design-head, githost/program live).
 */
export const OLD_MS = 6 * 60 * 60 * 1000;

/** Whether words said at `at` under a card may no longer hold: said before the card last changed, or long ago. */
export const isOld = (
  at: number,
  changedAt: number | null,
  now: number,
): boolean => (changedAt !== null && at < changedAt) || now - at > OLD_MS;

/** What the work order reads of a card. */
export interface BoardCard {
  readonly path: string;
  /** The project whose issue folder holds it; "" the root's. */
  readonly project: string;
  readonly number: number | null;
  readonly title: string;
  readonly column: string | null;
  readonly rank: string | null;
  readonly assignees: readonly string[];
  readonly parent: { readonly path: string } | null;
}

/**
 * The status an agent's assumptions are read from: its newest, or the last one there that had any.
 * Leaving a guess out of a status doesn't say anyone checked it, so it's shown with its own date.
 */
export const assumedIn = <
  S extends { readonly assuming: readonly string[] },
>(a: {
  readonly status: S | null;
  readonly earlier: S | null;
}): S | null =>
  a.status === null || a.status.assuming.length > 0
    ? a.status
    : (a.earlier ?? a.status);

/** An agent on a card: `said` is the status that names it. */
export interface OnCard {
  readonly agentId: number;
  readonly said: Status;
}

export interface Row<C extends BoardCard> {
  readonly card: C;
  /** Agents whose newest status names this card, newest first. */
  readonly on: readonly OnCard[];
  /** Assigned here by the issue file, with no newest status naming it: the file's word, not theirs. */
  readonly assigned: readonly string[];
}

/** An agent whose newest status names no card on the list. */
export interface Elsewhere<C extends BoardCard> {
  readonly agentId: number;
  readonly said: Status;
  /** The open card without a rank it names, if it names one. */
  readonly card: C | null;
}

/** One belief, as one agent said it, with the card it was said under. */
export interface Assumption<C extends BoardCard> {
  readonly agentId: number;
  /** The status it's in, which may be older than the agent's newest (assumedIn). */
  readonly said: Status;
  /** Its place in `said.assuming`. */
  readonly index: number;
  readonly text: string;
  readonly card: C | null;
}

/** One agent's beliefs together, under the status they're in: one byline, its card named once. */
export interface AgentAssuming<C extends BoardCard> {
  readonly agentId: number;
  readonly said: Status;
  readonly card: C | null;
  readonly beliefs: readonly Assumption<C>[];
}

/**
 * Beliefs grouped by agent, in the order each agent first comes: four agents' guesses show the spread
 * where four of one agent's filled the section (design-head, githost/program live).
 */
export function byAgent<C extends BoardCard>(
  assuming: readonly Assumption<C>[],
): AgentAssuming<C>[] {
  const groups = new Map<number, Assumption<C>[]>();
  for (const a of assuming) {
    const list = groups.get(a.agentId);
    if (list === undefined) groups.set(a.agentId, [a]);
    else list.push(a);
  }
  return [...groups.values()].flatMap((beliefs) => {
    const head = beliefs[0];
    return head === undefined
      ? []
      : [{ agentId: head.agentId, said: head.said, card: head.card, beliefs }];
  });
}

/** How many agents the first line counts, and where each one says it is. They add up to `total`. */
export interface Count {
  readonly total: number;
  readonly onFirst: number;
  /** Named another card, or an issue that isn't on the list. */
  readonly other: number;
  /** Of `other`, whether every one of them named a card on this board. */
  readonly otherOnBoard: boolean;
  /** Said what it's on, and no card. */
  readonly unnamed: number;
  /** No status, or none since the first card was put first: not known, and not said as drift. */
  readonly silent: number;
  /**
   * Said something, from a session that has ended since or been left for another (./run.ts): its
   * words don't say what it's on now, and what happened to it does.
   */
  readonly notNow: readonly { readonly agentId: number; readonly run: Run }[];
}

export interface WorkOrder<C extends BoardCard> {
  /** The card at the top of the order, when there is one: null with no ranked card, or with a tie. */
  readonly first: C | null;
  /** Two projects' first cards, or more, that nothing orders; empty when there's one first card. */
  readonly tied: readonly C[];
  /** Every ranked open card, in order. */
  readonly rows: readonly Row<C>[];
  readonly also: readonly Elsewhere<C>[];
  /** Agents counted here that have left no status at all. */
  readonly quiet: readonly AgentNow[];
  /** Revoked agents that open cards are still assigned to: nobody is working on those for them. */
  readonly revoked: readonly {
    readonly agentId: number;
    readonly cards: readonly C[];
  }[];
  readonly assuming: readonly Assumption<C>[];
  /**
   * The agents read and counted nowhere above: not working here, not revoked. Each with the
   * repository its newest status names, or null when it named none or said nothing. So someone who
   * comes back sees every agent of theirs, not only those on this board (product-head).
   */
  readonly away: readonly {
    readonly agentId: number;
    readonly repo: string | null;
  }[];
  /** Null without a first card: there is nothing to count against. */
  readonly count: Count | null;
}

/** How long something done here keeps an agent counted as working here, without a card or a status. */
export const HERE_FOR = 7 * 24 * 60 * 60 * 1000;

/** What putFirst reads of a card's history: each commit that changed it, newest first. */
export interface RankChange {
  readonly at: number;
  readonly author: { readonly accountId: number | null };
  readonly changed: Readonly<
    Record<string, { readonly new: string | readonly string[] | null }>
  >;
  readonly created: boolean;
}

/**
 * Who gave a card the rank it has, and when: the newest commit that set it, else the one that filed
 * the card. Null when the history kept doesn't reach either, so the page never credits a guess.
 */
export function putFirst(
  rank: string | null,
  history: readonly RankChange[],
): { readonly at: number; readonly accountId: number | null } | null {
  const set = history.find((h) => h.changed["rank"] !== undefined);
  const by = set ?? history.find((h) => h.created);
  if (by === undefined) return null;
  const now = by.changed["rank"]?.new;
  // A newest change to some other rank means the history is behind the board.
  if (typeof now === "string" && rankNumber(now) !== rankNumber(rank))
    return null;
  return { at: by.at, accountId: by.author.accountId };
}

export interface WorkOrderInput<C extends BoardCard> {
  readonly repoId: number;
  /** The board's open cards, ranked or not. */
  readonly open: readonly C[];
  readonly agents: readonly AgentNow[];
  /** When the first card got the rank it has; null when its history doesn't say. */
  readonly firstAt: number | null;
  /** Whether `assignee`, as an issue file writes it, is this agent. */
  readonly isAgent: (assignee: string, agentId: number) => boolean;
  /** Whether an agent's credentials are revoked: it can't be working, whatever it last said. */
  readonly isRevoked: (agentId: number) => boolean;
  readonly now: number;
}

export function workOrderOf<C extends BoardCard>(
  input: WorkOrderInput<C>,
): WorkOrder<C> {
  const { repoId, open, firstAt, isAgent, isRevoked, now } = input;
  const order = inRankOrder(open);
  const place = new Map(order.map((c, i) => [c.path, i]));
  const byPath = new Map(open.map((c) => [c.path, c]));
  const firsts = firstsOf(order);
  const first = firsts.length === 1 ? (firsts[0] ?? null) : null;

  const cardOf = (s: Status): C | null => {
    const { issue } = s;
    if (issue === null || issue.repoId !== repoId) return null;
    if ("path" in issue) return byPath.get(issue.path) ?? null;
    return open.find((c) => c.number === issue.number) ?? null;
  };
  /** The ranked card this one is, or is part of: work on a piece of the first card is work on it. */
  const rankedOf = (card: C | null): C | null => {
    const seen = new Set<string>();
    let at = card;
    while (at !== null && !seen.has(at.path)) {
      if (place.has(at.path)) return at;
      seen.add(at.path);
      at = at.parent === null ? null : (byPath.get(at.parent.path) ?? null);
    }
    return null;
  };
  const isUnder = (card: C | null, top: C): boolean => {
    const seen = new Set<string>();
    let at = card;
    while (at !== null && !seen.has(at.path)) {
      if (at.path === top.path) return true;
      seen.add(at.path);
      at = at.parent === null ? null : (byPath.get(at.parent.path) ?? null);
    }
    return false;
  };

  const here = input.agents.filter((a) => {
    const { status } = a;
    if (isRevoked(a.agentId)) return false;
    if (status?.issue?.repoId === repoId) return true;
    // Assigned here and saying it's on work elsewhere: perhaps this card's code lives there.
    if (open.some((c) => c.assignees.some((name) => isAgent(name, a.agentId))))
      return true;
    if (status !== null && status.issue !== null) return false;
    return a.actedAt !== null && now - a.actedAt <= HERE_FOR;
  });

  const said = here
    .flatMap((a) =>
      a.status === null
        ? []
        : [{ agentId: a.agentId, said: a.status, card: cardOf(a.status) }],
    )
    .sort((a, b) => b.said.at - a.said.at);

  const rows = order.map((card) => {
    const on = said.filter((x) => rankedOf(x.card)?.path === card.path);
    return {
      card,
      on: on.map(({ agentId, said: s }) => ({ agentId, said: s })),
      assigned: card.assignees.filter(
        (name) => !on.some((x) => isAgent(name, x.agentId)),
      ),
    };
  });

  const places = (card: C | null): number => {
    const ranked = rankedOf(card);
    return ranked === null
      ? order.length
      : (place.get(ranked.path) ?? order.length);
  };
  const assuming = here
    .flatMap((a) => {
      const from = assumedIn(a);
      return from === null
        ? []
        : from.assuming.map((text, index) => ({
            agentId: a.agentId,
            said: from,
            index,
            text,
            card: cardOf(from),
          }));
    })
    .sort((a, b) =>
      firstDifference(
        places(a.card) - places(b.card),
        b.said.at - a.said.at,
        a.index - b.index,
      ),
    );

  return {
    first,
    tied: firsts.length > 1 ? firsts : [],
    rows,
    also: said.filter((x) => rankedOf(x.card) === null),
    quiet: here.filter((a) => a.status === null),
    revoked: input.agents.flatMap(({ agentId }) => {
      if (!isRevoked(agentId)) return [];
      const cards = open.filter((c) =>
        c.assignees.some((name) => isAgent(name, agentId)),
      );
      return cards.length === 0 ? [] : [{ agentId, cards }];
    }),
    assuming,
    away: input.agents.flatMap((a) =>
      isRevoked(a.agentId) || here.includes(a)
        ? []
        : [{ agentId: a.agentId, repo: a.status?.issue?.repo ?? null }],
    ),
    count: first === null ? null : countOf(first),
  };

  function countOf(top: C): Count {
    let onFirst = 0;
    let other = 0;
    let otherOnBoard = true;
    let unnamed = 0;
    let silent = 0;
    const notNow: { agentId: number; run: Run }[] = [];
    for (const a of here) {
      const { status } = a;
      const card = status === null ? null : cardOf(status);
      // Words from a session that's over, or one it has left, don't say what it's on now.
      const run = status === null ? null : runOf(status);
      if (run !== null && !speaksNow(run))
        notNow.push({ agentId: a.agentId, run });
      // An agent already on this card before it was put first is still on it.
      else if (status !== null && isUnder(card, top)) onFirst++;
      else if (status === null || (firstAt !== null && status.at < firstAt))
        silent++;
      else if (status.issue === null) unnamed++;
      else {
        other++;
        if (card === null) otherOnBoard = false;
      }
    }
    return {
      total: here.length,
      onFirst,
      other,
      otherOnBoard,
      unnamed,
      silent,
      notNow,
    };
  }
}
