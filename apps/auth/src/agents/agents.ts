// The agents and tree aspects' wire types: an owner's agents, kept in the owner's own object, and
// who made whom. An owned agent has no directory row: its name is UNIQUE among the owner's live
// agents, and its id comes from a block the owner takes from the directory (design/directory.md).

import type { OrgsWithoutOwner } from "@githost/directory/org-owners";
import { EFFORTS, isModelName } from "@githost/lib/agent-model";
import { MAX_GRANT_MODELS, tokenMakesRepos } from "@githost/lib/grant";
import { utf8Length } from "@githost/lib/bytes";
import {
  MAX_GRANT_PATHS,
  MAX_GRANT_REFS,
  MAX_GRANT_REPOS,
  GRANT_PERMISSIONS,
  TOKEN_PERMISSIONS,
} from "@githost/lib/claims";
import type * as Audit from "@githost/lib/audit";
import type * as Budget from "../budget/budget.ts";
import type * as Credential from "../credential/credential.ts";
import type * as Session from "../session/session.ts";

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
  /**
   * May it make repositories under its owner, where its chain may, and reach each it makes besides
   * `repos` (the home records them). Left out of a body: true only with every repository and
   * administration: write, as such a grant always could.
   */
  readonly makesRepos: boolean;
  /**
   * The models it may start agents on, by exact name; null or absent: any. It bounds what it gives,
   * never what it runs on, and a person's own start isn't held by it (lib's grant.ts).
   */
  readonly models?: readonly string[] | null | undefined;
  /** The most effort it may start agents at, one of lib's EFFORTS; null or absent: any. */
  readonly effort?: string | null | undefined;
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

/**
 * GET /grant's answer: the grant, and what it covers wherever auth judges one grant within another
 * (AgentsOps.coverOf): the grant itself, or for an organization's agent with none, ORG_NO_GRANT.
 */
interface AgentsGrantAnswer extends AgentsGrantView {
  readonly covers: AgentsGrant | null;
  /** The choice a person made of it (#105), which holds against every agent's write; null: none. */
  readonly chosen: AgentsChosen | null;
}

/** PUT /grant: replace the agent's grant, wider or narrower. */
interface AgentsGrantBody {
  /** Null: no grant, the agent's whole reach. */
  readonly grant: AgentsGrant | null;
  /** The version this was decided on: 409 when it has changed. Null: a restored agent's first grant. */
  readonly version: number | null;
  /**
   * A restore's only (S(api, admin)): the choice a person made of it, as the backup kept it, put
   * back as it was. Absent or null: none. Anyone else giving it is 422.
   */
  readonly chosen?: AgentsChosen | null | undefined;
}

/** POST /tree/narrow: the creator's grant, and its version. */
interface TreeNarrowBody {
  /** The choice a person made for the creator (#105), which the child keeps within and holds as its own. */
  readonly chosen: AgentsChosen;
  /** The creator's grant version this was read at. */
  readonly version: number;
}

/** POST /agents: a new agent of the owner this object is, made by the caller. */
interface AgentsCreateBody {
  /** The name within its owner (`owner/name`'s second part). */
  readonly name: string;
  /** Its display name; null: the name. */
  readonly displayName: string | null;
  /**
   * What it may spend, in micro-dollars; null: no limit of its own. Out of its creator's headroom when
   * an agent makes it (required when that agent has a budget).
   */
  readonly budget: number | null;
  /** Its grant: required when an agent creates it (no wider than its own), optional for a person. */
  readonly grant: AgentsGrant | null;
}

/** POST /agents' answer: the agent, and its first token, shown once. */
interface AgentsCreated {
  readonly agent: AgentsKey;
  /** Who made it, up to the root: its creator first. */
  readonly chain: readonly number[];
  readonly token: Credential.TokenCreated;
}

/**
 * POST /agents/placeholders, at an organization: a placeholder agent for an identity from before
 * githost (an import's author), made already retired, with no credential, grant or budget.
 */
interface AgentsPlaceholderBody {
  /** Its name within the organization, as an agent's (reserved names refused). */
  readonly name: string;
  /** The identity's own creation, shown as the agent's: not ahead of now. Null: now. */
  readonly createdAt: number | null;
}

/** POST /agents/placeholders' answer: the placeholder, and whether this call made it. */
interface AgentsPlaceholderMade {
  readonly agent: AgentsKey;
  /** False when a placeholder of that name was there already (the call is idempotent). */
  readonly created: boolean;
}

/**
 * POST /agents/restore, at the owner (S(api, admin): a site administrator's restore from a backup,
 * scripts/backup.ts): an agent rebuilt no wider than it was (main's restoreTree). `creator` names
 * who made it by login (a person, or `owner/name` of this owner's agents); `grant` says whether it
 * had one: "pending" (set once its repositories are back, PUT /grant), "empty" (no access until
 * someone sets it), or null (none: it reaches what its creator does).
 */
interface AgentsRebuildBody {
  readonly name: string;
  readonly displayName: string | null;
  readonly creator: string | null;
  readonly grant: "pending" | "empty" | null;
  /** Whether to make its first token (shown once); a restore makes none. */
  readonly token: boolean;
}

/** What a restore made: the agent, its token when asked for, and what it could be sure of. */
interface AgentsRebuilt {
  readonly agent: AgentsKey;
  readonly token: Credential.TokenCreated | null;
  readonly report: {
    /** ok: made by its creator; none: no creator given; unresolved: one given that isn't here. */
    readonly creator: "ok" | "none" | "unresolved";
    /** none: no grant (its creator's reach); pending or empty: no access until one is set. */
    readonly grant: "none" | "pending" | "empty";
  };
}

/** No access anywhere: what a restore gives an agent it can't be sure of, until one is set. */
const EMPTY_GRANT: AgentsGrant = {
  scopes: {},
  repos: [],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};

/**
 * What an organization's agent with no grant covers: metadata and contents read, as Repo ranks it
 * (reach-sql GRANT_RANK: read, where the organization's base gives its members read). Repo's base
 * condition needn't be judged here: whatever such an agent makes or steers has it in its chain,
 * which caps it to the same. A person's agent with no grant is limited by the person's role instead,
 * so null keeps that meaning there (product-head; one meaning, AgentsOps.coverOf).
 */
const ORG_NO_GRANT: AgentsGrant = {
  scopes: { metadata: "read", contents: "read" },
  repos: "all",
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};

/** Whether `grant` is EMPTY_GRANT's: no access, as a restore leaves it until it's set once. */
function isEmptyGrant(grant: AgentsGrant | null): boolean {
  return (
    grant !== null &&
    Object.keys(grant.scopes).length === 0 &&
    grant.repos !== "all" &&
    grant.repos.length === 0
  );
}

/** An agent in its owner's list (GET /agents). */
interface AgentsListed {
  readonly key: AgentsKey;
  readonly displayName: string;
  readonly createdAt: number;
  /** Who made it: a person, or another of this owner's agents. */
  readonly creatorId: number | null;
  /** An org's agent that's stopped, as TreeStopped: the person its chain starts from is no longer a member. */
  readonly creatorLeft: boolean;
  readonly session: Session.Compact;
  readonly usage: Session.Listed | null;
  readonly budget: Budget.State | null;
  /** What its live session is on (goalKey), or null. */
  readonly goal: string | null;
  /** The stop that stands on it, or null. */
  readonly stop: Session.ListedStop | null;
  /** When its run, stop or budget's state last changed (0: not since it was listed). */
  readonly changedAt: number;
  /** Suspended for a cause its owner can undo (a stop, a spent budget): its home Tenant's listing says. */
  readonly readyForYou: boolean;
  /** Its creator chain inside this owner, root first, itself last: the tree's order and a cursor. */
  readonly path: string;
  /** How many agents are above it here (0: made by the owner, or a person of the org). */
  readonly depth: number;
  /** How many live agents it made. */
  readonly created: number;
}

/**
 * An agent in a tree (GET /agents?tree=1): how far below its root, how many it made, and what its
 * live session is on (`owner/name#12`, `owner/name:path`; null for nothing). The goal names a
 * repository the viewer may not read: whoever shows it drops those first (mcp's agents does).
 */
interface AgentsInTree extends AgentsListed {
  readonly depth: number;
  readonly children: number;
  readonly goal: string | null;
  /**
   * Whether the caller may start it (StopOps.standingOf, judged once for the page): its person
   * owner; an owner of its organization, signed in; a member heading its chain; an agent above it.
   * A site administrator's isn't counted here. Its start may still be refused, as when a stop only
   * someone else may lift stands, or an agent lacks `agents: write`.
   */
  readonly mayStart: boolean;
}

/** GET /agents?tree=1: a page of a tree, depth first by name. */
interface AgentsTreePage {
  readonly agents: readonly AgentsInTree[];
  /** The cursor to pass as `after` for the next page; null: the last. */
  readonly next: string | null;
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

/**
 * Why an agent is stopped. Someone stopped it: it may read and save its work until it's started
 * again (src/stop/). Or its creator left: an organization's agent does at most what each of its
 * chain may there, so when the person its chain starts from leaves, it can do nothing, until an owner
 * adopts it or they rejoin. That one is asked of the organization's Tenant each time, never kept.
 */
type TreeStopped =
  | {
      readonly reason: "stopped";
      readonly at: number;
      readonly by: string;
      readonly why: string;
    }
  | { readonly reason: "creator_left"; readonly orgId: number };

/**
 * That the agent was retired: when, and who did it by login as it was then (null: auth did, for
 * nobody named). `returned` is what its budget had left, given back when it retired: to its creator
 * when that's an agent, whose budget holds it again; when a person made it, it's simply not spent. Null when it had
 * no budget. Its ledger's `return` row says the same.
 */
interface TreeRetired {
  readonly at: number;
  readonly by: string | null;
  readonly returned: number | null;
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
  /** Its owner, a person or an organization. */
  readonly ownerId: number;
  readonly retired: TreeRetired | null;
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
  /** Why it moves, for the child's record of it; absent: its creator retired. */
  readonly move?: TreeRechainMove | undefined;
}

/** A child's move other than by its creator's retirement, as the child records it (TreeRechainBody). */
interface TreeRechainMove {
  readonly kind: TreeMoveKind;
  /** Who moved it: who reassigned it, or who stopped its creator; null: not known. */
  readonly byId: number | null;
  /** Its creator until now. */
  readonly from: number;
  /** The act that moved it, which its audit entries for the move are part of; null: not known. */
  readonly cause: Audit.Cause | null;
}

/** PUT /creator, at the agent's object: adopt it. The adopter is the caller, named again. */
interface TreeCreatorBody {
  readonly creatorId: number;
}

/** PUT /creator's answer: the agent's new creator, and the chain it now heads. */
interface TreeAdopted {
  readonly accountId: number;
  readonly creatorId: number;
  readonly chain: readonly number[];
}

/**
 * Why a child moves to another creator: absent, its creator retired and it moves up; "reassigned", its
 * creator handed it to another of its own agents; "passed", its creator was stopped and it moves up.
 */
type TreeMoveKind = "reassigned" | "passed";

/** POST /tree/children/:id/reassign, at a creator: the child is to answer to `to`, another of its own. */
interface TreeReassignBody {
  readonly to: number;
}

/** POST /tree/children/:id/reassign's answer (202): the child, and the creator it moves to. */
interface TreeReassigned {
  readonly agent: number;
  readonly to: number;
}

/** POST /tree/children, at the creator's object. */
interface TreeChildBody {
  readonly childId: number;
  /** The creator's personal token that made it, recorded with it; null: none did (or it moved). */
  readonly tokenId: string | null;
  /** The creator's grant version the child's grant was checked against (TreeMaking); absent: none was. */
  readonly grantVersion?: number | undefined;
  /** It moved here and now answers to this account, which tells it its grant; nothing else is recorded. */
  readonly arrived?: true | undefined;
}

/**
 * POST /tree/making, at the agent making another, before the child's Account exists: `childId`, the
 * grant it's to have and the budget it's to have out of the maker's (micro-dollars; null: none).
 */
interface TreeMakingBody {
  readonly childId: number;
  /** The child's grant; null: the maker's own, whatever it is (#105). */
  readonly grant: AgentsGrant | null;
  readonly budget: number | null;
}

/** POST /tree/making's answer: what the child is constructed with. */
interface TreeMaking {
  /** The child's chain: the maker first, up to the root. */
  readonly chain: readonly number[];
  /** The maker's grant version the child's grant was checked against. */
  readonly grantVersion: number;
  /** The child's grant: the one asked for, or the maker's own (null: unrestricted). */
  readonly grant: AgentsGrant | null;
  /** The choice a person made for the maker, which the child holds as its own; null: none. */
  readonly chosen: AgentsChosen | null;
  /** The budget the maker spends from, which the child's comes out of, or which it spends from too. */
  readonly budgetId: number;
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

/** POST /tokens/replace's answer: the agent, and the one token it now has, shown once. */
interface AgentsReplaced {
  readonly agent: AgentsKey;
  readonly token: Credential.TokenCreated;
}

/** POST /revoke's answer: the cascade is a saga; this says it started. */
interface TreeRevoked {
  readonly accountId: number;
  readonly revokedAt: number;
  /** The organizations this leaves with no owner who can act: a person's; null for an agent, which owns none. */
  readonly withoutOwner: OrgsWithoutOwner | null;
}

/** A grant's ref pattern or path entry, at most this many characters (lib's byte caps are larger). */
const MAX_GRANT_ENTRY = 256;
/** A path entry, in UTF-8 bytes, at most (lib's MAX_PATH; main's paths.ts). */
const MAX_PATH = 400;

const TOKEN_NAMES: ReadonlySet<string> = new Set(TOKEN_PERMISSIONS);
const GRANT_NAMES: ReadonlySet<string> = new Set(GRANT_PERMISSIONS);

/** Why `text` can't ride in a seal (a control character, half a surrogate pair), or null. */
function unsealable(text: string): string | null {
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) < 0x20 || text.charCodeAt(i) === 0x7f)
      return "has a control character";
  // JSON would carry half a pair as a six-byte escape, past what the seal's bound allows a byte.
  if (/\p{Cs}/u.test(text)) return "has half of a surrogate pair";
  return null;
}

/**
 * A grant's or token's ref patterns, or the refusal's words: at most MAX_GRANT_REFS, each 1 to
 * MAX_GRANT_ENTRY bytes of UTF-8 (lib's seal counts bytes), sealable.
 */
function readRefs(value: unknown, field: string): string[] | string {
  const bad = field + ": null or at most " + MAX_GRANT_REFS + " ref patterns";
  if (!Array.isArray(value) || value.length > MAX_GRANT_REFS) return bad;
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== "string") return bad;
    if (v.length === 0 || utf8Length(v) > MAX_GRANT_ENTRY)
      return field + ": each 1 to " + MAX_GRANT_ENTRY + " bytes";
    const why = unsealable(v);
    if (why !== null) return field + ": " + JSON.stringify(v) + " " + why;
    out.push(v);
  }
  return out;
}

/**
 * A grant's or token's paths, or the refusal's words: 1 to MAX_GRANT_PATHS folders ("docs/") or
 * files ("AGENTS.md"), each 1 to MAX_PATH bytes, relative, with no wildcard and no empty, . or ..
 * segment, as main's paths.ts. Repo's path matching assumes this shape.
 */
function readPaths(value: unknown, field: string): string[] | string {
  const bad =
    field +
    ": null, or 1 to " +
    MAX_GRANT_PATHS +
    ' folders ("docs/") or files ("AGENTS.md"), with no wildcards';
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_GRANT_PATHS
  )
    return bad;
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== "string") return bad;
    const why = pathWhy(v);
    if (why !== null) return field + ": " + JSON.stringify(v) + " " + why;
    out.push(v);
  }
  return out;
}

/** Why `e` isn't a path entry, or null. */
function pathWhy(e: string): string | null {
  if (e.length === 0 || utf8Length(e) > MAX_PATH)
    return "must be 1 to " + MAX_PATH + " bytes of UTF-8";
  if (e.startsWith("/"))
    return "is relative to the repository's root: no leading slash";
  if (/[*?[\]\\]/.test(e)) return "has a wildcard; name the folder instead";
  const why = unsealable(e);
  if (why !== null) return why;
  const parts = (e.endsWith("/") ? e.slice(0, -1) : e).split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".."))
    return "has an empty, . or .. segment";
  return null;
}

/** Permission names (a token's unless `names` says others) to read or write, or the refusal's words. */
function readScopes(
  value: unknown,
  field: string,
  names: ReadonlySet<string> = TOKEN_NAMES,
): Record<string, "read" | "write"> | string {
  const bad = field + ": permission names to read or write";
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return bad;
  const levels: Record<string, "read" | "write"> = {};
  const entries: [string, unknown][] = Object.entries(value);
  for (const [name, level] of entries) {
    if (!names.has(name) || (level !== "read" && level !== "write")) return bad;
    levels[name] = level;
  }
  return levels;
}

/**
 * A grant in its shape and within a token's caps (lib's MAX_GRANT_*, GRANT_PERMISSIONS' names), or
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
  const makesRepos: unknown = Reflect.get(value, "makesRepos");
  const models: unknown = Reflect.get(value, "models") ?? null;
  const effort: unknown = Reflect.get(value, "effort") ?? null;
  const levels = readScopes(scopes, "grant.scopes", GRANT_NAMES);
  if (typeof levels === "string") return levels;
  if (levels["agents"] === "read")
    return 'grant.scopes: agents is "write" (it makes agents and starts them), or left out';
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
  const refList = refs === null ? null : readRefs(refs, "grant.refs");
  if (typeof refList === "string") return refList;
  const pathList = paths === null ? null : readPaths(paths, "grant.paths");
  if (typeof pathList === "string") return pathList;
  if (
    expiresAt !== null &&
    (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt))
  )
    return "grant.expiresAt: null or a time in ms";
  if (makesRepos !== undefined && typeof makesRepos !== "boolean")
    return "grant.makesRepos: true or false, or left out";
  if (
    models !== null &&
    !(
      Array.isArray(models) &&
      models.length <= MAX_GRANT_MODELS &&
      models.every(isModelName)
    )
  )
    return (
      "grant.models: null for any, or at most " +
      String(MAX_GRANT_MODELS) +
      ' models by name, such as ["claude-sonnet-5-5"]'
    );
  if (
    effort !== null &&
    !(typeof effort === "string" && EFFORTS.includes(effort))
  )
    return "grant.effort: null for any, or one of " + EFFORTS.join(", ");
  return {
    scopes: levels,
    repos: repositories,
    refs: refList,
    paths: pathList,
    expiresAt,
    // Left out, it's what such a grant could always do: make them with every repository and
    // administration: write (a stored grant from before it was a choice says so too).
    makesRepos:
      makesRepos ?? tokenMakesRepos({ repos: repositories, scopes: levels }),
    // Kept only where set, so a grant without a limit reads and stores as before.
    ...(models === null ? {} : { models: [...new Set(models)] }),
    ...(effort === null ? {} : { effort }),
  };
}

/** A stored grant (AgentGrant.limits): written from a checked one, so a failure is a damaged row. */
function decodeGrant(text: string): AgentsGrant {
  const grant = readGrant(JSON.parse(text));
  if (typeof grant === "string") throw new Error("grant row: malformed");
  return grant;
}

/**
 * A person's choice of an agent's grant (#105), the ceiling every other writer stays within: the
 * agent itself, its makers and its peers with agents: write, and what it makes or widens. Set and
 * replaced only by a person (`by`), at `at`; inherited, with the same `by`, by the agents it makes
 * and the agents below it when the person chose it.
 */
interface AgentsChosen {
  readonly by: number;
  readonly at: number;
  readonly grant: AgentsGrant;
}

/** A stored choice (AgentGrant.chosen): written from a checked grant, so a failure is a damaged row. */
function decodeChosen(text: string): AgentsChosen {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null)
    throw new Error("chosen row: malformed");
  const by: unknown = Reflect.get(value, "by");
  const at: unknown = Reflect.get(value, "at");
  const grant = readGrant(Reflect.get(value, "grant"));
  if (
    typeof by !== "number" ||
    typeof at !== "number" ||
    typeof grant === "string"
  )
    throw new Error("chosen row: malformed");
  return { by, at, grant };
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
  AgentsChosen as Chosen,
  AgentsGrantView as GrantView,
  AgentsGrantAnswer as GrantAnswer,
  AgentsGrantBody as GrantBody,
  AgentsRole as Role,
  AgentsTree as Tree,
  TreeNarrowed as Narrowed,
  TreeCascade as Cascade,
  TreeStopped as Stopped,
  TreeRetired as Retired,
  AgentsCreateBody as CreateBody,
  AgentsCreated as Created,
  AgentsPlaceholderBody as PlaceholderBody,
  AgentsPlaceholderMade as PlaceholderMade,
  AgentsRebuildBody as RebuildBody,
  AgentsRebuilt as Rebuilt,
  AgentsListed as Listed,
  AgentsPage as Page,
  AgentsInTree as InTree,
  AgentsTreePage as TreePage,
  TreeRetireBody as RetireBody,
  TreeCreatorBody as CreatorBody,
  TreeAdopted as Adopted,
  TreeChildBody as ChildBody,
  TreeMoveKind as MoveKind,
  TreeRechainMove as RechainMove,
  TreeReassignBody as ReassignBody,
  TreeReassigned as Reassigned,
  TreeMakingBody as MakingBody,
  TreeMaking as Making,
  TreeNarrowBody as NarrowBody,
  TreeRevoked as Revoked,
  TreeRestored as Restored,
  AgentsReplaced as Replaced,
  TreeListedMark as ListedMark,
  TreeRechainBody as RechainBody,
  TreeListedMarked as ListedMarked,
};
export {
  EMPTY_GRANT,
  ORG_NO_GRANT,
  isEmptyGrant,
  MAX_NARROWED_SHOWN,
  decodeGrant,
  decodeChosen,
  readGrant,
  readPaths,
  readRefs,
  readScopes,
};
