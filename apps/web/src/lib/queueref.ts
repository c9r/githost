// No imports: loaded by node --test as well as by the pages.

/**
 * A merge queue's working branch (refs/heads/gh-readonly-queue/<base>/…): githost's own plumbing,
 * moved on the enqueuer's behalf. Activity leaves it out; the pull request page shows the queue
 * state, and the landing itself (the base moving) is an update like any other.
 */
export const queueRef = (ref: string | undefined): boolean =>
  /^(refs\/heads\/)?gh-readonly-queue\//.test(ref ?? "");

/**
 * Whether a ref update is someone's work, as a list of recent activity should show: a branch or a
 * tag, not the merge queue's branches, not a runner's ended/ branches (the unpushed work it keeps
 * when a session stops), and not refs outside heads and tags (land.ts's refs/landing/…, review
 * refs). A pull request's own ref is said as the pull request, so the caller keeps those.
 */
export const workRef = (ref: string | undefined): boolean => {
  const r = ref ?? "";
  return (
    (r.startsWith("refs/heads/") || r.startsWith("refs/tags/")) &&
    !queueRef(r) &&
    !r.startsWith("refs/heads/ended/")
  );
};
