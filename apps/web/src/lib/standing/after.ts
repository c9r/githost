// What followed a guess, for whoever comes back to it: the newest comment on its issue, since the
// agent said it, that names the agent, and whether the agent has said anything since that comment.
// A correction is such a comment (an @-mention brings it to the agent), and the agent answers in its
// next status; nothing else is kept. Read from one page of the repository's comments since the
// oldest guess shown, so it only ever says what it found: a comment past that page isn't claimed
// absent, it's just not shown.

/** A comment as the repository's comment list gives it. */
export interface ListedComment {
  readonly commentId: number;
  /** The issue's number, a numbered issue file's included. */
  readonly issue: number;
  readonly author: { readonly accountId: number };
  readonly body: string;
  readonly createdAt: number;
}

/** The guess, where it was said and by whom. */
export interface GuessAt {
  /** The agent's full login, `owner/name`. */
  readonly agent: string;
  readonly ownerId: number;
  /** The issue's number in this repository; null when it isn't one here. */
  readonly issue: number | null;
  /** When the status that says it was left. */
  readonly at: number;
}

export interface After {
  readonly asked: {
    readonly commentId: number;
    readonly issue: number;
    readonly authorId: number;
    readonly at: number;
    /** Its first line, as the page quotes it. */
    readonly words: string;
  };
  /** The agent's newest status, when it's newer than the comment; null when it has said nothing since. */
  readonly since: { readonly at: number; readonly text: string } | null;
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

/** What followed `guess`, or null when nothing on the page names its agent on its issue since. */
export function afterGuess(
  guess: GuessAt,
  comments: readonly ListedComment[],
  newest: { readonly at: number; readonly text: string } | null,
): After | null {
  if (guess.issue === null) return null;
  const asked = comments
    .filter(
      (c) =>
        c.issue === guess.issue &&
        c.createdAt > guess.at &&
        mentions(c.body, guess.agent, c.author.accountId === guess.ownerId),
    )
    .reduce<ListedComment | undefined>(
      (newer, c) =>
        newer === undefined || c.createdAt >= newer.createdAt ? c : newer,
      undefined,
    );
  if (asked === undefined) return null;
  return {
    asked: {
      commentId: asked.commentId,
      issue: asked.issue,
      authorId: asked.author.accountId,
      at: asked.createdAt,
      words: firstWords(asked.body),
    },
    since:
      newest !== null && newest.at > asked.createdAt
        ? { at: newest.at, text: newest.text }
        : null,
  };
}
