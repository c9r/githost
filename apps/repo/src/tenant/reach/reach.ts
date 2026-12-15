// The reach aspect's contract: the facts the one rule reads, and the only place membership,
// teams, the base role, direct grants and invitations are written (program design/tenant.md).
// Principals are account ids. Every change to a rule input bumps the Tenant's `epoch`, so a cache
// keyed by it can never serve an older answer.

/** A role on a repository, lowest first. */
type Role = "read" | "triage" | "write" | "maintain" | "admin";

const ROLES: readonly Role[] = ["read", "triage", "write", "maintain", "admin"];

function isRole(v: unknown): v is Role {
  return typeof v === "string" && (ROLES as readonly string[]).includes(v);
}

type MemberRole = "owner" | "member";

/** `GET /reach/role`: a principal's role on a repository, capped by every link of an agent's chain. */
interface RoleQuery {
  readonly repoId: number;
  readonly accountId: number;
  /** The agent's chain, in order, at most MAX_CHAIN ids. The answer is the lowest role over the principal and every link. */
  readonly chain: readonly number[];
  /** For an agent, its home Tenant (its owner's id, from the seal); null for a person. */
  readonly homeId: number | null;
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

interface RoleAnswer {
  readonly role: Role | null;
  readonly epoch: number;
  /** Ref patterns narrowing writes; empty when no grant narrows them. */
  readonly refs: readonly GrantScope[];
  /** Folders and files narrowing writes; empty when no grant narrows them. */
  readonly paths: readonly GrantScope[];
  /**
   * For an agent, its latest grant version (0 if never narrowed): read from this Tenant's own rows
   * when it's the agent's home, else from the home's `GET /reach/grants/:accountId` inside this
   * route (one Tenant → Tenant call). Null for a person.
   */
  readonly grantVersion: number | null;
  /** The principal's teams in the org that owns the repository (protection's team bypass); empty otherwise. */
  readonly teams: readonly number[];
}

/** `GET /reach/grants/:accountId`: an agent homed here, its latest grant version. 404 for any other account. */
interface GrantVersionAnswer {
  readonly accountId: number;
  readonly version: number;
}

/** `POST /reach/members/which`: which of these accounts are the org's members, and which its owners. */
interface WhichBody {
  /** At most MAX_WHICH; more is refused with 422, never truncated. */
  readonly ids: readonly number[];
}

const MAX_WHICH = 100;

interface WhichAnswer {
  readonly members: readonly number[];
  readonly owners: readonly number[];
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
}

interface GrantPut {
  readonly role: Role;
  /** Ref patterns the grant's writes are limited to; null: every ref. */
  readonly refs: readonly string[] | null;
  /** Folders and files the grant's writes are limited to; null: every path. */
  readonly paths: readonly string[] | null;
}

type InvitationKind = "org" | "repo";

interface InvitationCreate {
  readonly kind: InvitationKind;
  /** The repository, for a repository invitation; null for an org's. */
  readonly repoId: number | null;
  readonly inviteeId: number;
  /** A repository role, or for an org invitation, "member" or "owner" as the role's rank. */
  readonly role: Role | MemberRole;
}

interface Invitation extends InvitationCreate {
  readonly inviteId: number;
  readonly invitedBy: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** How someone reaches a repository, for people pages. */
type Via = "owner" | "org-owner" | "base" | "team" | "direct" | "agent-owner";

interface Person {
  readonly accountId: number;
  readonly role: Role;
  readonly via: readonly Via[];
  /** A direct grant's narrowing, if it has one (null: every ref, every path). */
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

interface PeopleAnswer {
  readonly people: readonly Person[];
  readonly next: number | null;
}

/** The refusals reach's writes make, as HttpError `type`s. */
type Refusal =
  | "last-owner"
  | "not-a-user"
  | "not-a-member"
  | "not-the-invitee"
  | "invitation-expired"
  | "chain-too-long"
  | "too-many-ids";

/** `GET /reach/members` and `GET /reach/people`: a page after an account id. */
interface PageQuery {
  readonly after: number;
  /** 1–100. */
  readonly limit: number;
}

interface MembersAnswer {
  readonly members: readonly Member[];
  readonly next: number | null;
}

interface TeamsAnswer {
  readonly teams: readonly Team[];
  readonly next: number | null;
}

interface PeopleQuery extends PageQuery {
  readonly repoId: number;
  /** Only those reaching it this way (`direct`: outside collaborators and direct grants); null: all. */
  readonly via: Via | null;
}

interface InvitationsAnswer {
  readonly invitations: readonly Invitation[];
}

/** `POST /reach/teams`: a new team; the Tenant picks its id. */
interface TeamCreate {
  readonly slug: string;
  readonly name: string;
}

/** `GET /reach/teams/:teamId/members`. */
interface TeamMembersAnswer {
  readonly accountIds: readonly number[];
  readonly next: number | null;
}

/** `GET /reach/repos/:repoId/teams`: the teams granted a repository, and their roles. */
interface RepoTeamsAnswer {
  readonly teams: readonly (Team & { readonly role: Role })[];
}

export type {
  TeamCreate,
  TeamMembersAnswer,
  RepoTeamsAnswer,
  PageQuery,
  MembersAnswer,
  TeamsAnswer,
  PeopleQuery,
  InvitationsAnswer,
  Role,
  MemberRole,
  RoleQuery,
  RoleAnswer,
  GrantScope,
  GrantVersionAnswer,
  WhichBody,
  WhichAnswer,
  MemberPut,
  Member,
  BasePut,
  TeamPut,
  Team,
  GrantPut,
  InvitationKind,
  InvitationCreate,
  Invitation,
  Via,
  Person,
  PeopleAnswer,
  Refusal,
};
export { MAX_CHAIN, MAX_WHICH, ROLES, isRole };
