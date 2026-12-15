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

export type { Excerpt };
export { EXCERPT_CHARS, excerptOf };
