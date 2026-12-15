// What the holder of a role's answer (repo/can.ts) and its giver (reach-askers-ops.ts) agree on.

/** How long a repository may hold an answer. */
const ROLE_HELD_MS = 60_000;
/** Repositories told of a change by one route or one message, at most: a call each. */
const TOLD_AT_ONCE = 4;

export { ROLE_HELD_MS, TOLD_AT_ONCE };
