// Review comments grouped into threads (a first comment and its replies), as GitHub shows them.
import type { ReviewComment } from "./collab";
import { parsePatch } from "./diff";
import { hasSuggestion } from "./markdown";

export interface Thread {
  id: number;
  root: ReviewComment;
  comments: ReviewComment[];
  path: string;
  line: number | null;
  side: "LEFT" | "RIGHT";
  /** Anchored to an earlier head: the line may have moved since. */
  outdated: boolean;
  suggestion: boolean;
  /** Replies past the ones the read that brought it holds (repo's per-thread cap); absent when none. */
  later?: number | undefined;
}

/** The threads whose roots `cut` names marked with how many later replies the read left out. */
export function withMore(
  ts: Thread[],
  cut: ReadonlyMap<number, number>,
): Thread[] {
  return ts.map((t) => {
    const later = cut.get(t.root.id);
    return later === undefined ? t : { ...t, later };
  });
}

/**
 * Each cut thread of a read, by its root, with the replies it left out: repo's `replies` (every live
 * reply) less those it carried, at least 1 since the read says there are more.
 */
export function laterReplies(
  items: readonly {
    threadId: number;
    more: boolean;
    replies: number;
    comments: readonly unknown[];
  }[],
): Map<number, number> {
  return new Map(
    items
      .filter((t) => t.more)
      .map((t): [number, number] => [
        t.threadId,
        Math.max(1, t.replies - (t.comments.length - 1)),
      ]),
  );
}

export function threads(comments: ReviewComment[], head: string): Thread[] {
  const byId = new Map(comments.map((c) => [c.id, c]));
  const rootOf = (c: ReviewComment): ReviewComment => {
    let r = c;
    for (
      let i = 0;
      i < 50 && r.in_reply_to_id !== undefined && byId.has(r.in_reply_to_id);
      i++
    )
      r = byId.get(r.in_reply_to_id)!;
    return r;
  };
  const out = new Map<number, Thread>();
  for (const c of [...comments].sort(
    (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at),
  )) {
    const root = rootOf(c);
    let t = out.get(root.id);
    if (t === undefined) {
      t = {
        id: root.id,
        root,
        comments: [],
        path: root.path,
        line: root.line ?? root.original_line,
        side: root.side,
        outdated:
          root.line === null ||
          (root.commit_id !== null &&
            root.commit_id !== "" &&
            root.commit_id !== head),
        suggestion: false,
      };
      out.set(root.id, t);
    }
    t.comments.push(c);
    if (hasSuggestion(c.body)) t.suggestion = true;
  }
  return [...out.values()];
}

/** The lines a comment's anchor covers, from its diff hunk (the hunk ends at the commented line). */
export function anchoredLines(c: ReviewComment): string[] {
  if (c.diff_hunk === "") return [];
  const lines = parsePatch(c.diff_hunk).filter(
    (l) => l.t !== "hunk" && l.t !== "meta",
  ) as { t: string; text: string }[];
  const want =
    c.start_line !== null &&
    c.start_line !== 0 &&
    c.line !== null &&
    c.line !== 0
      ? c.line - c.start_line + 1
      : 1;
  return lines
    .filter((l) => (c.side === "LEFT" ? l.t !== "add" : l.t !== "del"))
    .slice(-want)
    .map((l) => l.text);
}
