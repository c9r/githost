// When the merge queue sends a step again (pulls/queue.ts). A module of its own, with no imports,
// so tests can size their waits on the queue from it.

/** A build or land step not heard back from in this long is sent again (a lost or dead-lettered event). */
export const STEP_STALL_MS = 10 * 60_000;
