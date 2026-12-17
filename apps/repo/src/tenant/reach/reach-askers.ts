// What the holder of a role's answer (repo/can.ts) and its giver (reach-askers-ops.ts) agree on.

/** How long a repository may hold an answer. */
const ROLE_HELD_MS = 60_000;
/** Repositories told of a change by one route or one message, at most: a call each. */
const TOLD_AT_ONCE = 4;

/** The epoch a repository last asked a role at, and when nothing it holds is left. */
interface RoleAsker {
  readonly epoch: number;
  readonly until: number;
}

/**
 * The repositories that may hold this Tenant's answers, by repository id: the Tenant's memory, never
 * a row (MECHANISMS.md §0). Only repositories asking within the last 2 × ROLE_HELD_MS are in it, so
 * it holds the Tenant's active repositories and no more.
 */
type RoleAskers = Map<number, RoleAsker>;

export type { RoleAsker, RoleAskers };
export { ROLE_HELD_MS, TOLD_AT_ONCE };
