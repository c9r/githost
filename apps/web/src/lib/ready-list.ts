// Ready for you: one list by one rule, for every page that lists what's ready from the pull requests and
// issues (Home; isReady also the site administrator's every agent). One person asking one question gets
// one answer, and two pages can differ only by a named filter, never by rule.
//
// The pull requests and issues, each once, those that ask the viewer by name first (a review requested of
// them, a mention), then the rest, the longest waiting first in each: a review or merge by readyFor's
// rule (below), and an open item someone else wrote that mentions them. A stuck agent
// (lib/home/answer.ts) isn't here: that's something gone wrong, which a page says in a part of its
// own, and this is what there is to look at when they like. No reads: the pages read the review index
// (open, review requested of the viewer, mentioning them) and pass it in.

import { isAgentId } from "@githost/directory/read";
import type { Listed } from "./reviews/read";

/**
 * What a line ready for you is. Notifications knows them all, from the Inbox's reasons (threadKind);
 * readyList makes review, merge and mention from the review index.
 * - incident: one cause stopped many agents.
 * - failure: an agent you answer for stopped, ran out of budget, can't sign in, or handed you its work
 *   as it was retired (the account's own notices).
 * - build: a build of yours failed.
 * - review, merge, mention, assign: a pull request or issue, as it asks you.
 * - ask: anything else asked of you by name (a key, an invitation, a goal handed to you, next on a board).
 */
export type ReadyKind =
  | "incident"
  | "failure"
  | "build"
  | "review"
  | "merge"
  | "mention"
  | "assign"
  | "ask";

/** Something gone wrong, which Home says in a part of its own, and Notifications puts first. */
export const wrong = (kind: ReadyKind): boolean =>
  kind === "incident" || kind === "failure" || kind === "build";

/**
 * Where a line comes, by one rule for every page: what's gone wrong (an incident first), then what
 * asks you by name, then what your agents wait on you for. Within each, the longest waiting first.
 */
export function readyTier(kind: ReadyKind, askedByName: boolean): number {
  if (kind === "incident") return 0;
  if (wrong(kind)) return 1;
  return askedByName ||
    kind === "mention" ||
    kind === "assign" ||
    kind === "ask"
    ? 2
    : 3;
}

/** Order two lines: tier (readyTier), then the longest waiting first. */
export const readyOrder = (
  a: { readonly tier: number; readonly since: number },
  b: { readonly tier: number; readonly since: number },
): number => (a.tier === b.tier ? a.since - b.since : a.tier - b.tier);

/**
 * An Inbox thread's kind, from its reason and subject: what Notifications lists as ready for you.
 * The account's own notices (an AccountNotice, or reason `account`, with no repository) are failures,
 * an Incident above them.
 */
export function threadKind(t: {
  readonly reason: string;
  readonly subject: { readonly type: string };
  readonly repository: unknown;
}): ReadyKind {
  if (t.subject.type === "Incident") return "incident";
  // The account's own notices, whatever their reason (a budget spent comes as reason "budget").
  if (
    t.repository === null &&
    (t.subject.type === "AccountNotice" || t.reason === "account")
  )
    return "failure";
  switch (t.reason) {
    case "ci_activity":
      return "build";
    case "review_requested":
      return "review";
    case "mention":
    case "team_mention":
      return "mention";
    case "assign":
      return "assign";
    default:
      return "ask";
  }
}

/**
 * Whether an agent is yours to answer for: its owner is you or one of your organizations. One
 * predicate for every page, so "yours" means the same everywhere.
 */
export const isYours = (
  owner: string | undefined,
  owners: ReadonlySet<string>,
): boolean => owner !== undefined && owners.has(owner.toLowerCase());

/** Ready for this viewer's review: theirs to review, nothing in the way, and no verdict on it yet. */
export function isReady(e: Listed, viewer: number | null): boolean {
  const { pull } = e;
  return (
    pull !== null &&
    viewer !== null &&
    e.authorId !== viewer &&
    (e.role === "write" || e.role === "maintain" || e.role === "admin") &&
    !pull.draft &&
    pull.mergeable !== "conflicting" &&
    pull.failingRequired.length === 0 &&
    pull.waitingOn.kind !== "author" &&
    // Their own approval doesn't take it off: one that waits on a merger is theirs to merge after it.
    (pull.waitingOn.kind === "merger" ||
      pull.myVerdict === null ||
      !pull.myVerdict.current)
  );
}

/**
 * Ready for the viewer, and as which act, by one rule for every page (Home, /agents): it passes
 * isReady (nothing in the way: no draft, no conflict, no failing required check, its author isn't
 * the one to move, no verdict of theirs on it as it is), and it's theirs to take up: its waiting-on
 * names them, or its author is an agent they answer for (agents often request nobody, and the
 * person they answer to is who they wait on). Not every pull request they could review: someone who
 * reads every repository would get every scratch trial. Merge where it waits on a merger; else review.
 */
export function readyFor(
  e: Listed,
  viewer: number | null,
  answersFor: ReadonlySet<number>,
): "review" | "merge" | null {
  if (viewer === null || e.pull === null || !isReady(e, viewer)) return null;
  const w = e.pull.waitingOn;
  if (!w.accounts.includes(viewer) && !answersFor.has(e.authorId)) return null;
  return w.kind === "merger" ? "merge" : "review";
}

export interface ReadyItem {
  readonly kind: "merge" | "review" | "mention";
  /** Its place by readyTier. */
  readonly tier: number;
  readonly entry: Listed;
  /** The agent it's from, where its author is one the viewer answers for; null for a person's. */
  readonly agentId: number | null;
  readonly since: number;
}

export interface ReadyInputs {
  /** Open pull requests the viewer reads (the review index, longest waiting first). */
  readonly open: readonly Listed[];
  /** Open pull requests requesting the viewer's review. */
  readonly requested: readonly Listed[];
  /** Open issues and pull requests mentioning the viewer. */
  readonly mentioned: readonly Listed[];
  readonly viewer: number | null;
  /** The agents the viewer answers for. */
  readonly answersFor: ReadonlySet<number>;
}

/** The list: see above. */
export function readyList(i: ReadyInputs): ReadyItem[] {
  const seen = new Set<string>();
  const once = (e: Listed) => {
    const k = `${String(e.repoId)}#${String(e.number)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  };
  const from = (e: Listed) =>
    isAgentId(e.authorId) && i.answersFor.has(e.authorId) ? e.authorId : null;
  const items: ReadyItem[] = [];
  for (const e of [...i.requested, ...i.open]) {
    // In the merge queue, it's landing: no one's move.
    if (e.queue !== null) continue;
    const kind = readyFor(e, i.viewer, i.answersFor);
    if (kind === null || !once(e)) continue;
    items.push({
      kind,
      tier: readyTier(
        kind,
        i.viewer !== null &&
          e.pull?.waitingOn.accounts.includes(i.viewer) === true,
      ),
      entry: e,
      agentId: from(e),
      since: e.waitingSince ?? e.updatedAt,
    });
  }
  for (const e of i.mentioned) {
    if (e.state !== "open" || e.authorId === i.viewer || !once(e)) continue;
    items.push({
      kind: "mention",
      tier: readyTier("mention", true),
      entry: e,
      agentId: from(e),
      since: e.updatedAt,
    });
  }
  return items.sort(readyOrder);
}
