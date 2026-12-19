// The reach aspect's contract: the facts the one rule reads, and the only place membership,
// teams, the base role, direct grants and invitations are written (program design/tenant.md).
// Principals are account ids. Every change to a rule input bumps the Tenant's `epoch`, so a cache
// keyed by it can never serve an older answer.
import type * as Keys from "../../keys/keys.ts";

/** A role on a repository, lowest first. */
type Role = "read" | "triage" | "write" | "maintain" | "admin";

const ROLES: readonly Role[] = ["read", "triage", "write", "maintain", "admin"];

function isRole(v: unknown): v is Role {
  return typeof v === "string" && (ROLES as readonly string[]).includes(v);
}

type MemberRole = "owner" | "member";

/**
 * A member's role on a team, GitHub's: a maintainer adds and removes the team's members, sets their
 * roles and renames it; deleting it and its repository grants stay the org's owners'.
 */
type TeamRole = "member" | "maintainer";

const TEAM_ROLES: readonly TeamRole[] = ["member", "maintainer"];

function isTeamRole(v: unknown): v is TeamRole {
  return typeof v === "string" && (TEAM_ROLES as readonly string[]).includes(v);
}

/** `GET /reach/role`: a principal's role on a repository, capped by every link of an agent's chain. */
interface RoleQuery {
  readonly repoId: number;
  readonly accountId: number;
  /** The agent's chain, in order, at most MAX_CHAIN ids. The answer is the lowest role over the principal and every link. */
  readonly chain: readonly number[];
  /** For an agent, its home Tenant (its owner's id, from the seal); null for a person. */
  readonly homeId: number | null;
  /**
   * The object asking, where it isn't `repoId`'s own: a wiki asks about its parent (repo/can.ts
   * grantedId), and is the one to tell when a role changes. Absent: `repoId`.
   */
  readonly asker?: number | undefined;
}

const MAX_CHAIN = 8;

/**
 * A direct grant's narrowing, for can(): its refs or paths apply when the account's other sources
 * give less than write (gateway auth/can.ts refScopes and pathScopes). One per account, the
 * principal's first, then each chain link's; `login` is for the refusal ("builder-7's grant").
 */
interface GrantScope {
  readonly accountId: number;
  readonly login: string;
  readonly patterns: readonly string[];
}

/** An agent a required review counts another as, with its login for a refusal's words. */
interface CountsAs {
  readonly accountId: number;
  readonly login: string;
}

/** Who caps an agent's role on a repository (RoleAnswer.cappedBy), and what they hold there. */
interface CappedBy {
  readonly accountId: number;
  readonly login: string;
  readonly role: Role | null;
}

interface RoleAnswer {
  readonly role: Role | null;
  /**
   * The principal and each link hold a role here: `role` isn't null. Neither counts what a public
   * repository lets anyone read, which the repository itself adds (repo/can.ts).
   */
  readonly inside: boolean;
  readonly epoch: number;
  /** Ref patterns narrowing writes; empty when no grant narrows them. */
  readonly refs: readonly GrantScope[];
  /** Folders and files narrowing writes; empty when no grant narrows them. */
  readonly paths: readonly GrantScope[];
  /**
  /**
   * Whom a required review counts the principal as, where that isn't itself: an agent an agent made,
   * holding no role here that somebody gave it, counts as the nearest agent above it that was given
   * one, and as the topmost agent if none was. An agent a person made counts as itself.
   */
  readonly countsAs: CountsAs | null;
  /**
   * For an agent: who in its chain holds less here than it would on its own, and so caps `role`,
   * with what they hold (null: nothing). The furthest up of equals, whom the rest inherit it from.
   * Null when nothing in the chain takes anything away.
   */
  readonly cappedBy: CappedBy | null;
  /**
   * For an agent, its grant's version at its home Tenant: read from this Tenant's own rows when
   * it's the agent's home, else from the home's `GET /reach/grants/:accountId` inside this route
   * (one Tenant → Tenant call). Null for a person.
   */
  readonly grantVersion: number | null;
  /**
   * For an agent with a grant, the grant and its version: the limit its owner set, which can()
   * applies beside the token's own (an expired one reads as no reach). Null for an unrestricted
   * agent and for a person. An agent whose home holds no grant row isn't answered: 403 `no-grant`.
   */
  readonly grant: RoleGrant | null;
  /**
   * For an agent, its stop at its home while one stands (null: none, and null for a person). A
   * sealed caller carries its own; whatever acts for the agent without a seal (repo/can.ts canStill)
   * is held to this one. Absent in an answer from code that predates the field: no stop.
   */
  readonly stopped?: AgentStop | null | undefined;
  /** The principal's teams in the org that owns the repository (protection's team bypass); empty otherwise. */
  readonly teams: readonly number[];
}

/**
 * An agent's grant (system-design.md, claims): the limit its owner set, shaped like a token's own
 * limits and within the same caps. It lives in the agent's home Tenant, delivered whole by auth on
 * the Account stream (account/grant), and is read there on every call: never sealed.
 */
interface AgentGrant {
  /** Permissions by GitHub name: `{contents: "write", issues: "read"}`. */
  readonly scopes: Readonly<Record<string, "read" | "write">>;
  /** Repository ids (at most MAX_GRANT_REPOS), or every repository the agent reaches. */
  readonly repos: readonly number[] | "all";
  /** Ref patterns narrowing writes (at most MAX_GRANT_REFS); null: every ref. */
  readonly refs: readonly string[] | null;
  /** Folders and files narrowing writes (at most MAX_GRANT_PATHS); null: every path. */
  readonly paths: readonly string[] | null;
  /** ms since the epoch; null: it doesn't expire. Expired reads as no reach, never as no limit. */
  readonly expiresAt: number | null;
  /**
   * May it make repositories here, where its chain may. Each it makes joins `repos` at its home
   * (agent_made_repos), so it reaches what it makes; a stored list may then pass MAX_GRANT_REPOS.
   */
  readonly makesRepos: boolean;
}

/**
 * An agent's stop, while one stands: when, and the login of who stopped it. Delivered with its grant,
 * for whatever acts for the agent on its home's word and not on a seal, which carries its own.
 */
interface AgentStop {
  readonly at: number;
  readonly by: string;
  /** Why, in the words of who stopped it ('' when none; absent from an Account before it said). */
  readonly why?: string;
}

/** A grant as /reach/role answers it: with its version. */
type RoleGrant = AgentGrant & { readonly version: number };

/**
 * `GET /reach/grants/:accountId`: an agent homed here, its grant's version, the grant (null:
 * unrestricted) and its stop (null: none). 404 for any other account, and for an agent whose grant hasn't been delivered:
 * the caller refuses it (fail closed).
 */
interface GrantAnswer {
  readonly accountId: number;
  readonly version: number;
  readonly grant: AgentGrant | null;
  readonly stopped: AgentStop | null;
  /** Who stopped it last, by login, kept once it begins again; null when it was revoked or retired. */
  readonly stoppedBy: string | null;
  /**
   * When it last began again after a stop or a revocation, as its home heard it; null if never. What
   * it set going before then stays off.
   */
  readonly resumedAt: number | null;
  /**
   * When it was retired, as its home heard it, if it might still act until then; null otherwise.
   * Retiring says its work is finished, so a run it set going before then goes on writing; a stop or
   * a revocation cuts those off, and retiring the agent after doesn't change that. Revoking it after it was retired clears this.
   */
  readonly retiredAt: number | null;
}

/** `GET /reach/key-standing`: may an agent use a repository's keys now (reach-keys-ops.ts). */
interface KeyQuery {
  readonly repoId: number;
  readonly accountId: number;
  /** The agent's owner, whose Tenant is its home. */
  readonly homeId: number;
}

/** Cut off, itself or an agent above it; stopped for now; or without access to the repository. */
type KeyRefusal = "agent" | "stopped" | "repository";

/**
 * `endedAt`: when the agent last had no grant at all. What it was given before then isn't its any more.
 * `chain`: who is above it now, as its home keeps it (creator first): an agent gives a key only to those below it.
 */
type KeyStanding =
  | {
      readonly may: true;
      readonly endedAt: number | null;
      readonly chain: readonly number[];
    }
  | { readonly may: false; readonly why: KeyRefusal };

/** `GET /reach/key-saver`, at an agent's home: whether `above` is above it now (reach-keys-ops.ts keySaver). */
interface KeySaverQuery {
  readonly accountId: number;
  readonly above: number;
}

interface KeySaverAnswer {
  readonly above: boolean;
  /** The agent has retired: its key is given by whoever may change it (keys-ops.ts requireGiver). */
  readonly retired: boolean;
}

/** `GET /reach/key-grant`, at the agent's home: its half of that, with who is above it. */
type KeyGrant =
  | {
      readonly may: true;
      readonly chain: readonly number[];
      readonly endedAt: number | null;
    }
  | { readonly may: false; readonly why: KeyRefusal };

/** `GET /reach/agent-keys/:accountId`: every repository where the agent may have a key, and maybe others. */
interface AgentKeys {
  readonly repoIds: readonly number[];
  readonly more: boolean;
  /** Whether an agent below it may have one: it can start those, and tell them what to do with it. */
  readonly below: boolean;
}

/** One repository's keys an agent has. */
interface AgentKeyRepo {
  readonly repoId: number;
  /** As `rhea/ledger`; null for one the directory doesn't have now, such as one being deleted. */
  readonly fullName: string | null;
  /**
   * Whether the reader's role there lets them take these away: a hint for a page, which the repository
   * settles when they try (an agent's own grant may refuse it). Null when the repository is another
   * owner's, whose Tenant wasn't asked.
   */
  readonly mayTakeAway: boolean | null;
  readonly keys: readonly AgentKey[];
}

/** A key an agent was given, with who gave it by name. */
interface AgentKey extends Keys.Given {
  /** A person's login or an agent's `owner/name`; null for one the directory doesn't have now. */
  readonly givenByLogin: string | null;
}

/**
 * `GET /reach/agent-keys/:accountId/uses`: the keys an agent has, read from each repository as it is now.
 * It doesn't say whether the agent may use them this moment: a stopped one may not, and has them again
 * once it's started.
 */
interface AgentKeyUses {
  /** Those with any; a page may have none and still have a `next`. */
  readonly repos: readonly AgentKeyRepo[];
  /** The `after` of the next page; null: that's all. */
  readonly next: number | null;
}

/** Where a comparison goes on from: an agent, and the repository it got to for it (0: from the first). */
interface ComparedTo {
  readonly agentId: number;
  readonly repoId: number;
}

/**
 * `GET /reach/compare`: of a page of agents and repositories here, how many pairs differ between the
 * rule that decides and the one that replaces it (role-compare-ops.ts): in role, in whose review it
 * counts as, in whether its branch and path limits hold. `next` is null past the last.
 */
interface RoleComparison {
  readonly pairs: number;
  readonly roles: number;
  readonly reviews: number;
  readonly limits: number;
  readonly next: ComparedTo | null;
}

/** `POST /reach/members/which`: which of these accounts are the org's members, and which its owners. */
interface WhichBody {
  /** At most MAX_WHICH; more is refused with 422, never truncated. */
  readonly ids: readonly number[];
}

const MAX_WHICH = 100;

/** The most teams one `/reach/teams/expand` expands (more is 422): main's MAX_TEAMS. A write's parse keeps its first ones. */
const MAX_MENTION_TEAMS = 10;
/** The most members one answer carries; `next` leads to the rest. */
const MAX_TEAM_MENTION_PAGE = 100;

/**
 * `POST /reach/roles`: who can do what on which of this Tenant's repositories, for an Inbox's settle
 * turn (who's asking, design/inbox.md). At most MAX_ROLES_REPOS repositories and MAX_ROLES_ACCOUNTS
 * accounts; more is 422, never truncated.
 */
interface RolesBody {
  readonly repos: readonly number[];
  readonly accounts: readonly number[];
  /**
   * Only the pairs where the account may be assigned work (main's collaborators): never an
   * organization; one who writes, or a member who reads, a public repository's openness aside.
   */
  readonly assignable?: boolean | undefined;
  /** Only the pairs whose account is a person or an agent (an organization is never asked anything). */
  readonly people?: boolean | undefined;
  /**
   * Roles held by a grant, a membership or a team only, not a public repository's openness: who is
   * a collaborator, as GitHub's `GET /repos/:o/:r/collaborators/:username` asks.
   */
  readonly granted?: boolean | undefined;
  /** Each pair's writes too: the branches and paths its direct grant keeps it to. */
  readonly limits?: boolean | undefined;
  /**
   * Each account's role as `GET /reach/role` gives it: the lowest over it and its chain (`chains`),
   * so an agent's is no more than its person's. A public repository's openness isn't counted.
   */
  readonly judged?: boolean | undefined;
  /**
   * The chains of agents among `accounts`, where the caller knows them: an agent another agent made
   * acts with its maker's role, and its home may be elsewhere. This Tenant's own record of one wins.
   */
  readonly chains?:
    | readonly {
        readonly accountId: number;
        readonly chain: readonly number[];
      }[]
    | undefined;
}

const MAX_ROLES_REPOS = 20;

/** The `chains` of an agent and each account above it, of `line`: the agent, then its chain in order. */
const chainsOf = (line: readonly number[]): NonNullable<RolesBody["chains"]> =>
  line
    .slice(0, -1)
    .map((accountId, i) => ({ accountId, chain: line.slice(i + 1) }));

/**
 * `POST /reach/access/:repoId` (api `acceptance`): direct grants for accounts whose home is
 * this Tenant (the org's own agents), at once, in one transaction: no invitations and no word to a
 * home elsewhere. At most MAX_BULK_GRANTS; more is 422, never truncated. Idempotent.
 */
interface BulkAccessBody {
  readonly grants: readonly {
    readonly id: number;
    readonly role: "admin" | "write" | "read";
  }[];
}

const MAX_BULK_GRANTS = 100;
const MAX_ROLES_ACCOUNTS = 64;

/** Each (repository, account) pair with a role by the one rule; a pair without one is left out. */
interface RolesAnswer {
  readonly roles: readonly {
    readonly repoId: number;
    readonly accountId: number;
    readonly role: Role;
    /**
     * With `limits`: the patterns its direct grant keeps its writes to (null: every branch, every
     * path). Null too where something else gives it write, since grants add.
     */
    readonly refs?: readonly string[] | null | undefined;
    readonly paths?: readonly string[] | null | undefined;
  }[];
}

/** `GET /reach/mentioned`: an agent a comment on `repoId` names, with its chain as its Account has it. */
interface MentionedQuery {
  readonly repoId: number;
  readonly agentId: number;
  /** At most MAX_CHAIN links, its creator first. */
  readonly chain: readonly number[];
}

interface MentionedAnswer {
  /** The viewer reads the repository. */
  readonly reads: boolean;
  /** The viewer reads it, and the agent was given a role on it: never which role. */
  readonly works: boolean;
  /** The viewer writes there, so its words start the turns of an agent that works there. */
  readonly writes: boolean;
}

/**
 * `POST /reach/teams/which`: at most MAX_WHICH team slugs, or team ids (a pull request's requested
 * teams, named for its readers); more is 422, never truncated.
 */
type TeamsWhichBody =
  | { readonly slugs: readonly string[] }
  | { readonly ids: readonly number[] };

/** The teams among those asked that this org has; an unknown slug or id is left out. */
interface TeamsWhichAnswer {
  readonly teams: readonly {
    readonly slug: string;
    readonly teamId: number;
    readonly name: string;
  }[];
}

/**
 * `POST /reach/teams/expand`: whom at most MAX_MENTION_TEAMS teams, by slug, hold between them, a
 * page at a time (notify telling a text's team mentions): someone on two of them is there once.
 */
interface TeamsExpandBody {
  readonly slugs: readonly string[];
  /** Who wrote the mention: the teams expand only for the org's member. */
  readonly actorId: number;
  /** The last page's `next`; absent for the first. */
  readonly after?: number | undefined;
}

interface TeamsExpandAnswer {
  /** Account ids, ascending, at most MAX_TEAM_MENTION_PAGE. */
  readonly members: readonly number[];
  /** Ask again with this `after` for the rest; null at the end. */
  readonly next: number | null;
}

interface WhichAnswer {
  readonly members: readonly number[];
  readonly owners: readonly number[];
  /**
   * How the principal asking stands here, as the Tenant judged it inside (an agent through its
   * grant and its owner, #64): null for a service caller. An outsider is answered 404 before this.
   */
  readonly caller: "owner" | "member" | null;
}

interface MemberPut {
  readonly role: MemberRole;
}

/**
 * A membership. PUT on an account that isn't a member yet invites it (GitHub's semantics): the
 * answer is `pending` until the invitee accepts; on a member it changes the role (`active`).
 */
interface Member {
  readonly accountId: number;
  readonly role: MemberRole;
  readonly state: "active" | "pending";
}

interface BasePut {
  readonly base: Role | null;
}

interface TeamPut {
  readonly slug: string;
  readonly name: string;
}

interface Team extends TeamPut {
  readonly teamId: number;
  /** How many members it has. */
  readonly members: number;
}

interface GrantPut {
  readonly role: Role;
  /** Ref patterns the grant's writes are limited to; null: every ref. */
  readonly refs: readonly string[] | null;
  /** Folders and files the grant's writes are limited to; null: every path. */
  readonly paths: readonly string[] | null;
}

/**
 * A change to a direct grant, or an invitation to one. A limit left out stays as it is (the grant's
 * or the pending invitation's; none on a new one), so changing a role never lifts a limit by
 * saying nothing of it: null lifts it.
 */
interface GrantChange {
  readonly role: Role;
  readonly refs?: readonly string[] | null | undefined;
  readonly paths?: readonly string[] | null | undefined;
  /**
   * The grant whoever is changing it was looking at, null for none. With it, what they left alone
   * stays as it's stored, and what someone else has changed since is refused (409
   * `access-changed`), so an old page can't undo a limit set after it opened.
   */
  readonly was?: GrantPut | null | undefined;
}

type InvitationKind = "org" | "repo";

/** `POST /reach/invitations`: an invitation, its limits left out as GrantChange has them. */
interface InvitationAsk extends Omit<InvitationCreate, "refs" | "paths"> {
  readonly refs?: readonly string[] | null | undefined;
  readonly paths?: readonly string[] | null | undefined;
}

interface InvitationCreate {
  readonly kind: InvitationKind;
  /** The repository, for a repository invitation; null for an org's. */
  readonly repoId: number | null;
  readonly inviteeId: number;
  /** A repository role, or for an org invitation, "member" or "owner" as the role's rank. */
  readonly role: Role | MemberRole;
  /**
   * A repository invitation's narrowing, which the grant takes on accepting (main's `ref_patterns`
   * and `paths`): null for every ref and every path, and always for an org invitation.
   */
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

interface Invitation extends InvitationCreate {
  readonly inviteId: number;
  readonly invitedBy: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/**
 * One way someone holds a role on a repository, as its people page names it (main's, and the
 * collaborators list's `sources`): `owner` (the repository's owner, or the person of an agent that
 * owns it), `org` (a member of the owning org: its owners admin, the rest the base role), `team`
 * (one of the org's teams granted it, by slug), `direct` (a grant to the account).
 */
interface Source {
  /**
   * `maker`: an agent another agent made, acting with that agent's role (docs/using/agents.md).
   * `grant`: an organization's agent in one of its repositories, whose grant is its role.
   */
  readonly kind: "owner" | "org" | "team" | "direct" | "maker" | "grant";
  /** The team's slug, for `team` only. */
  readonly team?: string;
  /** The agent that made it, for `maker` only. */
  readonly maker?: number;
  readonly role: Role;
}

/**
 * Someone holding a role on a repository: the highest its sources give, at most what `limitedBy`
 * leaves an agent (null: none at all, as GET /reach/role and a write have it), and each source,
 * highest first.
 */
interface Person {
  readonly accountId: number;
  readonly role: Role | null;
  readonly sources: readonly Source[];
  /** A direct grant's narrowing, if it has one (null: every ref, every path). */
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  /**
   * For an agent: what its owner, or an agent above it, takes away (main's `limited_by`). An agent
   * acts with at most their roles here (GET /reach/role's chain), so when one ranks below the
   * agent's role, who it is and their role (null: no role at all). Null when nothing is taken away,
   * for a person, and on a trimmed page, which hides the org's roles and so the owner's.
   */
  readonly limitedBy: LimitedBy | null;
  /**
   * For an organization's agent: the team it's in with the highest role here, where that's above
   * the agent's own. A team's role doesn't reach an agent, so the page can say why it has less.
   */
  readonly teamAbove?: { readonly team: string; readonly role: Role };
}

/** Who caps an agent's role on a repository, and to what (null: no role). */
interface LimitedBy {
  readonly accountId: number;
  readonly role: Role | null;
}

/**
 * Whose roles a people page lists (GitHub's collaborators `affiliation`): `all`, `direct` (direct
 * grants and the owner), or `outside` (direct grants to people outside the owning org).
 */
type Affiliation = "all" | "direct" | "outside";

/** `GET /reach/approvers`: the people who administer a repository, by id; at most MAX_APPROVERS. */
interface ApproversAnswer {
  readonly ids: readonly number[];
}

/** `GET /reach/assignable`: who an issue or pull request may be assigned to, by id. */
interface AssignableAnswer {
  /** By id; at most 500. */
  readonly ids: readonly number[];
  /** The scan stopped at a bound (500 kept, or 2,000 ranked) with candidates left. */
  readonly more: boolean;
}

/** `GET /reach/people`: a page by login, case-insensitive. */
interface PeopleAnswer {
  readonly people: readonly Person[];
  /**
   * For the repository's administrators, the agents of this page that would act with their maker's
   * role here but are shut out (DELETE /reach/access), with who made each: PUT lets one back in.
   */
  readonly shutOut: readonly {
    readonly accountId: number;
    readonly maker: number;
  }[];
  /** The cursor after this page; null at the end. A page may be short, or empty, with more to come. */
  readonly next: string | null;
  /**
   * The reader is outside the owning org and can't write: roles through the org and its teams
   * aren't shown (only direct grants and the owner), as main's people page and GitHub's list do.
   */
  readonly trimmed: boolean;
}

/** The refusals reach's writes make, as HttpError `type`s. */
type Refusal =
  | "last-owner"
  | "has-owner"
  | "owners-changed"
  | "not-a-user"
  | "not-a-member"
  | "not-the-invitee"
  | "invitation-expired"
  | "chain-too-long"
  | "too-many-ids"
  | "too-many-slugs"
  | "too-many-pairs";

/** `GET /reach/members`: a page after an account id. */
interface PageQuery {
  readonly after: number;
  /** 1–100. */
  readonly limit: number;
  /** Items to pass over first; 0 when absent. */
  readonly skip?: number | undefined;
}

/** `GET /reach/members`: a page after an account id; with `role`, only owners or only members. */
interface MembersQuery extends PageQuery {
  readonly role: MemberRole | null;
  /**
   * `login`: by login, case-insensitive, resuming after `cursor` (GitHub's order for an org's
   * people); absent or `id`: by account id after `after`.
   */
  readonly sort?: "id" | "login";
  readonly cursor?: string | null;
}

interface MembersAnswer {
  readonly members: readonly Member[];
  /** By id: the next page's `after`; null at the end, and when sorted by login. */
  readonly next: number | null;
  /** By login: the next page's `cursor`; null at the end, and when sorted by id. */
  readonly cursor: string | null;
  /** How many members the org has in all, of the role asked if one was. */
  readonly total: number;
}

interface TeamsAnswer {
  readonly teams: readonly Team[];
  readonly next: number | null;
  /** How many teams the org has. */
  readonly total: number;
}

interface PeopleQuery {
  readonly repoId: number;
  readonly affiliation: Affiliation;
  /** The last page's `next`; null from the start. */
  readonly after: string | null;
  /** 1–100. */
  readonly limit: number;
  /** People to pass over first; 0 when absent. */
  readonly skip?: number | undefined;
}

/**
 * `GET /reach/people/by-role`: Members' groups, highest role first, people before agents. Without
 * `role`, each group's first rows; with it, that group alone, a page after `after`.
 */
interface PeopleByRoleQuery {
  readonly repoId: number;
  /** One group (null: those an agent's owner or chain caps to nothing); absent: every group. */
  readonly role?: Role | null | undefined;
  /** A group's `next`; null from the start. */
  readonly after: string | null;
  /** 1–100: a group's page, when `role` is given. */
  readonly limit: number;
}

/** One of Members' groups: a role, its people as they act here, and the cursor for more of them. */
interface PeopleGroup {
  readonly role: Role | null;
  readonly people: readonly Person[];
  /** For more of this group, as `after` with its `role`; null when there are no more. */
  readonly next: string | null;
}

interface PeopleByRoleAnswer {
  /** Highest role first; a group with nobody in it, and nothing to follow, is left out. */
  readonly groups: readonly PeopleGroup[];
  /** As PeopleAnswer's, for the people this read looked at. */
  readonly shutOut: readonly {
    readonly accountId: number;
    readonly maker: number;
  }[];
  readonly trimmed: boolean;
}

/** `GET /reach/users`: the Users list, a page at a time by login. */
interface UsersQuery {
  /** The last page's `next`; null from the start. */
  readonly after: string | null;
  /** 1–100. */
  readonly limit: number;
}

/**
 * Where someone stands in the Tenant itself, apart from repositories: its `person` (a person's
 * Tenant), an `agent` of the Tenant's account (an agent's owner is the person, or the org), or an
 * org's `owner` or `member`. Null for someone here only by grants.
 */
type Standing = "person" | "agent" | "owner" | "member";

/** One row of the Users list. */
interface User {
  readonly accountId: number;
  readonly standing: Standing | null;
  /**
   * The role the standing gives on every repository here: admin for the person, an org's owner
   * and an agent of the Tenant's account (a person's agent administers the person's repositories;
   * one its sibling agent owns, only by a grant), the base role for an org's member, else null.
   */
  readonly all: Role | null;
  /**
   * Up to USERS_REPOS repositories where a direct or team grant gives more than `all`, highest role
   * first, then by id; only ones the viewer can see, unless the viewer is an owner.
   */
  readonly repos: readonly { readonly repoId: number; readonly role: Role }[];
  /** Whether more such repositories follow. */
  readonly more: boolean;
}

interface UsersAnswer {
  readonly users: readonly User[];
  /** The next page's `after`; null at the end. A page may be short, even empty, with more to follow. */
  readonly next: string | null;
}

/**
 * `GET /reach/invitations`'s filters: only an org's (`kind: "org"`) or repositories' (`"repo"`),
 * and only one repository's; absent, every invitation the viewer may see.
 */
interface InvitationsQuery {
  readonly kind?: "org" | "repo";
  readonly repoId?: number;
}

/** An invitation as GET /reach/invitations lists it: whether the viewer may answer it. */
interface InvitationListed extends Invitation {
  /**
   * The viewer accepts or declines it: the invitee itself, the person who owns an invited agent, or
   * an owner of the organization that owns it.
   */
  readonly answerable: boolean;
}

/** Most organizations owning invited agents that one GET /reach/invitations asks about (1 each). */
const MAX_OWNING_ORGS_ASKED = 4;

interface InvitationsAnswer {
  /** The first 100 by id the viewer may see. */
  readonly invitations: readonly InvitationListed[];
  /** Whether more the viewer may see follow (the list isn't paged: answer or withdraw some). */
  readonly more: boolean;
  /**
   * Whether some invited agents' organizations went unasked (past MAX_OWNING_ORGS_ASKED, or past
   * the directory's lookup): an owner of one of those may be missing its agents' invitations here.
   */
  readonly omitted: boolean;
  /**
   * Whether the viewer administers what was asked: an owner (on a token and grant for every
   * repository), or with `repoId`, that repository's admin. A repository's own list is its admins'
   * (docs/api/v3.md, `members:admin`), so REST answers anyone else 404, as for a name that isn't.
   */
  readonly administers: boolean;
}

/** `POST /reach/teams`: a new team; the Tenant picks its id. */
interface TeamCreate {
  readonly slug: string;
  readonly name: string;
}

/** One of a team's members and its role there (a type, so a SQL row can be one). */
type TeamMember = {
  readonly accountId: number;
  readonly role: TeamRole;
};

/** `PUT /reach/teams/:teamId/members/:accountId`: the role to set; none adds a member, or keeps the role it has. */
interface TeamMemberPut {
  readonly role?: TeamRole;
}

/** `GET /reach/teams/:teamId/members` (`?role=` keeps those with it): the page's ids, and each with its role. */
interface TeamMembersAnswer {
  readonly accountIds: readonly number[];
  readonly members: readonly TeamMember[];
  readonly next: number | null;
}

/**
 * `GET /reach/teams/by-slug/:slug`: the team, and whether `?account=` is on it and as what (null
 * when not asked; `role` null too when it isn't on it).
 */
interface TeamNamedAnswer {
  readonly team: Team;
  readonly onTeam: boolean | null;
  readonly role: TeamRole | null;
}

/** `GET /reach/repos/:repoId/grants`: a repository's direct grants as written, for its export. */
interface GrantsAnswer {
  readonly grants: readonly (GrantPut & {
    readonly accountId: number;
    /**
     * The first agent of the tree that gave it (access.giver_root), where an agent did; null when a
     * person did. A restore gives it back, or the agent would count as itself in a required review.
     */
    readonly giverRoot: number | null;
  })[];
  /** The last account's id when another page may follow (`after`), else null. */
  readonly next: number | null;
}

/** `GET /reach/repos/:repoId/shut-out`: the agents kept out of a repository, for its export. */
interface ShutOutAnswer {
  readonly accountIds: readonly number[];
  /** The last account's id when another page may follow (`after`), else null. */
  readonly next: number | null;
}

/** `PUT /reach/restore/:repoId/:accountId`: a grant as it was, or a null role for an agent shut out. */
type RestorePut =
  | (GrantPut & {
      /** As GrantsAnswer's: the first agent of the giving tree, where an agent gave it. */
      readonly giverRoot?: number | null;
    })
  | { readonly role: null };

/** `GET /reach/repos/:repoId/teams`: the teams granted a repository, and their roles. */
interface RepoTeamsAnswer {
  readonly teams: readonly (Team & { readonly role: Role })[];
  /** The last team's id when another page may follow (`after`), else null. */
  readonly next: number | null;
}

/** A repository a team is granted, with the facts GitHub's repository shape needs. */
type TeamRepo = {
  readonly repoId: number;
  readonly name: string;
  readonly visibility: string;
  readonly description: string | null;
  readonly defaultBranch: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly pushedAt: number | null;
  readonly role: Role;
};

/** `GET /reach/team-slugs/:slug/repos`: a team's repositories by id, and its role on each. */
interface TeamReposAnswer {
  readonly repos: readonly TeamRepo[];
  /** The last repository's id when another page may follow (`after`), else null. */
  readonly next: number | null;
}

/** A CountsAs as kept or sent (JSON, parsed); null where it isn't one: the account itself. */
function countsAsOf(v: unknown): CountsAs | null {
  return typeof v === "object" &&
    v !== null &&
    "accountId" in v &&
    typeof v.accountId === "number" &&
    "login" in v &&
    typeof v.login === "string"
    ? { accountId: v.accountId, login: v.login }
    : null;
}

/** The account a required review counts `accountId` as. */
const countedAs = (
  accountId: number,
  countsAs: CountsAs | null | undefined,
): number => countsAs?.accountId ?? accountId;

export type {
  ComparedTo,
  RoleComparison,
  AgentKey,
  AgentKeyUses,
  AgentKeyRepo,
  KeyGrant,
  KeyQuery,
  AgentKeys,
  KeyRefusal,
  KeyStanding,
  KeySaverQuery,
  KeySaverAnswer,
  TeamRepo,
  TeamReposAnswer,
  MembersQuery,
  TeamCreate,
  TeamMember,
  TeamMemberPut,
  TeamMembersAnswer,
  TeamNamedAnswer,
  TeamRole,
  RepoTeamsAnswer,
  PageQuery,
  MembersAnswer,
  TeamsAnswer,
  PeopleQuery,
  PeopleByRoleQuery,
  PeopleGroup,
  UsersQuery,
  Standing,
  User,
  UsersAnswer,
  InvitationsQuery,
  InvitationsAnswer,
  InvitationListed,
  Role,
  MemberRole,
  RoleQuery,
  CappedBy,
  CountsAs,
  RoleAnswer,
  GrantScope,
  AgentGrant,
  AgentStop,
  GrantAnswer,
  RoleGrant,
  WhichBody,
  WhichAnswer,
  TeamsWhichBody,
  TeamsWhichAnswer,
  TeamsExpandBody,
  TeamsExpandAnswer,
  RolesBody,
  RolesAnswer,
  MentionedQuery,
  MentionedAnswer,
  BulkAccessBody,
  MemberPut,
  Member,
  BasePut,
  TeamPut,
  Team,
  GrantPut,
  GrantsAnswer,
  RestorePut,
  ShutOutAnswer,
  GrantChange,
  InvitationKind,
  InvitationAsk,
  InvitationCreate,
  Invitation,
  Source,
  Affiliation,
  LimitedBy,
  Person,
  PeopleAnswer,
  PeopleByRoleAnswer,
  ApproversAnswer,
  AssignableAnswer,
  Refusal,
};
export {
  countedAs,
  countsAsOf,
  MAX_MENTION_TEAMS,
  MAX_TEAM_MENTION_PAGE,
  MAX_BULK_GRANTS,
  MAX_CHAIN,
  MAX_ROLES_ACCOUNTS,
  MAX_ROLES_REPOS,
  chainsOf,
  MAX_WHICH,
  MAX_OWNING_ORGS_ASKED,
  ROLES,
  isRole,
  TEAM_ROLES,
  isTeamRole,
};
