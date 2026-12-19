// What agents spent on a repository's issues, worked out from the Repo's rows and the owners'
// answers (program #389): which owners to ask, and which rows may be counted. Pure, so the rule
// rev-auth checks (a row counts only when its own owner named its agent) is tested without a Worker.
// The reads are ./issue-spend.ts.

import type * as Spend from "@githost/repo/spend";

/** The most owners asked: a repository's own organization, and one more (product-head). */
export const MAX_OWNERS = 2;
/** The most agents asked of one owner: auth's bound (Budget.MAX_READERS). */
export const MAX_PER_OWNER = 100;

/** One agent's share of what was spent on one issue, whichever budgets it came out of. */
export interface Share {
  readonly agentId: number;
  readonly microUsd: number;
  readonly lastAt: number;
}

/** What the viewer may see spent on one issue, its shares largest first. */
export interface IssueSpent {
  readonly issue: Spend.Issue;
  /** Its title, as the Repo answers it; null where it has none. */
  readonly title: string | null;
  readonly microUsd: number;
  readonly shares: readonly Share[];
}

/** What the viewer may see of what was spent on issues here. */
export interface SpentHere {
  /** Every issue with something shown spent on it, largest first. */
  readonly issues: readonly IssueSpent[];
  /** What's shown in all. */
  readonly total: number;
  /** Whether something spent here was left out: an agent not readable or not asked, or rows past those read. */
  readonly withheld: boolean;
}

/** An issue's key, as the Repo keeps it: "#12", or ":path" for an issue file without a number. */
export const keyOf = (issue: Spend.Issue): string =>
  "number" in issue ? "#" + String(issue.number) : ":" + issue.path;

/**
 * Which rows may be counted, from the rows and each asked owner's answer: a row counts only when its
 * own owner was asked and named its agent.
 */
export function shownOf(
  rows: readonly Spend.Row[],
  more: boolean,
  readers: ReadonlyMap<number, ReadonlySet<number>>,
): SpentHere {
  const shown = rows.filter(
    (r) => readers.get(r.ownerId)?.has(r.agentId) === true,
  );
  const perIssue = new Map<
    string,
    { issue: Spend.Issue; title: string | null; shares: Map<number, Share> }
  >();
  for (const r of shown) {
    const key = keyOf(r.issue);
    const at = perIssue.get(key) ?? {
      issue: r.issue,
      title: r.title,
      shares: new Map<number, Share>(),
    };
    const was = at.shares.get(r.agentId);
    at.shares.set(r.agentId, {
      agentId: r.agentId,
      microUsd: (was?.microUsd ?? 0) + r.microUsd,
      lastAt: Math.max(was?.lastAt ?? 0, r.at),
    });
    perIssue.set(key, at);
  }
  const sum = (shares: readonly { readonly microUsd: number }[]): number =>
    shares.reduce((n, x) => n + x.microUsd, 0);
  const issues = [...perIssue.values()]
    .map((x) => {
      const shares = [...x.shares.values()];
      return {
        issue: x.issue,
        title: x.title,
        microUsd: sum(shares),
        shares: shares.sort((a, b) => b.microUsd - a.microUsd),
      };
    })
    .sort((x, y) => y.microUsd - x.microUsd);
  return {
    issues,
    total: sum(shown),
    withheld: more || shown.length < rows.length,
  };
}

/** Larger amounts first, then the lower id, so the order never depends on the rows' order. */
const largestFirst = (a: number, b: number, idA: number, idB: number): number =>
  b !== a ? b - a : idA - idB;

/**
 * The owners to ask and, for each, its agents: the owners with the most spent here first, at most
 * MAX_OWNERS, and at most MAX_PER_OWNER agents each, the largest spenders first. A row with no
 * owner (0) is never asked about.
 */
export function askOf(
  rows: readonly {
    readonly agentId: number;
    readonly ownerId: number;
    readonly microUsd: number;
  }[],
): ReadonlyMap<number, readonly number[]> {
  const byOwner = new Map<
    number,
    { total: number; agents: Map<number, number> }
  >();
  for (const r of rows) {
    if (r.ownerId <= 0) continue;
    const at = byOwner.get(r.ownerId) ?? { total: 0, agents: new Map() };
    at.total += r.microUsd;
    at.agents.set(r.agentId, (at.agents.get(r.agentId) ?? 0) + r.microUsd);
    byOwner.set(r.ownerId, at);
  }
  return new Map(
    [...byOwner.entries()]
      .sort((x, y) => largestFirst(x[1].total, y[1].total, x[0], y[0]))
      .slice(0, MAX_OWNERS)
      .map(([ownerId, { agents }]) => [
        ownerId,
        [...agents.entries()]
          .sort((x, y) => largestFirst(x[1], y[1], x[0], y[0]))
          .slice(0, MAX_PER_OWNER)
          .map(([agentId]) => agentId),
      ]),
  );
}

/** Dollars and cents, always (design-head): "$12.40", rounded down so it never claims more. */
export function dollars(microUsd: number): string {
  const cents = Math.floor(Math.max(0, microUsd) / 10_000);
  return (
    "$" +
    Math.floor(cents / 100).toLocaleString("en-US") +
    "." +
    String(cents % 100).padStart(2, "0")
  );
}
