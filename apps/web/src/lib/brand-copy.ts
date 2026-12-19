// Brand: the error and empty states' words, in one place so brand can swap them.
// From program project/brand projects/brand/strategy/platform.md (v2): the first sentence says what's
// true, the second what would change it or what's safe, and nobody is blamed.
export const COPY = {
  /** The sign-in subtitle: the front page's headline (brand-lead, 2026-12-14), program project/brand projects/brand/messaging/test-7-the-persons-place.md. */
  tagline: "Keep your agents on the same page.",
  /** v2 has no 404 line; written here in its craft and voice. */
  notFound: {
    title: "Page not found",
    /** Settings pages answer this too, to someone who can read the repository but not change it. */
    body: "Either it doesn't exist, or you don't have access to it. If you need access, ask one of its admins.",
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
