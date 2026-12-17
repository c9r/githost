// After you answer: what you asked your agents here, in a comment that @-mentions them, whether each
// heard it (the comment's own `mentioned`, kept when the agent's session took the mention in), and
// whether each has said anything since. A correction of a guess is such a comment, and the agent answers in
// its next status (which drops the guess, so the guess itself is gone from the page by then); nothing
// else is kept. Read from one page of the repository's comments of the last few days, so it only
// ever says what it found: a comment past that page isn't claimed absent, it's just not shown.

import type { Run } from "./run.ts";

/** A comment as the repository's comment list gives it. */
export interface ListedComment {
  readonly commentId: number;
  /** The issue's number, a numbered issue file's included. */
  readonly issue: number;
  readonly author: { readonly accountId: number };
  readonly body: string;
  readonly createdAt: number;
  /** The agents it mentions, in mention order, and when each heard it; absent when it mentions none. */
  readonly mentioned?:
    | readonly {
        readonly accountId: number;
        readonly heard: {
          readonly at: number;
          readonly session: string | null;
        } | null;
      }[]
    | undefined;
}

/** An agent the page knows, as a comment might name it. */
export interface Named {
  readonly agentId: number;
  /** Its newest status, when it has one. */
  readonly newest: { readonly at: number; readonly text: string } | null;
  /** Where the session its newest status was said in stands (./run.ts): why it may not have heard. */
  readonly run: Run;
}

/** A comment of the viewer's that asked agents something, and whether each has said anything since. */
export interface Asked {
  readonly commentId: number;
  readonly issue: number;
  readonly at: number;
  /** Its first line past its mentions, as the page quotes it. */
  readonly words: string;
  readonly agents: readonly {
    readonly agentId: number;
    /** When its session took the comment in; null while it hasn't. */
    readonly heard: {
      readonly at: number;
      readonly session: string | null;
    } | null;
    /** The agent's newest status, when it's newer than the comment; null when it hasn't said anything since. */
    readonly since: { readonly at: number; readonly text: string } | null;
    readonly run: Run;
  }[];
}

/** How much of a comment's first line the page quotes. */
const WORDS = 160;

/** A comment's first line that has words past the mentions it opens with, cut to WORDS. */
export function firstWords(body: string): string {
  const line =
    body
      .split("\n")
      .map((l) => l.replace(/^(\s*@[\w/-]+[,:]?)+/, "").trim())
      .find((l) => l !== "") ?? "";
  return line.length > WORDS ? line.slice(0, WORDS - 1).trimEnd() + "…" : line;
}

/**
 * The viewer's comments that mention an agent the page knows, newest first. An agent mentioned in
 * several is under the newest only, since its status after that answers them all.
 */
export function askedBy(
  viewerId: number,
  comments: readonly ListedComment[],
  agents: readonly Named[],
): Asked[] {
  const known = new Map(agents.map((a) => [a.agentId, a]));
  const seen = new Set<number>();
  return [...comments]
    .filter((c) => c.author.accountId === viewerId)
    .sort((a, b) =>
      b.createdAt !== a.createdAt
        ? b.createdAt - a.createdAt
        : b.commentId - a.commentId,
    )
    .flatMap((c) => {
      const named = (c.mentioned ?? []).flatMap((m) => {
        const a = known.get(m.accountId);
        if (a === undefined || seen.has(a.agentId)) return [];
        seen.add(a.agentId);
        return [{ agent: a, heard: m.heard }];
      });
      return named.length === 0
        ? []
        : [
            {
              commentId: c.commentId,
              issue: c.issue,
              at: c.createdAt,
              words: firstWords(c.body),
              agents: named.map(({ agent, heard }) => ({
                agentId: agent.agentId,
                heard,
                run: agent.run,
                since:
                  agent.newest !== null && agent.newest.at > c.createdAt
                    ? agent.newest
                    : null,
              })),
            },
          ];
    });
}
