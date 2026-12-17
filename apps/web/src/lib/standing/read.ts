// What other pages read of a board and of the reviews: a board's open issues, and whether a pull
// request is ready for the viewer's review. (The repository Standing page that read the rest is gone:
// its information moved to the Project, Home and the agents' pages.)

import type * as Record_ from "@githost/repo/record";
import type { Listed } from "../reviews/read";

/** Whether a card's own schema, or the page's, says it's closed. */
export function openCards(board: Record_.Board | null): Record_.Card[] {
  const schema = board?.schema ?? null;
  if (board === null || schema === null) return [];
  return board.columns
    .flatMap((c) => c.cards)
    .filter((c) =>
      c.schema === null
        ? c.column === null || c.column !== schema.closed
        : c.state === null || c.state !== c.schema.states.at(-1),
    );
}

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
