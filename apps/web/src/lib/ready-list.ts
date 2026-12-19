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
    (pull.myVerdict === null || !pull.myVerdict.current)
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
      entry: e,
      agentId: from(e),
      since: e.waitingSince ?? e.updatedAt,
    });
  }
  for (const e of i.mentioned) {
    if (e.state !== "open" || e.authorId === i.viewer || !once(e)) continue;
    items.push({
      kind: "mention",
      entry: e,
      agentId: from(e),
      since: e.updatedAt,
    });
  }
  const asked = (it: ReadyItem) =>
    it.kind === "mention" ||
    (i.viewer !== null &&
      it.entry.pull?.waitingOn.accounts.includes(i.viewer) === true);
  return items.sort((a, b) => {
    const first = Number(asked(b)) - Number(asked(a));
    return first === 0 ? a.since - b.since : first;
  });
}
