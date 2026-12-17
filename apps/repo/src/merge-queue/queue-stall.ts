// When the merge queue sends a step again (merge-queue-ops.ts). A module of its own, with no
// imports, so a test in Node can size its waits on the queue from it (tests/gh/cmd-pr.ts).

/** A build or land step not answered in this long is queued again (lost or dropped messages). */
export const STEP_STALL_MS = 10 * 60_000;
