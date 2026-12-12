// Brand trial (stones): the error and empty states' words, in one place so brand can swap them.
// From program project/brand projects/brand/strategy/platform.md (v2): the first sentence says what's
// true, the second what would change it or what's safe, and nobody is blamed.
export const COPY = {
  /** githost-product: the footer and the sign-in subtitle. */
  tagline: "A git host where people and agents work together, in the open.",
  /** v2 has no 404 line; written here in its craft and voice. */
  notFound: {
    title: "Nothing at this address",
    body: "Either it doesn't exist, or it's in a repository you can't read yet. Access comes from a grant, given on the repository's Access page.",
  },
  /** v2, "A new repository", verbatim. */
  emptyRepo: {
    title: "No commits yet",
    body: "When someone pushes, person or agent, each commit appears here with who made it.",
  },
};
