// The agents and tree aspects' wire types: an owner's agents, kept in the owner's own object, and
// who made whom. An owned agent has no directory row: its name is UNIQUE among the owner's live
// agents, and its id comes from a block the owner takes from the directory (design/directory.md).

import {
  MAX_GRANT_PATHS,
  MAX_GRANT_REFS,
  MAX_GRANT_REPOS,
  TOKEN_PERMISSIONS,
} from "@githost/lib/claims";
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

/** A repository role (repo's Reach.Role). */
type AgentsRole = "read" | "triage" | "write" | "maintain" | "admin";

/** Where the agent's chain capped a role it held: never silent. */
interface TreeNarrowed {
  readonly repoId: number;
  readonly was: AgentsRole;
  /** Null: none left. */
  readonly now: AgentsRole | null;
  /** The account in the chain whose limit it was. */
  readonly byId: number;
  readonly at: number;
}

/** A cascade under way: a retirement moving its children up and handing its work back, or a revocation. */
type TreeCascade =
  | {
      readonly kind: "retire";
      readonly startedAt: number;
      readonly phase: "children" | "work";
      readonly childrenMoved: number;
      readonly itemsHanded: number;
    }
  | {
      readonly kind: "revoke";
      readonly startedAt: number;
      readonly revoked: number;
    };

/** Why an agent is stopped: an organization's agent whose creator left it, until it's adopted. */
interface TreeStopped {
  readonly reason: "creator_left";
  readonly orgId: number;
}

/** Most narrowings one tree answer lists; `narrowedMore` says there are more. */
const MAX_NARROWED_SHOWN = 50;

/**
 * GET /tree, at the agent's object: its place in its tree, by id (a front resolves logins and
 * repository names in one bulk read each). `grant`, `narrowed` and `narrowedMore` are present only
 * for the near: the agent itself, an account in its chain, its person owner, a site administrator.
 */
interface AgentsTree {
  readonly accountId: number;
  readonly creatorId: number | null;
  /** Creator first, up to the root. */
  readonly chain: readonly number[];
  /** Its owner, a person or an organization: a message wakes an agent from one of the same owner's. */
  readonly ownerId: number;
  readonly retiredAt: number | null;
  readonly cascade: TreeCascade | null;
  readonly stopped: TreeStopped | null;
  readonly grant?: AgentsGrantView | undefined;
  readonly narrowed?: readonly TreeNarrowed[] | undefined;
  readonly narrowedMore?: boolean | undefined;
}

/** POST /retire, at the agent's object. */
interface TreeRetireBody {
  /** Why, as the owner's notice and the hand-back's record say it. */
  readonly reason: string | null;
}

/** POST /tree/rechain, at a child whose creator retired: it moves up to `to`, heading `chain`. */
interface TreeRechainBody {
  readonly to: number;
  /** The new creator first, up to the root: the retired creator's own chain. */
  readonly chain: readonly number[];
}

/** PUT /creator, at the agent's object: adopt it. */
interface TreeCreatorBody {
  readonly creatorId: number;
}

/** POST /tree/children, at the creator's object. */
interface TreeChildBody {
  readonly childId: number;
}

/**
 * PUT /agents/listed, at the owner: the agent's row in its owner's list as of `at` (its clock):
 * revoked or live, retired (which frees its name for good), and its creator (a retirement above it
 * moves it up).
 */
interface TreeListedMark {
  readonly revoked: boolean;
  readonly retired: boolean;
  readonly creatorId: number;
  readonly at: number;
}

/** PUT /agents/listed's answer: whether the mark was newer than the last, and applied. */
interface TreeListedMarked {
  readonly applied: boolean;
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

/** A grant's ref pattern or path entry, at most this many characters (lib's byte caps are larger). */
const MAX_GRANT_ENTRY = 256;

const PERMISSIONS: ReadonlySet<string> = new Set(TOKEN_PERMISSIONS);

function isEntries(value: unknown, max: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every(
      (v) =>
        typeof v === "string" && v.length > 0 && v.length <= MAX_GRANT_ENTRY,
    )
  );
}

/**
 * A grant in its shape and within a token's caps (lib's MAX_GRANT_*, TOKEN_PERMISSIONS' names), or
 * the field that isn't; expiry in the future is the caller's to check.
 */
function readGrant(value: unknown): AgentsGrant | string {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return "grant: an object";
  const scopes: unknown = Reflect.get(value, "scopes");
  const repos: unknown = Reflect.get(value, "repos");
  const refs: unknown = Reflect.get(value, "refs");
  const paths: unknown = Reflect.get(value, "paths");
  const expiresAt: unknown = Reflect.get(value, "expiresAt");
  if (typeof scopes !== "object" || scopes === null || Array.isArray(scopes))
    return "grant.scopes: permission names to read or write";
  const levels: Record<string, "read" | "write"> = {};
  const entries: [string, unknown][] = Object.entries(scopes);
  for (const [name, level] of entries) {
    if (!PERMISSIONS.has(name) || (level !== "read" && level !== "write"))
      return "grant.scopes: permission names to read or write";
    levels[name] = level;
  }
  let repositories: readonly number[] | "all";
  const ids: readonly unknown[] = Array.isArray(repos) ? repos : [];
  const numbers = ids.filter(
    (r): r is number =>
      typeof r === "number" && Number.isSafeInteger(r) && r > 0,
  );
  if (repos === "all") repositories = "all";
  else if (
    Array.isArray(repos) &&
    numbers.length === ids.length &&
    ids.length <= MAX_GRANT_REPOS
  )
    repositories = numbers;
  else
    return (
      'grant.repos: "all" or at most ' + MAX_GRANT_REPOS + " repository ids"
    );
  if (refs !== null && !isEntries(refs, MAX_GRANT_REFS))
    return "grant.refs: null or at most " + MAX_GRANT_REFS + " patterns";
  if (paths !== null && !isEntries(paths, MAX_GRANT_PATHS))
    return "grant.paths: null or at most " + MAX_GRANT_PATHS + " paths";
  if (
    expiresAt !== null &&
    (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt))
  )
    return "grant.expiresAt: null or a time in ms";
  return { scopes: levels, repos: repositories, refs, paths, expiresAt };
}

/** A stored grant (AgentGrant.limits): written from a checked one, so a failure is a damaged row. */
function decodeGrant(text: string): AgentsGrant {
  const grant = readGrant(JSON.parse(text));
  if (typeof grant === "string") throw new Error("grant row: malformed");
  return grant;
}

/** POST /agents/member-left: who left the organization, and when (its Tenant's clock). */
interface AgentsMemberLeftBody {
  readonly memberId: number;
  readonly at: number;
}

export type {
  AgentsMemberLeftBody as MemberLeftBody,
  AgentsKey as Key,
  AgentsGrant as Grant,
  AgentsGrantView as GrantView,
  AgentsGrantBody as GrantBody,
  AgentsRole as Role,
  AgentsTree as Tree,
  TreeNarrowed as Narrowed,
  TreeCascade as Cascade,
  TreeStopped as Stopped,
  AgentsCreateBody as CreateBody,
  AgentsCreated as Created,
  AgentsListed as Listed,
  AgentsPage as Page,
  TreeRetireBody as RetireBody,
  TreeCreatorBody as CreatorBody,
  TreeChildBody as ChildBody,
  TreeRevoked as Revoked,
  TreeRestored as Restored,
  TreeListedMark as ListedMark,
  TreeRechainBody as RechainBody,
  TreeListedMarked as ListedMarked,
};
export { MAX_AGENTS, MAX_NARROWED_SHOWN, decodeGrant, readGrant };
