// No imports: loaded by node --test as well as by the pages.

/**
 * A merge queue's working branch (refs/heads/gh-readonly-queue/<base>/…): githost's own plumbing,
 * moved on the enqueuer's behalf. Activity leaves it out; the pull request page shows the queue
 * state, and the landing itself (the base moving) is an update like any other.
 */
export const queueRef = (ref: string | undefined): boolean =>
  /^(refs\/heads\/)?gh-readonly-queue\//.test(ref ?? "");
