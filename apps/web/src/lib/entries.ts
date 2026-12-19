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
  /** Null where nobody knows yet (an issue file's comment whose commit the record hasn't found). */
  created_at: string | null;
}
interface Happened extends Dated {
  event: string;
  commit_id: string | null;
  /** Who did it: pushes in a row are folded only when one person made them. */
  actor?: { login: string } | null;
  /** head_ref_pushed: the head before the push. */
  before?: string | null | undefined;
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

/** When something happened, in ms; 0 when it isn't known, so it orders first, as the oldest. */
const ms = (iso: string | null): number =>
  iso !== null && iso !== "" ? Date.parse(iso) : 0;

/** One thing in a conversation's timeline. */
export type Entry<C, E, R = never, T = never> =
  /** Something someone wrote. */
  | { k: "comment"; at: number; c: C }
  /** Something that happened to the subject (EventRow says it). */
  | { k: "event"; at: number; e: E; pushes?: Pushes }
  /** A pull request review, its line threads drawn inside it. */
  | { k: "review"; at: number; r: R }
  /** A line thread that belongs to no review shown. */
  | { k: "thread"; at: number; t: T };

/** Pushes in a row folded into the newest's line: how many, and the head before the first. */
export interface Pushes {
  n: number;
  from: string | null;
}

const byTime = (a: { at: number }, b: { at: number }) => a.at - b.at;

/**
 * Pushes in a row by one person, with nothing else between them, are one line: the newest, saying
 * how many there were and where the first started, so a run of small pushes doesn't bury the
 * conversation. A force push stays a line of its own: it rewrote what was there, and says over what.
 */
function foldPushes<C, E extends Happened, R, T>(
  entries: Entry<C, E, R, T>[],
): Entry<C, E, R, T>[] {
  const out: Entry<C, E, R, T>[] = [];
  for (const x of entries) {
    const last = out.at(-1);
    if (
      x.k === "event" &&
      x.e.event === "head_ref_pushed" &&
      last?.k === "event" &&
      last.e.event === "head_ref_pushed" &&
      (last.e.actor?.login ?? null) === (x.e.actor?.login ?? null)
    )
      out[out.length - 1] = {
        ...x,
        pushes: {
          n: (last.pushes?.n ?? 1) + 1,
          from:
            last.pushes !== undefined
              ? last.pushes.from
              : (last.e.before ?? null),
        },
      };
    else out.push(x);
  }
  return out;
}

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
 * - A merge is said once, by the Merged card that ends the page (who, into, as). Its events (merged,
 *   the closed that came with it, referenced) are in no promised order, and the closed one names no
 *   commit, so it's known by the merge's own time; none of them gets a row once it's merged.
 * - A review that only comments, with no text and no threads, says nothing: it's left out.
 * - Pushes in a row by one person are one line (foldPushes).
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
  const mergedAt = new Set(
    p.events.flatMap((e) => (e.event === "merged" ? [e.created_at] : [])),
  );
  const theMerge = (e: E) =>
    p.merged &&
    (e.event === "merged" ||
      (e.event === "closed" && mergedAt.has(e.created_at)) ||
      ((e.event === "closed" || e.event === "referenced") &&
        mergedAs.has(e.commit_id ?? "")));
  return foldPushes(
    [
      ...p.comments.map((c): Entry<C, E, R, T> => ({
        k: "comment",
        at: ms(c.created_at),
        c,
      })),
      ...p.events
        .filter(
          (e) =>
            !["opened", "submitted", "created"].includes(e.event) &&
            !theMerge(e),
        )
        .map((e): Entry<C, E, R, T> => ({
          k: "event",
          at: ms(e.created_at),
          e,
        })),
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
    ].sort(byTime),
  );
}

/** A board move or reorder: an issue file's `moved` (between columns) or `reordered` (its rank). */
interface Moving extends Happened {
  actor: { login: string } | null;
  /** moved: the column before and after; reordered: the rank. */
  from?: string | null | undefined;
  to?: string | null | undefined;
}
/** Board moves and reorders run together into one row: where it went from and to, how many. */
export type Move = {
  /** The column it left, and the one it's in now; null for a reorder alone. */
  from: string | null;
  to: string | null;
  /** How many moves between columns the row stands for. */
  moves: number;
  /** Whether any of them reordered it within a column. */
  reordered: boolean;
};

/** Moves and reorders by one person run together while they're this close and nothing else is between. */
export const MOVE_RUN_MS = 10 * 60 * 1000;

/**
 * An issue file's timeline: its comments (each entry's `at`) and the events of its history. A run
 * of board moves and reorders by the same person, nothing between them and each within
 * MOVE_RUN_MS of the last, is one row (`run`): on a busy board they'd bury the comments.
 */
export function fileEntries<C extends { at: string | null }, E extends Moving>(
  comments: C[],
  events: E[],
): Entry<C, E & { run?: Move }>[] {
  type Out = Entry<C, E & { run?: Move }>;
  const all: Out[] = [
    ...comments.map((c): Out => ({ k: "comment", at: ms(c.at ?? ""), c })),
    ...events.map((e): Out => ({ k: "event", at: ms(e.created_at), e })),
  ].sort(byTime);
  const board = (e: Moving) => e.event === "moved" || e.event === "reordered";
  const out: Out[] = [];
  for (const x of all) {
    const last = out.at(-1);
    if (
      x.k === "event" &&
      board(x.e) &&
      last !== undefined &&
      last.k === "event" &&
      board(last.e) &&
      x.e.actor !== null &&
      last.e.actor?.login === x.e.actor.login &&
      x.at - last.at <= MOVE_RUN_MS
    ) {
      const run = last.e.run ?? runOf(last.e);
      const step = runOf(x.e);
      const merged: Move = {
        from: run.moves > 0 ? run.from : step.from,
        to: step.moves > 0 ? step.to : run.to,
        moves: run.moves + step.moves,
        reordered: run.reordered || step.reordered,
      };
      out[out.length - 1] = {
        k: "event",
        at: x.at,
        e: { ...last.e, run: merged },
      };
    } else out.push(x);
  }
  return out;
}
const runOf = (e: Moving): Move =>
  e.event === "moved"
    ? { from: e.from ?? null, to: e.to ?? null, moves: 1, reordered: false }
    : { from: null, to: null, moves: 0, reordered: true };
