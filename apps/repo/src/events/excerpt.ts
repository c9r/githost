// A body's excerpt, as a Repo event's payload carries it to the Tenant's feed (Activity shows a
// comment's or review's opening words): never the whole body, which would make the payload pass
// MAX_FEED_PAYLOAD and arrive as {truncated: true} whole.

/** Characters an excerpt keeps at most. */
const EXCERPT_CHARS = 280;

type Excerpt = {
  readonly text: string;
  /** The body went on past `text`. */
  readonly truncated: boolean;
};

/** The first EXCERPT_CHARS characters of `body` (by code point, so none is split), trimmed. */
function excerptOf(body: string): Excerpt {
  const points = Array.from(body.trim());
  return points.length > EXCERPT_CHARS
    ? { text: points.slice(0, EXCERPT_CHARS).join(""), truncated: true }
    : { text: points.join(""), truncated: false };
}

/** Passages a notification keeps at most: a comment naming more people than this is rare. */
const PASSAGES = 3;

/**
 * The paragraphs of `body` that @mention someone, each cut as an excerpt is, at most PASSAGES: a
 * notification quotes the one naming its reader (githost#96). Paragraphs are split at blank lines;
 * a mention inside a code block counts too, as GitHub doesn't notify for it but a reader sees it.
 */
function passagesOf(body: string): string[] {
  return body
    .split(/\n\s*\n/)
    .filter((p) => /(^|[^\w`])@[A-Za-z0-9]/.test(p))
    .slice(0, PASSAGES)
    .map((p) => {
      const cut = excerptOf(p);
      return cut.truncated ? cut.text + "…" : cut.text;
    });
}

/** An excerpt off the wire, cut to what one keeps; null when it isn't one. */
function excerptIn(v: unknown): Excerpt | null {
  if (typeof v !== "object" || v === null) return null;
  const text: unknown = Reflect.get(v, "text");
  const truncated: unknown = Reflect.get(v, "truncated");
  if (typeof text !== "string" || typeof truncated !== "boolean") return null;
  const cut = excerptOf(text);
  return { text: cut.text, truncated: truncated || cut.truncated };
}

/**
 * The events a feed row keeps an excerpt on: one for each comment or review, so its words are one
 * row to change. The text is the partial indexes' own (feed and views migrations), as SQLite asks.
 */
const POSTED_SQL =
  "kind IN ('issues.comment_created', 'pulls.review_comment_created', 'pulls.review_submitted')";

export type { Excerpt };
export {
  EXCERPT_CHARS,
  PASSAGES,
  POSTED_SQL,
  excerptIn,
  excerptOf,
  passagesOf,
};
