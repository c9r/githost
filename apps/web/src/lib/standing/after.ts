// After you answer: what you asked your agents here, in a comment that @-mentions them, and whether
// each has said anything since. A correction of a guess is such a comment, and the agent answers in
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
}

/** An agent the page knows, as a comment might name it. */
export interface Named {
  readonly agentId: number;
  /** Its full login, `owner/name`. */
  readonly login: string;
  readonly ownerId: number;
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
    /** The agent's newest status, when it's newer than the comment; null when it hasn't said anything since. */
    readonly since: { readonly at: number; readonly text: string } | null;
    readonly run: Run;
  }[];
}

/** How much of a comment's first line the page quotes. */
const WORDS = 160;

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether `body` @-mentions the agent: by its full login, or by its bare name when its owner wrote
 * it, as an owner names their own agent. A mention inside code is still a mention here; githost's
 * own mention parsing decides who hears it, and this only finds the comment.
 */
export function mentions(body: string, agent: string, bare: boolean): boolean {
  const name = agent.slice(agent.indexOf("/") + 1);
  const names = bare && name !== agent ? [agent, name] : [agent];
  return names.some((n) =>
    new RegExp(`(^|[^\\w/@-])@${escaped(n)}(?![\\w/-])`, "i").test(body),
  );
}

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
 * The viewer's comments that name an agent the page knows, newest first. An agent named in several
 * is under the newest only, since its status after that answers them all.
 */
export function askedBy(
  viewerId: number,
  comments: readonly ListedComment[],
  agents: readonly Named[],
): Asked[] {
  const seen = new Set<number>();
  return [...comments]
    .filter((c) => c.author.accountId === viewerId)
    .sort((a, b) => b.createdAt - a.createdAt || b.commentId - a.commentId)
    .flatMap((c) => {
      const named = agents.filter(
        (a) =>
          !seen.has(a.agentId) &&
          mentions(c.body, a.login, a.ownerId === viewerId),
      );
      for (const a of named) seen.add(a.agentId);
      return named.length === 0
        ? []
        : [
            {
              commentId: c.commentId,
              issue: c.issue,
              at: c.createdAt,
              words: firstWords(c.body),
              agents: named.map((a) => ({
                agentId: a.agentId,
                run: a.run,
                since:
                  a.newest !== null && a.newest.at > c.createdAt
                    ? a.newest
                    : null,
              })),
            },
          ];
    });
}
