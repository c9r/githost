/**
 * A conversation's timeline as entries, in time order, for the issue and pull request pages to
 * draw (projects/design/conversation/COMPONENTS.md on project/design: one Entry from two loaders).
 * Each loader keeps its own filters, with their reasons; the pages draw what it gives them. The
 * opening isn't an entry here: each page draws its subject's description first.
 */
// The shapes the loaders read, and nothing more. The pages pass collab.ts's IssueComment,
// IssueEvent and PullReview and threads.ts's Thread, and get them back whole in the entries. This
// module imports none of the app, so its unit test (run by Node) never reaches the Workers-typed API.
interface Dated {
  created_at: string;
}
interface Happened extends Dated {
  event: string;
  commit_id: string | null;
}
interface Reviewed {
  id: number;
  state: string;
  body: string | null;
  submitted_at: string;
}
interface Rooted {
  root: Dated;
}

/** When something happened, in ms; 0 when it isn't known (collab.ts's `ms`). */
const ms = (iso: string): number => (iso !== "" ? Date.parse(iso) : 0);

/** One thing in a conversation's timeline. */
export type Entry<C, E, R = never, T = never> =
  /** Something someone wrote. */
  | { k: "comment"; at: number; c: C }
  /** Something that happened to the subject (EventRow says it). */
  | { k: "event"; at: number; e: E }
  /** A pull request review, its line threads drawn inside it. */
  | { k: "review"; at: number; r: R }
  /** A line thread that belongs to no review shown. */
  | { k: "thread"; at: number; t: T };

const byTime = (a: { at: number }, b: { at: number }) => a.at - b.at;

/**
 * A database issue's timeline: its comments and its events. The `opened` event is left out: the
 * page draws the opening itself, as its first entry.
 */
export function issueEntries<C extends Dated, E extends Happened>(
  comments: C[],
  events: E[],
): Entry<C, E>[] {
  return [
    ...comments.map((c): Entry<C, E> => ({
      k: "comment",
      at: ms(c.created_at),
      c,
    })),
    ...events
      .filter((e) => e.event !== "opened")
      .map((e): Entry<C, E> => ({ k: "event", at: ms(e.created_at), e })),
  ].sort(byTime);
}

/**
 * A pull request's timeline: its comments, events, reviews and the line threads no review holds.
 * - `opened`, `submitted` and `created` are left out: the opening, the reviews and the comments
 *   are entries of their own.
 * - A merge is said once, by the Merged card that ends the page (who, into, as). The API sends it
 *   as GitHub does: merged, closed and referenced, all with the merge commit, in no promised order;
 *   none of them gets a row of its own once it's merged.
 * - A review that only comments, with no text and no threads, says nothing: it's left out.
 */
export function pullEntries<
  C extends Dated,
  E extends Happened,
  R extends Reviewed,
  T extends Rooted,
>(p: {
  comments: C[];
  events: E[];
  reviews: R[];
  /** Line threads that belong to no review shown. */
  loose: T[];
  /** Reviews that hold line threads. */
  withThreads: ReadonlySet<number>;
  merged: boolean;
}): Entry<C, E, R, T>[] {
  const mergedAs = new Set(
    p.events.flatMap((e) =>
      e.event === "merged" && e.commit_id !== null ? [e.commit_id] : [],
    ),
  );
  const theMerge = (e: E) =>
    p.merged &&
    (e.event === "merged" ||
      ((e.event === "closed" || e.event === "referenced") &&
        mergedAs.has(e.commit_id ?? "")));
  return [
    ...p.comments.map((c): Entry<C, E, R, T> => ({
      k: "comment",
      at: ms(c.created_at),
      c,
    })),
    ...p.events
      .filter(
        (e) =>
          !["opened", "submitted", "created"].includes(e.event) && !theMerge(e),
      )
      .map((e): Entry<C, E, R, T> => ({ k: "event", at: ms(e.created_at), e })),
    ...p.reviews
      .filter(
        (r) =>
          r.state !== "COMMENTED" ||
          (r.body ?? "") !== "" ||
          p.withThreads.has(r.id),
      )
      .map((r): Entry<C, E, R, T> => ({
        k: "review",
        at: ms(r.submitted_at),
        r,
      })),
    ...p.loose.map((t): Entry<C, E, R, T> => ({
      k: "thread",
      at: ms(t.root.created_at),
      t,
    })),
  ].sort(byTime);
}
