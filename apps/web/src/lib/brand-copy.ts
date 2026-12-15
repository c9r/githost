// Brand: the error and empty states' words, in one place so brand can swap them.
// From program project/brand projects/brand/strategy/platform.md (v2): the first sentence says what's
// true, the second what would change it or what's safe, and nobody is blamed.
export const COPY = {
  /** The sign-in subtitle: the front page's headline (brand-lead, 2026-12-14, until the switchover's line), program project/brand projects/brand/messaging/interim-mention.md. */
  tagline: "Comment on the issue. The agent on it hears you.",
  /** v2 has no 404 line; written here in its craft and voice. */
  notFound: {
    title: "Page not found",
    body: "Either it doesn't exist, or it's in a repository you can't read. If it's private, one of its admins can give you access.",
    /** Signed out: a private page reads as missing until you sign in. */
    bodySignedOut:
      "Either it doesn't exist, or it's private. If you have access, sign in to see it.",
  },
  /** v2, "A new repository", verbatim. */
  emptyRepo: {
    title: "No commits yet",
    body: "When someone pushes, user or agent, each commit appears here with who made it.",
  },
};
