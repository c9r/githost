/**
 * A conversation's timeline as entries, in time order, for the issue and pull request pages to
 * draw (projects/design/conversation/COMPONENTS.md on project/design: one Entry from two loaders).
 * Each loader keeps its own filters, with their reasons; the pages draw what it gives them. The
 * opening isn't an entry here: each page draws its subject's description first.
 */
import {
  ms,
  type IssueComment,
  type IssueEvent,
  type PullReview,
} from "./collab.ts";
import type { Thread } from "./threads.ts";

/** One thing in a conversation's timeline. */
export type Entry =
  /** Something someone wrote. */
  | { k: "comment"; at: number; c: IssueComment }
  /** Something that happened to the subject (EventRow says it). */
  | { k: "event"; at: number; e: IssueEvent }
  /** A pull request review, its line threads drawn inside it. */
  | { k: "review"; at: number; r: PullReview }
  /** A line thread that belongs to no review shown. */
  | { k: "thread"; at: number; t: Thread };

const byTime = (a: Entry, b: Entry) => a.at - b.at;

/**
 * A database issue's timeline: its comments and its events. The `opened` event is left out: the
 * page draws the opening itself, as its first entry.
 */
export function issueEntries(
  comments: IssueComment[],
  events: IssueEvent[],
): Entry[] {
  return [
    ...comments.map((c): Entry => ({ k: "comment", at: ms(c.created_at), c })),
    ...events
      .filter((e) => e.event !== "opened")
      .map((e): Entry => ({ k: "event", at: ms(e.created_at), e })),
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
export function pullEntries(p: {
  comments: IssueComment[];
  events: IssueEvent[];
  reviews: PullReview[];
  /** Line threads that belong to no review shown. */
  loose: Thread[];
  /** Reviews that hold line threads. */
  withThreads: ReadonlySet<number>;
  merged: boolean;
}): Entry[] {
  const mergedAs = new Set(
    p.events.flatMap((e) =>
      e.event === "merged" && e.commit_id !== null ? [e.commit_id] : [],
    ),
  );
  const theMerge = (e: IssueEvent) =>
    p.merged &&
    (e.event === "merged" ||
      ((e.event === "closed" || e.event === "referenced") &&
        mergedAs.has(e.commit_id ?? "")));
  return [
    ...p.comments.map((c): Entry => ({
      k: "comment",
      at: ms(c.created_at),
      c,
    })),
    ...p.events
      .filter(
        (e) =>
          !["opened", "submitted", "created"].includes(e.event) && !theMerge(e),
      )
      .map((e): Entry => ({ k: "event", at: ms(e.created_at), e })),
    ...p.reviews
      .filter(
        (r) =>
          r.state !== "COMMENTED" ||
          (r.body ?? "") !== "" ||
          p.withThreads.has(r.id),
      )
      .map((r): Entry => ({ k: "review", at: ms(r.submitted_at), r })),
    ...p.loose.map((t): Entry => ({
      k: "thread",
      at: ms(t.root.created_at),
      t,
    })),
  ].sort(byTime);
}
