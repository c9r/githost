// A comment as a repository's comment list gives it, and its first words, as a page quotes it. Pure, so
// it's tested without a server (test/comment-words.test.ts).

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
