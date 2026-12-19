// An agent's pull requests, as its page shows them: what it has in front of the viewer, what's going
// wrong on what it has open, and what it merged, with the evidence each carries (size, checks,
// reviews). One read: the merged reads' reviews narrowed to its authorship (lib/reviews/read.ts),
// which lists only repositories the viewer reads. It's GitHub search's `is:pr author:<agent>`, the
// shape MECHANISMS §1 serves it in once the owner's open-items rows land.
import type { Listed } from "../reviews/read";

/**
 * The most of its pull requests the overview reads: its newest updated, open and closed. An open one
 * left alone while it merged this many others isn't read, so the page says when there are more
 * (AgentProfile.pullsMore).
 */
export const PULLS_READ = 50;

/** How many merged ones the page lists before "Show more". */
export const MERGED_SHOWN = 8;

export interface AgentPull {
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly state: "open" | "closed" | "merged";
  readonly draft: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly mergedAt: number | undefined;
  readonly additions: number | undefined;
  readonly deletions: number | undefined;
  readonly files: number | undefined;
  /** Every check at its head, rolled up; undefined where none reported. */
  readonly checks: "failing" | "pending" | "passing" | undefined;
  /** The required checks failing at its head, with where each says to look. */
  readonly failing: readonly {
    readonly name: string;
    readonly url: string | undefined;
  }[];
  readonly review: "none" | "commented" | "approved" | "changes_requested";
  readonly conflicting: boolean;
  /** Whose move it is, and who by login. */
  readonly move: "author" | "reviewers" | "merger" | "nobody";
  readonly moveBy: readonly string[];
  /** The move is the viewer's: they're asked to review it, or it's theirs to merge. */
  readonly forViewer: boolean;
  /** Since when it has been someone's move; undefined for a closed one. */
  readonly since: number | undefined;
}

/** One listed entry as a pull, or nothing for an issue. */
export function pullOf(
  e: Listed,
  repo: string,
  loginOf: (id: number) => string,
  viewerId: number | null,
): AgentPull | null {
  const p = e.pull;
  if (e.kind !== "pull" || p === null) return null;
  const moveIds = p.waitingOn.accounts;
  return {
    repo,
    number: e.number,
    title: e.title,
    state: e.state,
    draft: p.draft,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    mergedAt: e.mergedAt ?? undefined,
    additions: p.additions ?? undefined,
    deletions: p.deletions ?? undefined,
    files: p.changedFiles ?? undefined,
    checks: p.checks ?? undefined,
    failing: p.failingRequired.map((name, i) => ({
      name,
      url: p.failingUrls[i] ?? undefined,
    })),
    review: p.reviewState,
    conflicting: p.mergeable === "conflicting",
    move: p.waitingOn.kind,
    moveBy: moveIds.map(loginOf),
    forViewer:
      e.state === "open" &&
      viewerId !== null &&
      (p.waitingOn.kind === "reviewers" || p.waitingOn.kind === "merger") &&
      moveIds.includes(viewerId),
    since: e.state === "open" ? (e.waitingSince ?? e.createdAt) : undefined,
  };
}

/** What's wrong with an open pull, in a few words, worst first; empty when nothing is. */
export function troubles(p: AgentPull): readonly string[] {
  if (p.state !== "open") return [];
  return [
    ...(p.checks === "failing"
      ? [
          p.failing.length > 0
            ? `${p.failing.length === 1 ? "a check" : `${String(p.failing.length)} checks`} failing`
            : "checks failing",
        ]
      : []),
    ...(p.review === "changes_requested" ? ["changes requested"] : []),
    ...(p.conflicting ? ["conflicts with its base"] : []),
  ];
}

/**
 * What a merged pull went in without, in a few words each: what a person checking on a merge looks
 * for, so its row says it and never leaves it to be noticed. Checks are "on record" because an entry
 * from before checks were carried reads the same as one where none reported.
 */
export function mergedWithout(p: AgentPull): readonly string[] {
  if (p.state !== "merged") return [];
  return [
    ...(p.checks === undefined ? ["no checks on record"] : []),
    ...(p.review === "none" ? ["no review"] : []),
    ...(p.review === "commented" ? ["reviewed, not approved"] : []),
    ...(p.review === "changes_requested" ? ["changes were requested"] : []),
  ];
}

export interface PullsShown {
  /** Open, and the viewer's move: a review or a merge. Longest waiting first. */
  readonly ready: readonly AgentPull[];
  /** Open with something wrong: failing checks, changes requested, conflicts. Newest first. */
  readonly wrong: readonly AgentPull[];
  /** Open, neither of those: in review elsewhere, or still its own. */
  readonly open: readonly AgentPull[];
  /** Merged, newest first. */
  readonly merged: readonly AgentPull[];
}

/** Its pulls by what the viewer does with each. A pull is in one list only, the first that takes it. */
export function pullsShown(pulls: readonly AgentPull[]): PullsShown {
  const ready = pulls.filter((p) => p.forViewer && troubles(p).length === 0);
  const wrong = pulls.filter((p) => troubles(p).length > 0);
  const taken = new Set([...ready, ...wrong]);
  return {
    ready: [...ready].sort((a, b) => (a.since ?? 0) - (b.since ?? 0)),
    wrong: [...wrong].sort((a, b) => b.updatedAt - a.updatedAt),
    open: pulls.filter((p) => p.state === "open" && !taken.has(p)),
    merged: pulls
      .filter((p) => p.state === "merged")
      .sort((a, b) => (b.mergedAt ?? 0) - (a.mergedAt ?? 0)),
  };
}
