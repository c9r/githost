// "Since you were last caught up": what githost knows has happened in a repository since the viewer
// last said they were caught up (their one marker, FEED_MARK, which Home's "I'm caught up" moves too). Only what
// githost records: what landed on the default branch, which cards closed, and whose sessions ended.
// A deploy, or anything else outside githost, isn't here, because githost doesn't know it.
//
// The marker moves only when the viewer says so (pages/[owner]/[repo]/standing/caught-up.ts),
// never by opening the page: a glance isn't catching up.

import type * as Repo from "@githost/repo/repo";
import type { Run } from "./run";

// The marker is the person's own, one for all of githost (lib/page.ts FEED_MARK), shared with Home:
// being caught up is about the person, not a repository (design-head, program#392).

/** A branch as the repository names it ("refs/heads/main", or "main"): its full ref and its short name. */
export const branchRef = (
  branch: string,
): { readonly ref: string; readonly name: string } =>
  branch.startsWith("refs/heads/")
    ? { ref: branch, name: branch.slice("refs/heads/".length) }
    : { ref: `refs/heads/${branch}`, name: branch };

/** The board's closed cards the page hands the island, newest change first. */
export const CLOSED_PASSED = 20;

/** The default branch's updates read for what landed: one page, newest first. */
export const LANDED_READ = 30;

/** Who landed on the default branch since, and how many times each. */
export interface Landed {
  /** The account that moved the branch; null for an update made for no one (a scheduled job's). */
  readonly by: number | null;
  readonly count: number;
}

export interface Since {
  /** When the viewer was last caught up (ms). */
  readonly at: number;
  /** Updates of the default branch since, by who made them, most first. */
  readonly landed: readonly Landed[];
  readonly landedTotal: number;
  /** The page read held only updates since: more may have landed than it counts. */
  readonly landedMore: boolean;
  /** Cards closed since, newest first. */
  readonly closed: readonly { readonly path: string; readonly title: string }[];
  /** Agents whose session ended since, with how. */
  readonly ended: readonly { readonly agentId: number; readonly run: Run }[];
}

/**
 * What happened since `at`. `log` is the default branch's newest updates, newest first (LANDED_READ
 * of them); `closed` the board's closed cards; `runs` each agent's session as its status reads.
 */
export function sinceOf(input: {
  readonly at: number;
  readonly log: readonly Repo.RefUpdate[];
  readonly closed: readonly {
    readonly path: string;
    readonly title: string;
    readonly changedAt: number | null;
  }[];
  readonly runs: readonly { readonly agentId: number; readonly run: Run }[];
}): Since {
  const { at } = input;
  const after = input.log.filter((u) => u.at > at);
  const counts = new Map<number | null, number>();
  for (const u of after) {
    const by = u.by?.accountId ?? null;
    counts.set(by, (counts.get(by) ?? 0) + 1);
  }
  const landed = [...counts]
    .map(([by, count]) => ({ by, count }))
    .sort((a, b) => b.count - a.count);
  return {
    at,
    landed,
    landedTotal: after.length,
    landedMore:
      after.length === input.log.length && input.log.length >= LANDED_READ,
    closed: input.closed
      .filter((c) => c.changedAt !== null && c.changedAt > at)
      .sort((a, b) => (b.changedAt ?? 0) - (a.changedAt ?? 0))
      .map(({ path, title }) => ({ path, title })),
    ended: input.runs.filter((r) => r.run.kind === "over" && r.run.at > at),
  };
}

/** Whether anything happened since: with nothing, the page says so in a line. */
export const anything = (s: Since): boolean =>
  s.landedTotal > 0 || s.closed.length > 0 || s.ended.length > 0;
