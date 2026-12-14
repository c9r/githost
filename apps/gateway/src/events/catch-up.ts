// How long notify holds an event while its repository's Tenant catches up (events/notify.ts). A
// module of its own, with no imports, so tests/api can size its notification waits from it.

/**
 * Retries while the repository's Tenant catches up on a repository's earlier events, then notify
 * delivers anyway, to the readers the Tenant knows then: CATCH_UP_TRIES − 1 retries, of the
 * consumer's max_retries (10). Each waits twice the last, up to CATCH_UP_MAX_S: 2 + 4 + 8 + 16 +
 * 30 + 30 + 30 s, two minutes in all, so an index that lags a burst still gets the readers right.
 */
export const CATCH_UP_TRIES = 8;
export const CATCH_UP_MAX_S = 30;
export const catchUpDelay = (attempts: number): number =>
  Math.min(2 ** attempts, CATCH_UP_MAX_S);

/** The longest notify holds one event for its Tenant, in ms: every retry's wait (two minutes). */
export const CATCH_UP_MS =
  Array.from({ length: CATCH_UP_TRIES - 1 }, (_, i) =>
    catchUpDelay(i + 1),
  ).reduce((a, b) => a + b, 0) * 1000;
