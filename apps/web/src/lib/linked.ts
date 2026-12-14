// A conversation's linked pull requests: the ones in this repository that named it, from its
// cross-reference events (COMPONENTS.md: Linked is derived, not an entry). The issue page's Side
// lists them and its next-step band names the one in motion.
import { ms, type IssueEvent } from "./collab";
import { pullPath } from "./format";

/** A cross-reference's source, with the state the API gives once it has one. */
export type LinkedSource = NonNullable<IssueEvent["source"]>["issue"] & {
  state?: string;
  pull_request?: { url: string; merged_at?: string | null };
};
export interface Linked {
  src: LinkedSource;
  /** Who named it here. */
  by: string;
  at: number;
}

/** This repository's pull requests that named the conversation, newest first, each once. */
export function linkedPulls(repo: string, events: IssueEvent[]): Linked[] {
  const linked = new Map<number, Linked>();
  // The source's page is this repository's pull path: another repository's don't count.
  const here = (u: string) => {
    try {
      return new URL(u).pathname;
    } catch {
      return u;
    }
  };
  for (const e of events) {
    const src: LinkedSource | undefined = e.source?.issue;
    if (
      e.event !== "cross-referenced" ||
      src?.pull_request === undefined ||
      here(src.html_url) !== pullPath(repo, src.number)
    )
      continue;
    linked.set(src.number, {
      src,
      by: e.actor?.login ?? "",
      at: ms(e.created_at),
    });
  }
  return [...linked.values()].sort((a, b) => b.at - a.at);
}

/** A linked pull request's state in a word, or null until the API gives one (it counts as open). */
export const pullWord = (
  x: LinkedSource,
): "merged" | "closed" | "open" | null =>
  x.pull_request?.merged_at != null
    ? "merged"
    : x.state === "closed"
      ? "closed"
      : x.state === "open"
        ? "open"
        : null;
