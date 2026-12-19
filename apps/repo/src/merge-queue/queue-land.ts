// How many entries the merge queue lands in one step, and what that step's subrequests come to
// (merge-queue-ops.ts). A module of its own, with no imports, so a test in Node can hold the step to
// its alarm's budget (tests/system/subrequests-hold.test.ts).

/**
 * Entries one merge-queue/land step lands, whatever the rule's max_entries_to_merge: its prepare
 * re-judges each one's enqueuer (LAND_SUBREQUESTS_PER_ENTRY), so the step's subrequests are bounded
 * by this and never by the queue. A longer run of passed groups lands in successive steps.
 */
export const MAX_LAND_TOGETHER = 5;
/**
 * MergePath's prepare for one entry (merge-path.ts queuePrepareLand): can() for the enqueuer (1),
 * their path grants over its changes when path-limited (≤2), what its .githost/ registers on the
 * default branch (≤2), the enqueuer's login for the ref log (1), and whether the pull's reviewers may
 * still write (1).
 */
export const LAND_SUBREQUESTS_PER_ENTRY = 7;
/** The most merge-queue/land makes: its declared cost (merge-queue-actor.ts). */
export const LAND_SUBREQUESTS = MAX_LAND_TOGETHER * LAND_SUBREQUESTS_PER_ENTRY;
