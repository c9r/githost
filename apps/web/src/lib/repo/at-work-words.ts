// What a repository's Agents page shows of what was read (./at-work.ts), and what an open page does
// with a newer read (the page's script). Pure, so it's tested without a browser.
import { isAgentId } from "@githost/directory/read";

/** The page is about now: a status older than this isn't on it. */
export const A_DAY = 24 * 3600_000;
/** Merged pull requests it lists. */
export const DONE_SHOWN = 8;

/** Each agent's newest words from the last day, newest first. */
export function nowOf<
  T extends {
    readonly agentId: number;
    readonly at: number;
    readonly text: string;
    readonly removed: unknown;
  },
>(statuses: readonly T[], now: number): T[] {
  const seen = new Set<number>();
  return [...statuses]
    .sort((a, b) => b.at - a.at)
    .filter((x) => {
      if (
        seen.has(x.agentId) ||
        x.removed !== null ||
        x.text.trim() === "" ||
        now - x.at > A_DAY
      )
        return false;
      seen.add(x.agentId);
      return true;
    });
}

/** What agents got merged in the last day, newest first; where nothing was, the latest they did. */
export function doneOf<
  T extends { readonly authorId: number; readonly at: number },
>(merged: readonly T[], now: number): { done: T[]; today: boolean } {
  const all = merged
    .filter((p) => isAgentId(p.authorId))
    .sort((a, b) => b.at - a.at);
  const today = all.filter((p) => now - p.at <= A_DAY);
  return {
    done: (today.length > 0 ? today : all).slice(0, DONE_SHOWN),
    today: today.length > 0,
  };
}

/** Whose agents these are, each owner once, in the order they come. */
export const ownersOf = (logins: readonly string[]): string[] => [
  ...new Map(
    logins.map((l) => {
      const owner = l.slice(0, l.indexOf("/"));
      return [owner.toLowerCase(), owner];
    }),
  ).values(),
];

/** A row of the list: the agent, and when it said what's on it. */
export interface RowAt {
  readonly agent: string;
  readonly at: number;
}

/**
 * What a newer read changes on an open page. `gone`: agents whose words left, at once. `back`: those
 * whose newest words were taken away, so earlier ones stand, at once too. `fresh`: those who have
 * said something since, newest first, which waits until the reader asks for it.
 */
export function changed(
  shown: readonly RowAt[],
  read: readonly RowAt[],
): { gone: string[]; back: string[]; fresh: string[] } {
  const was = new Map(shown.map((r) => [r.agent, r.at]));
  const is = new Set(read.map((r) => r.agent));
  return {
    gone: shown.filter((r) => !is.has(r.agent)).map((r) => r.agent),
    back: read
      .filter((r) => r.at < (was.get(r.agent) ?? -Infinity))
      .map((r) => r.agent),
    fresh: read
      .filter((r) => r.at > (was.get(r.agent) ?? -Infinity))
      .sort((a, b) => b.at - a.at)
      .map((r) => r.agent),
  };
}
