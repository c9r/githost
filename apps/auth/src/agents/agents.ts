// The agents and tree aspects' wire types: an owner's agents, kept in the owner's own object, and
// who made whom. An owned agent has no directory row: its name is UNIQUE among the owner's live
// agents, and its id comes from a block the owner takes from the directory (design/directory.md).

import type * as Budget from "../budget/budget.ts";
import type * as Credential from "../credential/credential.ts";
import type * as Session from "../session/session.ts";

/** Most agents one owner may have: a guard against a runaway, kept as a count, never counted. */
const MAX_AGENTS = 10_000;

/** GET /agents/:name's answer: the live agent `owner/name` names. */
interface AgentsKey {
  readonly accountId: number;
  readonly ownerId: number;
  /** The name within its owner. */
  readonly name: string;
  /** `owner/name`, as mentions and URLs write it. */
  readonly login: string;
  readonly revoked: boolean;
}

/**
 * An agent's grant: the most it may do, set by whoever made it, in a fine-grained token's shape. A
 * ceiling on the agent, never a widening: each Domain intersects it with what its rows allow. It
 * rides in the agent's principal seal with its version (system-design.md, the claims section).
 */
interface AgentsGrant {
  readonly scopes: Readonly<Record<string, "read" | "write">>;
  readonly repos: readonly number[] | "all";
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  /** When the grant ends; verify refuses an agent whose grant has (401 `grant-expired`). */
  readonly expiresAt: number | null;
}

/**
 * GET /grant and PUT /grant's answer, at the agent's object. `version` goes up on every narrowing
 * change (the grant narrowed or removed, an agent token revoked, the agent stopped, revoked or
 * retired), and auth delivers it to the agent's home Tenant before the change answers, so a seal
 * with an older version is refused on its next request (401 `grant-stale`).
 */
interface AgentsGrantView {
  /** Null: no grant, the agent's whole reach. */
  readonly grant: AgentsGrant | null;
  readonly version: number;
}

/** PUT /grant: replace the agent's grant. Only narrowing is taken; a wider grant is 422, naming the excess. */
interface AgentsGrantBody {
  readonly grant: AgentsGrant;
}

/** POST /agents: a new agent of the owner this object is, made by the caller. */
interface AgentsCreateBody {
  /** The name within its owner (`owner/name`'s second part). */
  readonly name: string;
  /** Its display name; null: the name. */
  readonly displayName: string | null;
  /** Micro-dollars allotted from the creator's budget when the creator is an agent; null: none. */
  readonly budget: number | null;
  /** Its grant: required when an agent creates it (no wider than its own), optional for a person. */
  readonly grant: AgentsGrant | null;
}

/** POST /agents' answer: the agent, and its first token, shown once. */
interface AgentsCreated {
  readonly agent: AgentsKey;
  readonly token: Credential.TokenCreated;
}

/** An agent in its owner's list (GET /agents). */
interface AgentsListed {
  readonly key: AgentsKey;
  readonly displayName: string;
  readonly createdAt: number;
  /** Who made it: a person, or another of this owner's agents. */
  readonly creatorId: number | null;
  /** An org's agent whose creator is no longer a member (whichMembers). */
  readonly creatorLeft: boolean;
  readonly session: Session.Compact;
  readonly usage: Session.Listed | null;
  readonly budget: Budget.State | null;
}

/** GET /agents?after=&limit=&creator=: a page by name. */
interface AgentsPage {
  readonly agents: readonly AgentsListed[];
  /** The name to pass as `after` for the next page; null: the last. */
  readonly next: string | null;
  readonly total: number;
}

/** POST /retire, at the agent's object. */
interface TreeRetireBody {
  /** Why, as the owner's notice and the hand-back's record say it. */
  readonly reason: string | null;
}

/** PUT /creator, at the agent's object: adopt it. */
interface TreeCreatorBody {
  readonly creatorId: number;
}

/** POST /tree/children, at the creator's object. */
interface TreeChildBody {
  readonly childId: number;
}

/** POST /restore's answer: the agent, and its new token, shown once. */
interface TreeRestored {
  readonly agent: AgentsKey;
  readonly token: Credential.TokenCreated;
}

/** POST /revoke's answer: the cascade is a saga; this says it started. */
interface TreeRevoked {
  readonly accountId: number;
  readonly revokedAt: number;
}

export type {
  AgentsKey as Key,
  AgentsGrant as Grant,
  AgentsGrantView as GrantView,
  AgentsGrantBody as GrantBody,
  AgentsCreateBody as CreateBody,
  AgentsCreated as Created,
  AgentsListed as Listed,
  AgentsPage as Page,
  TreeRetireBody as RetireBody,
  TreeCreatorBody as CreatorBody,
  TreeChildBody as ChildBody,
  TreeRevoked as Revoked,
  TreeRestored as Restored,
};
export { MAX_AGENTS };
