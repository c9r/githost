// V2-2: a revoke reaches everything below (program agents-tree.md "V2-2 revocation, as decided").
// Pushed, not read at request time: each Account DO keeps its own children (migrations/account/
// 0008) and revokes them a bounded page at a time. The revoke request stops a small subtree before
// it answers (a budget of CASCADE_BUDGET accounts below, shared down the tree); what's left goes a
// page per alarm on each DO, all DOs at once, so a subtree of any width stops in about its depth
// (≤ MAX_CHAIN) times one alarm hop.
import type { EventActor } from "../events/emit";
import { query } from "../d1";
import { type Env, ownerStub } from "../env";
import { setRevoked } from "../directory/accounts-d1";
import { ACCEPTANCE_ORG } from "./names";

/** Children revoked per page (Account calls per step). */
export const CASCADE_PAGE = 8;
/** Accounts below that the revoke request itself stops before it answers, in the agent's DO and down. */
export const CASCADE_BUDGET = 8;
/** Children read from the directory per alarm when filling a list from before V2-2. */
export const CHILDREN_FILL_PAGE = 100;

/** A cascade in progress on one account: who started it, when, and the last child id reached. */
export interface CascadeState {
  by: EventActor;
  started_at: number;
  after: number;
  /**
   * Bumped by each addChild while the cascade runs: a page that finds it changed after its calls
   * keeps the rewound cursor, whatever id joined (program issues/do-revoke-cascade-cursor.md).
   */
  gen?: number;
  /** A site administrator started it: each account it revokes is restored only by one. */
  admin?: boolean;
}

/** What the agent's page and GET /users/:agent show while one runs here. */
export function cascadeShape(s: CascadeState, remaining: number) {
  return {
    kind: "revoke" as const,
    started_at: new Date(s.started_at).toISOString(),
    remaining,
  };
}

/**
 * An account revoked by a cascade says so where it's listed: the directory (admin lists) and its
 * owner's list. The agent's own credentials have already ended. D1 1 + the owner's Account 1.
 */
export async function listRevoked(
  env: Env,
  a: { login: string; owner: string | null; ownerId: number | null },
): Promise<void> {
  await Promise.all([
    setRevoked(env, a.login, true),
    a.owner !== null && a.owner.toLowerCase() !== ACCEPTANCE_ORG
      ? ownerStub(env, a.owner, a.ownerId).markAgent(a.login, true)
      : null,
  ]);
}

/** A page of an account's agents from before V2-2, from the directory (D1 1): id order, after `after`. */
export async function childrenFromDirectory(
  env: Env,
  creatorId: number,
  after: number,
): Promise<{ id: number; login: string }[]> {
  return query<{ id: number; login: string }>(env, "accounts", {
    sql: "SELECT id, login FROM accounts WHERE creator_id = ? AND type = 'Bot' AND id > ? ORDER BY id LIMIT ?",
    params: [creatorId, after, CHILDREN_FILL_PAGE],
  });
}
