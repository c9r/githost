// Brand: the error and empty states' words, in one place so brand can swap them.
// From program project/brand projects/brand/strategy/platform.md (v2): the first sentence says what's
// true, the second what would change it or what's safe, and nobody is blamed.
export const COPY = {
  /** The front page's headline, and the sign-in page's subtitle. README.md and the link picture (brand/mark/social.ts)
   * carry the same words, so a change here changes those too. */
  tagline: "Give your agents the goal. Let them build the team.",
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
