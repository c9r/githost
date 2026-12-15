import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { CEILINGS } from "../ceilings";
import { absentAnswer, isUnbuilt, markBuilt, startGuarded } from "../construct";
import { gitIdentity, noreplyHost } from "./git-identity";
import type { JobAgent, KeptWork } from "../runners/runners";
import type { Guide } from "../runners/guide";
import { budgetEntryPoints, CountedDurableObject } from "../counted";
import { storedGrant, type StoredGrant } from "./grant";
import { pitrPrepare, type PitrResult, type PitrTarget } from "../pitr";
import { applyAspectMigrations, baseline, type Migration } from "../migrate";
import type { Role } from "../auth/actions";
import type { AgentGrant, ChainLink, TokenLimits } from "../auth/can";
import {
  type Env,
  sha256Hex,
  accountStub,
  accountStubByLogin,
  ownerStub,
} from "../env";
import {
  actorOf,
  emit,
  ensureEventTables,
  type EventActor,
  Outbox,
  lastSeq,
  orgIdentity,
  setOrgIdentity,
} from "../events/emit";
import {
  type Caps,
  charge,
  chargeLate,
  ensureRateTables,
  limitsOf,
  type Meter,
  type RateState,
  type Resource,
} from "./ratelimit";
import {
  mintToken,
  SESSION_MS,
  SESSION_TOKEN_MS,
  type TokenKind,
} from "./tokens";
import retention0001 from "../../migrations/retention/0001-due.sql";
import account0002 from "../../migrations/account/0002-tokens-ended.sql";
import account0003 from "../../migrations/account/0003-repo-invitations.sql";
import account0004 from "../../migrations/account/0004-org-invitations.sql";
import account0005 from "../../migrations/account/0005-owner-type.sql";
import account0006 from "../../migrations/account/0006-agent-tree.sql";
import account0007 from "../../migrations/account/0007-retired.sql";
import account0008 from "../../migrations/account/0008-children.sql";
import account0009 from "../../migrations/account/0009-connectors.sql";
import account0010 from "../../migrations/account/0010-teams-by-id.sql";
import account0011 from "../../migrations/account/0011-token-paths.sql";
import account0012 from "../../migrations/account/0012-org-type.sql";
import account0013 from "../../migrations/account/0013-notice-pages.sql";
import {
  type CodeRequest,
  type Connection,
  connections,
  exchangeCode,
  freshPair,
  issueCode,
  refresh,
  type OAuthRefusal,
  revokeAllGrants,
  revokeGrant,
  s256,
  type Standing,
  standing,
  type TokenPair,
} from "./connector";
import {
  CASCADE_PAGE,
  type CascadeState,
  cascadeShape,
  childrenFromDirectory,
  CHILDREN_FILL_PAGE,
  listRevoked,
} from "./cascade";
import {
  cascadeOf,
  handPage,
  moveChildren,
  rechainPage,
  RETIRE_PAGE,
  type RetireState,
  retireNotice,
  subjectOf,
} from "./retire";
import { INVITATION_TTL_MS, INVITATIONS_PER_DAY } from "../repo/access";
import {
  alarmBy,
  alone,
  backingOff,
  pruneByTime,
  retain,
  retainBy,
} from "../retention";
import { lookupAccounts } from "../registry-client";
import { narrowNotice, narrowPage } from "./narrow";
import { warnIfLarge } from "../storagewatch";
import {
  type ComputeCharge,
  type Notice,
  type PlanChange,
  type PlanChangeResult,
  planPage,
  type PushAdmission,
  type Refusal,
  type UsageView,
  type Warning,
} from "../plans/plans";
import { inboxStub, NOTICE_RECIPIENTS, notifyAccount } from "../events/notify";
import { budgetDelivery } from "../events/budget";
import type { Delivery } from "../events/inbox";
import { inScope, type Scope } from "../events/slots";
import { plansOn } from "../plans/plans-config";
import { ensureAcceptanceOrg } from "./create";
import { ACCEPTANCE_ORG, agentPage, scopedLogin, scopedParts } from "./names";
import * as PlansOps from "../plans/plans-ops";
import type { StorageUse } from "../plans/plans-ops";
import plans0001 from "../../migrations/plans/account/0001-plans.sql";
import kinds0001 from "../../migrations/kinds/0001-account.sql";
import * as Billing from "../billing/billing";
import * as BillingOps from "../billing/billing-ops";
import * as BillingSql from "../billing/billing-sql";
import * as BillingStripe from "../billing/billing-stripe";
import * as AccountActor from "./account-actor";
import * as QueueOps from "./queue/queue-ops";
import * as QueueSql from "./queue/queue-sql";
import * as RunnersSql from "../runners/runners-sql";
import * as UsageSql from "../runners/usage-sql";
import * as BudgetSql from "../runners/budget-sql";
import { costMicros, priceOf, usd } from "../runners/prices";
import * as SessionsSql from "../runners/sessions-sql";
import * as TranscriptsSql from "../runners/transcripts-sql";
import {
  type Goal,
  MAX_RUNNERS,
  mintRunnerToken,
  type RunnerCaller,
  type RunnerKind,
  type RunnerPick,
  type RunnerRow,
  type SessionState,
} from "../runners/runners";

export type AccountType = "User" | "Bot" | "Organization";

/** Who asks to start, stop, renew or read an agent's sessions. */
export interface SessionCaller {
  login: string;
  /** The caller's account id; null for the administrator token, which has no account. */
  id: number | null;
  siteAdmin: boolean;
}

/** Why an agent's Account DO refused a session change. */
export type SessionRefusal =
  | "not-agent"
  | "not-allowed"
  | "revoked"
  | "busy"
  | "no-session"
  | "wrong-runner"
  | "no-runner";

/**
 * An account's tenant (program reads.md "Tenants"): users and organizations are their own; a Bot
 * belongs to its owner's (the directory's account_tenants says the same: directory/accounts-d1.ts createAccountWithOwner).
 */
export const tenantOf = (a: {
  id: number;
  type: string;
  ownerId: number | null;
}): number => (a.type === "Bot" && a.ownerId !== null ? a.ownerId : a.id);

export interface AccountInfo {
  id: number;
  login: string;
  type: AccountType;
  name: string;
  /** A Bot's owner login. */
  owner: string | null;
  /** That owner's account id (provenance's on_behalf_of); null until known (backfilled by the alarm). */
  ownerId: number | null;
  /** That owner's type (`agent_owner.type`); null until known (backfilled by the alarm with the id). */
  ownerType: AccountType | null;
  /** V2: an agent's creator (the authority edge), its grant and chain; null, null, [] for a root. */
  creator: { id: number; login: string } | null;
  grant: AgentGrant | null;
  chain: ChainLink[];
  siteAdmin: boolean;
  createdAt: number;
  /** Organizations: the role every member gets on the org's repositories. */
  baseRole: Role | null;
  /** GitHub's profile bio (PATCH /user). */
  bio: string;
  /**
   * When the account was revoked (agents: by their owner; anyone: by an administrator), or null.
   * Sticky: verify() refuses every credential and no token can be minted until restore().
   */
  revokedAt: number | null;
  /** V2-3: when the agent was retired (it's revoked too, for good), or null. */
  retiredAt: number | null;
  /** V2-2: an org's agent whose creator left the org, until it's adopted or they come back. */
  stopped?: { reason: "creator_left"; org: string } | undefined;
}

/**
 * The most pending repository invitations an account holds, its own and its agents' (threat review
 * H6): each repository makes at most 50 a day, but anyone can make many repositories. Past it, inviting is 422.
 */
export const MAX_HELD_INVITATIONS = 100;
/** Team memberships a Tenant's resync takes a call (teamPage). */
export const TEAM_PAGE_MAX = 500;

export type OrgInviteOutcome =
  | { added: "member" | "owner" }
  | { invitation: OrgInvitation; renewed: boolean }
  | { limited: true };

/** An organization's invitation, in its DO. */
export interface OrgInvitation {
  id: number;
  login: string;
  type: string;
  accountId: number;
  owner: string | null;
  role: "member" | "owner";
  inviter: string;
  inviterId: number | null;
  createdAt: number;
  expiresAt: number;
}

/** An organization invitation as its invitee (or an agent's owner) holds it. */
export interface OrgInvitationHeld {
  id: number;
  org: string;
  orgId: number;
  invitee: { id: number; login: string; type: string };
  owner: string | null;
  role: "member" | "owner";
  inviter: string;
  inviterId: number | null;
  createdAt: number;
  expiresAt: number;
}

/** A repository invitation as its invitee holds it (GET /user/repository_invitations). */
export interface RepoInvitationHeld {
  id: number;
  /** The repository's handle (owner/name), as when it was made. */
  repo: string;
  repoId: number;
  /** Whom it invites: this account, or one of its agents. */
  invitee: { id: number; login: string; type: string };
  /** An agent invitee's owner (login), who holds a copy; null for people. */
  owner: string | null;
  role: Role;
  inviter: string;
  inviterId: number | null;
  createdAt: number;
  expiresAt: number;
}

/** An agent in its owner's list (GET /user/agents, /orgs/:org/agents). */
export interface OwnedAgent {
  login: string;
  id: number;
  name: string;
  createdAt: number;
  revoked: boolean;
  /** V2: who made it (a person, or another of this owner's agents); null on rows from before. */
  creator?: string | null;
  /** Its compact session state (src/runners): `none` until it has had a session. */
  session?: { state: string; since: number | null };
  /** Its reported usage, summed, and what its session is doing (usage-sql.ts); null: none yet. */
  usage?: UsageSql.Listed | null;
  /** V9: its budget, spend and allotments (budget-sql.ts); null: none set or spent yet. */
  budget?: BudgetSql.State | null;
}

/** V2: where an agent's chain caps a role it held (the narrowing walk; never silent). */
export interface Narrowed {
  repo: string;
  was: Role;
  now: Role | null;
  by: string;
  at: number;
}

/**
 * Most agents one owner may have (people and orgs; the built-in acceptance org has no list).
 * Agents are many: this is only a guard against a runaway (an agent minting agents in a loop;
 * the secondary write rate limit catches that sooner). The count is kept, not counted, and the
 * list is read a page at a time by its primary key, so nothing scans the list per request.
 */
export const MAX_AGENTS = 10_000;
/** The kept agents count, from the list once (owners from before it was kept). */
/**
 * Fills the kept agents count once, for owners from before it was kept: a keyed read on every
 * wake, and the one COUNT only when the row is missing.
 */
export function initAgentsCount(sql: SqlStorage): void {
  if (
    sql.exec("SELECT 1 FROM counters WHERE k = 'agents'").toArray().length > 0
  )
    return;
  sql.exec(
    "INSERT OR IGNORE INTO counters (k, v) SELECT 'agents', COUNT(*) FROM agents",
  );
}

export interface TokenRow {
  id: string;
  name: string;
  /** Full-access tokens (acceptance agents, rotation) carry no limits. */
  full: boolean;
  permissions: Record<string, "read" | "write">;
  repositories: string[] | "all";
  refs: string[] | null;
  /** Folders and files narrowing writes (auth/paths.ts); null: every path. */
  paths: string[] | null;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  createdAt: number;
}

export interface Verified {
  account: AccountInfo;
  kind: TokenKind;
  /** null: a session or a full-access token. */
  token: TokenLimits | null;
  /** The token row's id (sessions too): where a later charge goes. */
  tokenId: string;
  /** With a meter (api/v3, api/graphql): the rate-limit state after charging, or the refusal. */
  rate?: RateState | undefined;
  /** A connector token (kind "u"): the connection it stands on. */
  connector?: Standing | undefined;
  /** A session token (kind "a"): the agent's session it acts in. */
  session?: string | undefined;
}

/** A retired agent's runner job (api/agents.ts queues it). */
export interface RetireJob {
  runner: string;
  owner: string;
  session: string;
  jobAgent: JobAgent;
}

/** What the token endpoint asks the owner's DO (oauth/token.ts). */
export type ConnectorExchange =
  | {
      grant: "authorization_code";
      code: string;
      verifier: string;
      clientId: string;
      redirectUri: string;
      resource: string | undefined;
    }
  | {
      grant: "refresh_token";
      refreshToken: string;
      clientId: string;
      resource: string | undefined;
    };

/** What the repository owner's Account DO says about a caller (auth/authorize.ts). */
export interface OwnerView {
  type: AccountType;
  login: string;
  /** The account's id; an org's is its tenant's (src/tenant.ts). */
  id: number;
  baseRole: Role | null;
  botOwner: string | null;
  /** teams: ids (can() matches grants by id); slugs: the same teams' slugs (CODEOWNERS' `@org/slug`). */
  membership: {
    role: "member" | "owner";
    teams: string[];
    slugs?: string[];
  } | null;
  /** Asked with a chain (V2): each ancestor's membership here, by login lowercased. */
  chain?: Record<string, OwnerView["membership"]>;
}

/** An org's team as its lists show it: `id` is the org's id for it (never reused), `members` how many it has. */
export type Team = {
  id: number;
  slug: string;
  name: string;
  members: number;
};
const TEAM_COLUMNS =
  "t.tid AS id, t.slug, t.name, (SELECT COUNT(*) FROM team_members m WHERE m.slug = t.slug) AS members";

/** The most chain links ownerView answers for (an agent's chain is at most 8). */
export const MAX_CHAIN = 8;

/** The `tokens` table's rows. */
type TokenDbRow = {
  id: string;
  kind: TokenKind;
  name: string;
  hash: string;
  full: number;
  permissions: string;
  repositories: string;
  refs: string | null;
  paths: string | null;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
  created_at: number;
};

/** `org_invitations`, and the invitee's copy `org_invitations_in` (which names the org and its id). */
type OrgInvitationDbRow = {
  id: number;
  login: string;
  type: string;
  account_id: number;
  owner: string | null;
  role: "member" | "owner";
  inviter: string;
  inviter_id: number | null;
  created_at: number;
  expires_at: number;
};
type OrgInvitationInRow = {
  id: number;
  org: string;
  org_id: number;
  invitee: string;
  invitee_id: number;
  invitee_type: string;
  owner: string | null;
  role: "member" | "owner";
  inviter: string;
  inviter_id: number | null;
  created_at: number;
  expires_at: number;
};
type RepoInvitationInRow = {
  id: number;
  repo: string;
  repo_id: number;
  invitee: string;
  invitee_id: number;
  invitee_type: string;
  owner: string | null;
  role: Role;
  inviter: string;
  inviter_id: number | null;
  created_at: number;
  expires_at: number;
};

/** The `account` table's one row: every column present, a nullable one `T | null`. */
type AccountRow = {
  id: number;
  login: string;
  type: AccountType;
  name: string;
  owner: string | null;
  owner_id: number | null;
  /** '' is "looked, and the owner wasn't there" (backfillOwner). */
  owner_type: string | null;
  creator_id: number | null;
  creator_login: string | null;
  grant_json: string | null;
  chain: string | null;
  site_admin: number;
  base_role: Role | null;
  created_at: number;
  bio: string;
  revoked_at: number | null;
  retired_at: number | null;
  stopped: string | null;
};

/** The DO storage key of the latest take notify reported (Account.sessionHeard). */
const HEARD_AT = "wake-heard-at";

/** Changes the system makes (the acceptance org, restore tooling): always passed by name, never a default. */
export const SYSTEM: EventActor = actorOf("admin", "admin");

/** GitHub's name for an org owner in membership events. */
const ghRole = (r: "member" | "owner") => (r === "owner" ? "admin" : "member");

/** A stored token is live at `now` unless revoked, or expired: from its expiry instant on (ms). */
export function tokenLive(
  t: { revoked_at: number | null; expires_at: number | null },
  now: number,
): boolean {
  return t.revoked_at === null && (t.expires_at === null || now < t.expires_at);
}

/** Throttle for last_used_at writes. */
const TOUCH_MS = 60_000;

/**
 * The account schema from before versions began (githost 50c603ee), frozen: version 1 of
 * ACCOUNT_MIGRATIONS (src/migrate.ts). A change is a new entry at the end of the list.
 */
function accountBaseline(sql: SqlStorage): void {
  // An org's membership and team changes are events (MODEL.md §5), from its own outbox:
  // repo null, organization {id, login}; the router gives them to the index.
  ensureEventTables(sql);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS account (
      id INTEGER NOT NULL,
      login TEXT NOT NULL,
      type TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      owner TEXT,
      site_admin INTEGER NOT NULL DEFAULT 0,
      base_role TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tokens (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      hash TEXT NOT NULL UNIQUE,
      full INTEGER NOT NULL,
      permissions TEXT NOT NULL DEFAULT '{}',
      repositories TEXT NOT NULL DEFAULT '"all"',
      refs TEXT,
      expires_at INTEGER,
      last_used_at INTEGER,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS members (
      login_lc TEXT PRIMARY KEY,
      login TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('member', 'owner'))
    );
    CREATE TABLE IF NOT EXISTS teams (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      tid INTEGER
    );
    -- Counters (next_team: teams.tid, never reused even after a team is deleted).
    CREATE TABLE IF NOT EXISTS counters (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS team_members (
      slug TEXT NOT NULL,
      login_lc TEXT NOT NULL,
      PRIMARY KEY (slug, login_lc)
    );
    CREATE INDEX IF NOT EXISTS team_members_login ON team_members(login_lc);
    -- A person's or agent's own copy of the orgs it belongs to (GET /user/orgs), written by
    -- accounts/orgs.ts setMembership after the org's members row.
    CREATE TABLE IF NOT EXISTS memberships (
      org_lc TEXT PRIMARY KEY,
      org TEXT NOT NULL,
      role TEXT NOT NULL
    );
    -- An org's copy of the repositories each team is granted (GET /orgs/:org/teams/:slug/repos),
    -- written by accounts/grants.ts setTeamGrant before the Repo DO's team_grants row.
    CREATE TABLE IF NOT EXISTS team_repos (
      slug TEXT NOT NULL,
      repo_lc TEXT NOT NULL,
      repo TEXT NOT NULL,
      role TEXT NOT NULL,
      PRIMARY KEY (slug, repo_lc)
    );
    CREATE INDEX IF NOT EXISTS team_repos_repo ON team_repos(repo_lc);
  `);
  // An owner's agents (accounts/agents.ts): a copy for listing in one call, written by the
  // owner's routes alongside the agent's own Account DO.
  sql.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      login_lc TEXT PRIMARY KEY,
      login TEXT NOT NULL,
      id INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    );
  `);
  ensureRateTables(sql);
  const added: readonly (readonly [col: string, ddl: string])[] = [
    ["bio", "ALTER TABLE account ADD COLUMN bio TEXT NOT NULL DEFAULT ''"],
    ["revoked_at", "ALTER TABLE account ADD COLUMN revoked_at INTEGER"],
    // An owner's caps on this agent's rate limits (JSON Caps), or null: the defaults.
    ["rate_limit", "ALTER TABLE account ADD COLUMN rate_limit TEXT"],
    // A Bot's owner's account id (provenance). Set at creation; older Bots get it from alarm().
    ["owner_id", "ALTER TABLE account ADD COLUMN owner_id INTEGER"],
    // 1 when a site administrator revoked the account: only an administrator restores it.
    [
      "revoked_by_admin",
      "ALTER TABLE account ADD COLUMN revoked_by_admin INTEGER NOT NULL DEFAULT 0",
    ],
  ];
  for (const [col, ddl] of added) {
    try {
      sql.exec(`SELECT ${col} FROM account LIMIT 0`);
    } catch {
      sql.exec(ddl);
    }
  }
  // The agents count, kept (addAgent checks it against MAX_AGENTS without counting the list).
  initAgentsCount(sql);
  // teams.tid: the team's id, never reused (Repo DOs' team grants and can() match by it).
  try {
    sql.exec("SELECT tid FROM teams LIMIT 0");
  } catch {
    sql.exec("ALTER TABLE teams ADD COLUMN tid INTEGER");
    for (const t of sql
      .exec<{ slug: string }>(
        "SELECT slug FROM teams ORDER BY created_at, slug",
      )
      .toArray())
      sql.exec(
        "UPDATE teams SET tid = ? WHERE slug = ?",
        sql
          .exec<{ v: number }>(
            "INSERT INTO counters (k, v) VALUES ('next_team', 1) ON CONFLICT (k) DO UPDATE SET v = v + 1 RETURNING v",
          )
          .one().v,
        t.slug,
      );
  }
}

/** This class's schema migrations, in the order they apply. Append only (docs/selfhost/upgrading.md). */
export const ACCOUNT_MIGRATIONS: readonly Migration[] = [
  baseline("account", (s) => accountBaseline(s.sql)),
  { aspect: "retention", version: 1, name: "due", sql: retention0001 },
  { aspect: "account", version: 2, name: "tokens-ended", sql: account0002 },
  { aspect: "plans", version: 1, name: "plans", sql: plans0001 },
  { aspect: "account", version: 3, name: "repo-invitations", sql: account0003 },
  { aspect: "account", version: 4, name: "org-invitations", sql: account0004 },
  { aspect: "account", version: 5, name: "owner-type", sql: account0005 },
  { aspect: "account", version: 6, name: "agent-tree", sql: account0006 },
  { aspect: "account", version: 7, name: "retired", sql: account0007 },
  { aspect: "account", version: 8, name: "children", sql: account0008 },
  { aspect: "account", version: 9, name: "connectors", sql: account0009 },
  // Teams by id, for a Tenant's resync to page memberships in index order (teamPage).
  { aspect: "account", version: 10, name: "teams-by-id", sql: account0010 },
  { aspect: "account", version: 11, name: "token-paths", sql: account0011 },
  // The account's type in its events' identity, for a tenant to tell an org's own events (orgApplied).
  { aspect: "account", version: 12, name: "org-type", sql: account0012 },
  // An org notice paged across alarm turns (noticeWork).
  { aspect: "account", version: 13, name: "notice-pages", sql: account0013 },
  // Billing (src/billing) and the actor queue its webhook events go through (accounts/queue).
  ...QueueSql.migrations,
  ...BillingSql.migrations,
  // Runners (src/runners): the runners this person or org registered, with their credentials.
  ...RunnersSql.migrations,
  // users-and-agents: a person's kind is "user" in rows stored as "human".
  { aspect: "kinds", version: 1, name: "user", sql: kinds0001 },
  // An agent's sessions and compact state; an owner's list of its agents' compact states.
  ...SessionsSql.migrations,
  ...TranscriptsSql.migrations,
  ...UsageSql.migrations,
  // Spend (V9): an agent's budget, spend and allotments, and its ledger; its owner's list's copy.
  ...BudgetSql.migrations,
];

/** How long a revoked or expired personal access token is kept after it ended (docs/selfhost/retention.md). */
export const ENDED_TOKEN_KEEP_MS = 90 * 86_400_000;
/** When a token ended: the earlier of its revocation and its expiry (the tokens_ended index's expression). */
const ENDED =
  "min(coalesce(revoked_at, expires_at), coalesce(expires_at, revoked_at))";

/**
 * Most personal access tokens an account holds live (neither revoked nor expired). The token list
 * shows this many and more, live ones first, so a live token is never cut from it; ended ones past
 * it are cut, and the list says so.
 */
export const MAX_LIVE_TOKENS = 500;

/** One page of personal access tokens that ended more than 90 days ago (src/retention.ts). */
export function pruneEndedTokens(
  sql: SqlStorage,
  now: number,
): number | undefined {
  return pruneByTime(sql, {
    table: "tokens",
    time: ENDED,
    where: "kind = 'p'",
    cutoff: now - ENDED_TOKEN_KEEP_MS,
    keepMs: ENDED_TOKEN_KEEP_MS,
    page: 2_000,
    now,
  });
}

/**
 * One per account (idFromName(login lowercased)), SQLite: the profile; for people and agents,
 * their tokens and sessions (hashed); for orgs, members, teams and the base role.
 */
/** A retirement as stored: one written before `unreached`, `full` and `listed` were kept lacks them. */
type StoredRetire = Omit<RetireState, "unreached" | "full" | "listed"> & {
  unreached?: number | undefined;
  full?: number | undefined;
  listed?: boolean | undefined;
};
/** The stored state with its counters defaulted once: none unreached, not listed yet. */
const storedRetire = (s: StoredRetire): RetireState => ({
  ...s,
  unreached: s.unreached ?? 0,
  full: s.full ?? 0,
  listed: s.listed ?? false,
});

/** Narrowed repositories an agent's profile lists (GET /api/v3/users/:agent `narrowed`), newest first. */
const NARROWED_SHOWN = 100;

export class Account extends CountedDurableObject<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    // Explicit construction (src/construct.ts): an account is made by create; a made-up login
    // (a forged token, an OAuth code, a profile lookup) answers as absent and writes nothing.
    budgetEntryPoints(this, CEILINGS.Account, {
      constructs: ["construct", "create"],
      absent: (m) => {
        switch (m) {
          case "verify":
          case "verifyConnector":
          case "verifyRunner":
          case "signIn":
          case "profile":
          // What an account with no row answered before construction was explicit.
          case "ownerView":
            return null;
          case "sessionHeard":
          case "sessionMoved":
            return false;
          case "wakeCheck":
            return { skip: "no such account" };
          case "connectorToken":
            return { error: "invalid_grant", why: "unknown code" };
          // A Stripe event for a login githost never made: the webhook acknowledges and ignores it.
          case "acceptStripeEvent":
            return { ok: false, status: 404, error: "no such account" };
          default:
            return absentAnswer("Account", m);
        }
      },
    });
  }

  // ---- point-in-time recovery (src/pitr.ts): an administrator's, through /api/admin/pitr ----

  /** Have the next session start at `to` (a time or a bookmark); the bookmark that undoes it. */
  pitr(to: PitrTarget): Promise<PitrResult> {
    return pitrPrepare(this.ctx.storage, to);
  }
  /** End this session, so the next request opens the recovered state. The caller sees an error. */
  restart(): void {
    this.ctx.abort("point-in-time recovery");
  }

  private sql: SqlStorage;
  private outbox: Outbox;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.outbox = new Outbox({
      sql: this.sql,
      queue: env.EVENTS,
      storage: ctx.storage,
      state: () => undefined,
    });
    if (startGuarded(this, ctx.storage)) this.migrate();
  }

  /** Construct this DO (src/construct.ts): its schema, once. create starts with it. */
  construct(): void {
    if (!isUnbuilt(this)) return;
    this.migrate();
    markBuilt(this);
  }

  private migrate(): void {
    applyAspectMigrations(this.ctx.storage, ACCOUNT_MIGRATIONS);
    // Bots from before owner ids were kept: the alarm fills theirs, off every request path.
    // V2: a person's agent from before gets its creator and chain, then walks what that narrowed.
    // Brought forward when a later alarm is already set (a retention pass's, say), or the fill waits for it.
    if (this.needsOwner() !== undefined || this.treeWork() !== undefined)
      void this.ctx.blockConcurrencyWhile(() =>
        alarmBy(this.ctx.storage, Date.now() + 1000),
      );
  }

  private info(): AccountInfo | undefined {
    const r = this.sql
      .exec<AccountRow>("SELECT * FROM account LIMIT 1")
      .toArray()[0];
    if (r === undefined) return undefined;
    return {
      id: r.id,
      login: r.login,
      type: r.type,
      name: r.name,
      owner: r.owner,
      ownerId: r.owner_id,
      // '' is "looked, and the owner wasn't there" (backfillOwner): not known, so null.
      ownerType:
        r.owner !== null && r.owner_type !== null && r.owner_type !== ""
          ? (r.owner_type as AccountType)
          : null,
      creator:
        r.creator_id !== null
          ? { id: r.creator_id, login: r.creator_login ?? "" }
          : null,
      grant:
        r.grant_json !== null
          ? storedGrant(JSON.parse(r.grant_json) as StoredGrant)
          : null,
      chain: r.chain !== null ? (JSON.parse(r.chain) as ChainLink[]) : [],
      siteAdmin: r.site_admin !== 0,
      createdAt: r.created_at,
      baseRole: r.base_role,
      bio: r.bio,
      revokedAt: r.revoked_at,
      retiredAt: r.retired_at,
      ...(r.stopped !== null
        ? {
            stopped: JSON.parse(r.stopped) as {
              reason: "creator_left";
              org: string;
            },
          }
        : {}),
    };
  }

  /** Set up this account; false if it already exists. */
  /**
   * Set up this account; false if it already exists. Its `account created` event (the index's
   * list of site admins, for notification recipients) comes from its own outbox; the envelope's
   * `organization` is the account itself, users and bots too.
   */
  async create(a: {
    id: number;
    login: string;
    type: AccountType;
    name?: string | undefined;
    bio?: string | undefined;
    owner?: string | undefined;
    ownerId?: number | undefined;
    ownerType?: AccountType | undefined;
    siteAdmin?: boolean | undefined;
    baseRole?: Role | null | undefined;
    tenant?: number | undefined;
    creator?: { id: number; login: string } | undefined;
    grant?: AgentGrant | undefined;
    chain?: ChainLink[] | undefined;
    /** V9: an agent's budget (micro-dollars), allotted by its creator; none: unlimited. */
    budget?: number | undefined;
  }): Promise<boolean> {
    this.construct();
    if (this.info() !== undefined) return false;
    this.ctx.storage.transactionSync(() => {
      if (a.type === "Bot" && a.budget !== undefined)
        BudgetSql.start(
          this.sql,
          a.budget,
          a.creator?.login ?? null,
          Date.now(),
        );
      this.sql.exec(
        "INSERT INTO account (id, login, type, name, bio, owner, owner_id, owner_type, creator_id, creator_login, grant_json, chain, narrow_state, site_admin, base_role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        a.id,
        a.login,
        a.type,
        a.name ?? "",
        a.bio ?? "",
        a.owner ?? null,
        a.owner !== undefined ? (a.ownerId ?? null) : null,
        a.owner !== undefined ? (a.ownerType ?? null) : null,
        a.creator?.id ?? null,
        a.creator?.login ?? null,
        a.grant !== undefined ? JSON.stringify(a.grant) : null,
        a.chain !== undefined && a.chain.length > 0
          ? JSON.stringify(a.chain)
          : null,
        // Made under V2: nothing to walk (its grant was checked at creation); only older agents narrow.
        a.type === "Bot" ? "done" : null,
        a.siteAdmin === true ? 1 : 0,
        a.type === "Organization" ? (a.baseRole ?? "read") : null,
        Date.now(),
      );
      // V2-2: made with the children list, so it has none to fill from the directory.
      this.sql.exec("UPDATE account SET children_filled = 'done'");
      setOrgIdentity(this.sql, {
        id: a.id,
        login: a.login,
        type: a.type,
        tenant:
          a.tenant ??
          tenantOf({
            id: a.id,
            type: a.type,
            ownerId: a.owner !== undefined ? (a.ownerId ?? null) : null,
          }),
      });
      emit(this.sql, {
        type: "account",
        action: "created",
        actor: SYSTEM,
        payload: {
          account: {
            id: a.id,
            login: a.login,
            type: a.type,
            ...(a.type === "Bot" ? { owner: a.owner ?? null } : {}),
          },
          site_admin: a.siteAdmin === true,
        },
      });
    });
    // An agent of the built-in org: the org holds copies of its invitations and lists it, so its
    // Account DO must exist (DOs are constructed explicitly, src/construct.ts). Made from here, on
    // this invocation's budget, so the request that makes the agent makes no further call.
    if (a.type === "Bot" && a.owner?.toLowerCase() === ACCEPTANCE_ORG)
      await ensureAcceptanceOrg(this.env);
    await this.outbox.flush();
    return true;
  }

  /**
   * Set an agent's grant (a restore's, once its repositories are back: api.ts PUT
   * /api/admin/accounts/:name/grant, which checked it). The next request's verify carries it.
   * Only while the grant is still the restore's empty one (grants are otherwise immutable: narrow
   * by recreating); checked and set here, with no await between, so two calls can't both set it.
   */
  setGrant(grant: AgentGrant): "set" | "not agent" | "set already" {
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return "not agent";
    const g = a.grant;
    const empty =
      g !== null &&
      Object.keys(g.permissions).length === 0 &&
      Array.isArray(g.repositories) &&
      g.repositories.length === 0 &&
      g.expiresAt === null &&
      g.refs === undefined &&
      g.paths === undefined;
    if (!empty) return "set already";
    this.sql.exec("UPDATE account SET grant_json = ?", JSON.stringify(grant));
    return "set";
  }

  /**
   * The account, and for an agent where its chain narrowed what it held (V2; at most
   * NARROWED_SHOWN, newest first, and `narrowedMore` when there are more).
   */
  profile():
    | (AccountInfo & {
        narrowed?: Narrowed[];
        narrowedMore?: boolean | undefined;
        cascade?:
          | ReturnType<typeof cascadeOf>
          | ReturnType<typeof cascadeShape>;
      })
    | null {
    const a = this.info();
    if (a === undefined) return null;
    if (a.type !== "Bot") return a;
    const narrowed = this.sql
      .exec<{
        repo: string;
        was: Role;
        now: Role | null;
        by_login: string;
        at: number;
      }>(
        "SELECT repo, was, now, by_login, at FROM narrowed ORDER BY at DESC, repo LIMIT ?",
        NARROWED_SHOWN + 1,
      )
      .toArray()
      .map((r) => ({
        repo: r.repo,
        was: r.was,
        now: r.now,
        by: r.by_login,
        at: r.at,
      }));
    const revoking = this.revokeCascade();
    return {
      ...a,
      narrowed: narrowed.slice(0, NARROWED_SHOWN),
      ...(narrowed.length > NARROWED_SHOWN ? { narrowedMore: true } : {}),
      ...(a.retiredAt !== null
        ? { cascade: cascadeOf(this.retireState()) }
        : revoking !== null
          ? { cascade: revoking }
          : {}),
    };
  }

  // ---- repository invitations held (threat review H6; migrations/account/0003) ----

  /** Hold invitation `inv` (this account's, or one of its agents'), replacing any earlier one to its repository for that invitee. */
  holdRepoInvitation(inv: RepoInvitationHeld): boolean {
    // Expired copies are deleted here, not just hidden (repoInvitations leaves them out until then).
    this.sql.exec(
      "DELETE FROM repo_invitations_in WHERE expires_at <= ?",
      Date.now(),
    );
    const replaces =
      this.sql
        .exec(
          "SELECT 1 FROM repo_invitations_in WHERE id = ? OR (repo_lc = ? AND invitee_id = ?)",
          inv.id,
          inv.repo.toLowerCase(),
          inv.invitee.id,
        )
        .toArray().length > 0;
    if (!replaces && this.heldCount() >= MAX_HELD_INVITATIONS) return false;
    this.sql.exec(
      "INSERT OR REPLACE INTO repo_invitations_in (id, repo_lc, repo, repo_id, invitee, invitee_id, invitee_type, owner, role, inviter, inviter_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      inv.id,
      inv.repo.toLowerCase(),
      inv.repo,
      inv.repoId,
      inv.invitee.login,
      inv.invitee.id,
      inv.invitee.type,
      inv.owner,
      inv.role,
      inv.inviter,
      inv.inviterId,
      inv.createdAt,
      inv.expiresAt,
    );
    return true;
  }

  /** The invitations held, its own and its agents', newest first (≤ 100), or just invitation `id`. Expired ones are left out. */
  repoInvitations(id?: number): RepoInvitationHeld[] {
    const rows = this.sql
      .exec<RepoInvitationInRow>(
        `SELECT * FROM repo_invitations_in WHERE expires_at > ?${id === undefined ? "" : " AND id = ?"} ORDER BY created_at DESC, id DESC LIMIT 100`,
        Date.now(),
        ...(id === undefined ? [] : [id]),
      )
      .toArray();
    return rows.map((r) => ({
      id: r.id,
      repo: r.repo,
      repoId: r.repo_id,
      invitee: { id: r.invitee_id, login: r.invitee, type: r.invitee_type },
      owner: r.owner,
      role: r.role,
      inviter: r.inviter,
      inviterId: r.inviter_id,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    }));
  }

  /** Let go of invitation `id` (accepted, declined or cancelled). */
  dropRepoInvitation(id: number): void {
    this.sql.exec("DELETE FROM repo_invitations_in WHERE id = ?", id);
  }

  /** Invitations held, repository and organization, unexpired. */
  private heldCount(): number {
    const now = Date.now();
    return (
      this.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM repo_invitations_in WHERE expires_at > ?",
          now,
        )
        .one().n +
      this.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM org_invitations_in WHERE expires_at > ?",
          now,
        )
        .one().n
    );
  }

  // ---- organization invitations (threat review H6; migrations/account/0004) ----

  /**
   * The org invites `c` (its DO): a member already is changed at once (`added`: their previous
   * role); a pending invitation is renewed (same id, new week, not counted again); else a new one,
   * at most INVITATIONS_PER_DAY a day.
   */
  inviteMember(
    c: {
      login: string;
      type: string;
      id: number;
      owner: string | null;
      role: "member" | "owner";
    },
    by: EventActor,
    newId: number,
  ): Promise<OrgInviteOutcome> {
    return this.change<OrgInviteOutcome>(by, () => {
      const now = Date.now();
      const lc = c.login.toLowerCase();
      this.sql.exec("DELETE FROM org_invitations WHERE expires_at <= ?", now);
      this.sql.exec(
        "DELETE FROM org_invitations_made WHERE at <= ?",
        now - 86_400_000,
      );
      const was = this.sql
        .exec<{ role: "member" | "owner" }>(
          "SELECT role FROM members WHERE login_lc = ?",
          lc,
        )
        .toArray()[0]?.role;
      if (was !== undefined)
        return {
          out: { added: was },
          events: this.upsertMembers([{ login: c.login, role: c.role }]),
        };
      const prev = this.sql
        .exec<{ id: number }>(
          "SELECT id FROM org_invitations WHERE login_lc = ?",
          lc,
        )
        .toArray()[0];
      if (
        prev === undefined &&
        this.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM org_invitations_made")
          .one().n >= INVITATIONS_PER_DAY
      )
        return { out: { limited: true as const }, events: [] };
      const id = prev?.id ?? newId;
      this.sql.exec(
        "INSERT OR REPLACE INTO org_invitations (id, login_lc, login, type, account_id, owner, role, inviter, inviter_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        lc,
        c.login,
        c.type,
        c.id,
        c.owner,
        c.role,
        by.login,
        by.id,
        now,
        now + INVITATION_TTL_MS,
      );
      if (prev === undefined)
        this.sql.exec("INSERT INTO org_invitations_made (at) VALUES (?)", now);
      return {
        out: {
          invitation: this.orgInvitationRow(id)!,
          renewed: prev !== undefined,
        },
        events: [],
      };
    });
  }

  private orgInvitationRow(id: number): OrgInvitation | undefined {
    const r = this.sql
      .exec<OrgInvitationDbRow>(
        "SELECT * FROM org_invitations WHERE id = ?",
        id,
      )
      .toArray()[0];
    return r === undefined
      ? undefined
      : {
          id: r.id,
          login: r.login,
          type: r.type,
          accountId: r.account_id,
          owner: r.owner,
          role: r.role,
          inviter: r.inviter,
          inviterId: r.inviter_id,
          createdAt: r.created_at,
          expiresAt: r.expires_at,
        };
  }

  /** The org's pending invitations, oldest first (≤ 350: 50 a day for 7 days), or `login`'s. */
  orgInvitations(login?: string): OrgInvitation[] {
    const ids = this.sql
      .exec<{ id: number }>(
        `SELECT id FROM org_invitations WHERE expires_at > ?${login !== undefined ? " AND login_lc = ?" : ""} ORDER BY created_at, id LIMIT 500`,
        Date.now(),
        ...(login !== undefined ? [login.toLowerCase()] : []),
      )
      .toArray();
    return ids.map((r) => this.orgInvitationRow(r.id)!);
  }

  /** Drop an org invitation (cancelled or declined; `accountId`: only that invitee's). The dropped one, or null. */
  removeOrgInvitation(id: number, accountId?: number): OrgInvitation | null {
    const inv = this.orgInvitationRow(id);
    if (
      inv === undefined ||
      (accountId !== undefined && inv.accountId !== accountId)
    )
      return null;
    this.sql.exec("DELETE FROM org_invitations WHERE id = ?", id);
    return inv;
  }

  /** The invitee accepts: a member, with its `member_added` event. Null if not theirs or expired. */
  acceptOrgInvitation(
    id: number,
    accountId: number,
    by: EventActor,
  ): Promise<OrgInvitation | null> {
    return this.change(by, () => {
      const inv = this.removeOrgInvitation(id, accountId);
      if (inv === null || inv.expiresAt <= Date.now())
        return { out: null, events: [] };
      // The joiner is the actor (accepting is theirs); the payload keeps who invited them.
      const inviter = { login: inv.inviter, id: inv.inviterId };
      return {
        out: inv,
        events: this.upsertMembers([{ login: inv.login, role: inv.role }]).map(
          (e) => ({ ...e, payload: { ...e.payload, inviter } }),
        ),
      };
    });
  }

  /** Hold org invitation `inv` (this account's or one of its agents'); false past MAX_HELD_INVITATIONS. */
  holdOrgInvitation(inv: OrgInvitationHeld): boolean {
    this.sql.exec(
      "DELETE FROM org_invitations_in WHERE expires_at <= ?",
      Date.now(),
    );
    const replaces =
      this.sql
        .exec(
          "SELECT 1 FROM org_invitations_in WHERE id = ? OR (org_lc = ? AND invitee_id = ?)",
          inv.id,
          inv.org.toLowerCase(),
          inv.invitee.id,
        )
        .toArray().length > 0;
    if (!replaces && this.heldCount() >= MAX_HELD_INVITATIONS) return false;
    this.sql.exec(
      "INSERT OR REPLACE INTO org_invitations_in (id, org_lc, org, org_id, invitee, invitee_id, invitee_type, owner, role, inviter, inviter_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      inv.id,
      inv.org.toLowerCase(),
      inv.org,
      inv.orgId,
      inv.invitee.login,
      inv.invitee.id,
      inv.invitee.type,
      inv.owner,
      inv.role,
      inv.inviter,
      inv.inviterId,
      inv.createdAt,
      inv.expiresAt,
    );
    return true;
  }

  /** Org invitations held, its own and its agents', newest first (≤ 100); or those to `org`. */
  heldOrgInvitations(org?: string): OrgInvitationHeld[] {
    return this.sql
      .exec<OrgInvitationInRow>(
        `SELECT * FROM org_invitations_in WHERE expires_at > ?${org !== undefined ? " AND org_lc = ?" : ""} ORDER BY created_at DESC, id DESC LIMIT 100`,
        Date.now(),
        ...(org !== undefined ? [org.toLowerCase()] : []),
      )
      .toArray()
      .map((r) => ({
        id: r.id,
        org: r.org,
        orgId: r.org_id,
        invitee: { id: r.invitee_id, login: r.invitee, type: r.invitee_type },
        owner: r.owner,
        role: r.role,
        inviter: r.inviter,
        inviterId: r.inviter_id,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
      }));
  }

  /** Let go of org invitation `id`; with `joined`, this account (the invitee) is now a member with that role. */
  dropOrgInvitation(
    id: number,
    joined?: { org: string; role: "member" | "owner" },
  ): void {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM org_invitations_in WHERE id = ?", id);
      if (joined !== undefined) this.recordMembership(joined.org, joined.role);
    });
  }

  // ---- credentials ----

  /**
   * A token or session by hash → the account and the token's limits, or null. With a meter (the
   * request is /api/v3 or /api/graphql), also charges the rate limits (accounts/ratelimit.ts) in
   * this same call: the caller reads `rate` and refuses when it says so.
   */
  verify(hash: string, meter?: Meter): Verified | null {
    const account = this.info();
    if (account === undefined || account.type === "Organization") return null;
    // A retired agent's session keeps its token while it stops, so its runner can push its work
    // (ended/<login>/<time>) before deleting its folder; nothing else of a revoked account verifies.
    if (account.revokedAt !== null)
      return this.lastHour(account, Date.now())
        ? this.verifySession(account, hash, Date.now(), meter, true)
        : null;
    const t = this.sql
      .exec<TokenDbRow>("SELECT * FROM tokens WHERE hash = ?", hash)
      .toArray()[0];
    const now = Date.now();
    if (t === undefined) return this.verifySession(account, hash, now, meter);
    if (!tokenLive(t, now)) return null;
    if (t.last_used_at === null || now - t.last_used_at > TOUCH_MS)
      this.sql.exec(
        "UPDATE tokens SET last_used_at = ? WHERE id = ?",
        now,
        t.id,
      );
    const kind = t.kind;
    const tokenId = t.id;
    // Without a meter, no rate key.
    const rated =
      meter !== undefined
        ? {
            rate: charge(this.sql, {
              limits: limitsOf(this.env),
              caps: this.caps(),
              tokenId,
              meter,
              now,
            }),
          }
        : {};
    if (kind === "s" || t.full !== 0)
      return { account, kind, token: null, tokenId, ...rated };
    return {
      account,
      kind,
      tokenId,
      ...rated,
      token: {
        id: t.id,
        permissions: JSON.parse(t.permissions) as TokenRow["permissions"],
        repositories: JSON.parse(t.repositories) as TokenRow["repositories"],
        expiresAt: t.expires_at,
        refs: t.refs !== null ? (JSON.parse(t.refs) as string[]) : undefined,
        paths: t.paths !== null ? (JSON.parse(t.paths) as string[]) : undefined,
      },
    };
  }

  /**
   * An agent's session token (gha_, runners/sessions-sql.ts): the agent, acting in that session,
   * with the agent's own reach (a full credential: its grant and chain still bound it, can.ts).
   * Only until it expires and while the session hasn't ended.
   */
  private verifySession(
    account: AccountInfo,
    hash: string,
    now: number,
    meter?: Meter,
    stopping = false,
  ): Verified | null {
    if (account.type !== "Bot") return null;
    const session = SessionsSql.tokenSession(this.sql, hash, now, stopping);
    if (session === undefined) return null;
    const tokenId = `session:${session}`;
    return {
      account,
      kind: "a",
      token: null,
      tokenId,
      session,
      ...(meter !== undefined
        ? {
            rate: charge(this.sql, {
              limits: limitsOf(this.env),
              caps: this.caps(),
              tokenId,
              meter,
              now,
            }),
          }
        : {}),
    };
  }

  /** A retired agent's last hour, for its stopping session to push its work home. */
  private lastHour(a: AccountInfo, now: number): boolean {
    return a.retiredAt !== null && now < a.retiredAt + SESSION_TOKEN_MS;
  }

  /**
   * A token for this agent's session `id`, an hour long, for the runner it's on: what the session
   * acts with (git, the API, /mcp). Refused once the session has ended. No calls.
   */
  async sessionToken(
    id: string,
    runner: string,
  ): Promise<
    { token: string; expiresAt: number } | { refused: "no-session" | "ended" }
  > {
    const a = this.info();
    const s = SessionsSql.get(this.sql, id);
    if (
      a === undefined ||
      a.type !== "Bot" ||
      s === undefined ||
      s.runner !== runner
    )
      return { refused: "no-session" };
    if (s.state === "ended") return { refused: "ended" };
    // Revoked: none, but a retired agent's stopping session, in its last hour, to push its work.
    if (
      a.revokedAt !== null &&
      (!this.lastHour(a, Date.now()) || s.state !== "stopping")
    )
      return { refused: "ended" };
    const token = mintToken("a", a.login);
    const now = Date.now();
    const expiresAt = now + SESSION_TOKEN_MS;
    SessionsSql.addToken(this.sql, await sha256Hex(token), id, now, expiresAt);
    return { token, expiresAt };
  }

  // ---- The owner's connector (accounts/connector.ts; program projects/platform/notebooks/mcp.md) ----

  /** A person's account that can grant a connection now; undefined otherwise (orgs, agents, revoked). */
  private grantor(): AccountInfo | undefined {
    const a = this.info();
    return a !== undefined && a.type === "User" && a.revokedAt === null
      ? a
      : undefined;
  }

  /** The owner's consent: a code for the client (only its hash kept), or undefined if this account can't grant. */
  async connectorCode(r: CodeRequest): Promise<string | undefined> {
    const a = this.grantor();
    if (a === undefined) return undefined;
    const code = mintToken("c", a.login);
    const h = await sha256Hex(code);
    this.ctx.storage.transactionSync(() =>
      issueCode(this.sql, h, r, Date.now()),
    );
    return code;
  }

  /** The token endpoint: a code or a refresh token for the next pair, or OAuth's refusal. */
  async connectorToken(
    x: ConnectorExchange,
  ): Promise<TokenPair | OAuthRefusal> {
    const a = this.grantor();
    if (a === undefined)
      return {
        error: "invalid_grant",
        why: "the account can't hold a connection",
      };
    const fresh = await freshPair(a.login, sha256Hex);
    if (x.grant === "authorization_code") {
      const codeHash = await sha256Hex(x.code);
      const verified = await s256(x.verifier);
      return this.ctx.storage.transactionSync(() =>
        exchangeCode(
          this.sql,
          fresh,
          {
            codeHash,
            verified,
            clientId: x.clientId,
            redirectUri: x.redirectUri,
            resource: x.resource,
          },
          Date.now(),
        ),
      );
    }
    const refreshHash = await sha256Hex(x.refreshToken);
    return this.ctx.storage.transactionSync(() =>
      refresh(
        this.sql,
        fresh,
        { refreshHash, clientId: x.clientId, resource: x.resource },
        Date.now(),
      ),
    );
  }

  /**
   * A connector token by hash, for exactly `resource` (/mcp's canonical URL): the owner, acting
   * through the connection, or null. Charged like verify() with a meter.
   */
  verifyConnector(
    hash: string,
    resource: string,
    meter?: Meter,
  ): Verified | null {
    const account = this.grantor();
    if (account === undefined) return null;
    const now = Date.now();
    const st = standing(this.sql, hash, resource, now);
    if (st === undefined) return null;
    const tokenId = `connector:${st.grantId}`;
    const rated =
      meter === undefined
        ? {}
        : {
            rate: charge(this.sql, {
              limits: limitsOf(this.env),
              caps: this.caps(),
              tokenId,
              meter,
              now,
            }),
          };
    return {
      account,
      kind: "u",
      token: null,
      tokenId,
      connector: st,
      ...rated,
    };
  }

  /** The connections that stand (Settings → Connections). */
  connectorList(): Connection[] {
    return connections(this.sql, Date.now());
  }

  /** End one connection and its tokens at once. True if it stood. */
  connectorRevoke(id: string): boolean {
    return this.ctx.storage.transactionSync(() =>
      revokeGrant(this.sql, id, Date.now()),
    );
  }

  private caps(): Caps | null {
    const r = this.sql
      .exec<{ rate_limit: string | null }>(
        "SELECT rate_limit FROM account LIMIT 1",
      )
      .toArray()[0];
    return r?.rate_limit !== null && r?.rate_limit !== undefined
      ? (JSON.parse(r.rate_limit) as Caps)
      : null;
  }

  /** A conditional request that answered 200 after all (charged 0 at verify): its 1, afterwards. */
  chargeLate(tokenId: string | null, resource: Resource, cost: number): void {
    chargeLate(this.sql, {
      limits: limitsOf(this.env),
      caps: this.caps(),
      tokenId,
      resource,
      cost,
    });
  }

  /**
   * Set (or with null, clear) an agent's caps. `owner`: the login the caller says owns it (its
   * owner person or org; checked here, so the person's form is one call), or null for a site
   * administrator. The caller has validated `caps` (validCaps).
   */
  setRateLimit(
    owner: string | null,
    caps: Caps | null,
  ):
    | { ok: true; caps: Caps | null; login: string }
    | { ok: false; status: 404 } {
    const a = this.info();
    // An owner's form: its own agent. A site administrator's (owner null): any person or agent.
    if (
      a === undefined ||
      a.type === "Organization" ||
      (owner !== null &&
        (a.type !== "Bot" ||
          (a.owner ?? "").toLowerCase() !== owner.toLowerCase()))
    )
      return { ok: false, status: 404 };
    this.sql.exec(
      "UPDATE account SET rate_limit = ?",
      caps !== null ? JSON.stringify(caps) : null,
    );
    return { ok: true, caps, login: a.login };
  }

  rateLimit(): Caps | null {
    return this.caps();
  }

  private row(t: TokenDbRow): TokenRow {
    return {
      id: t.id,
      name: t.name,
      full: t.full !== 0,
      permissions: JSON.parse(t.permissions) as TokenRow["permissions"],
      repositories: JSON.parse(t.repositories) as TokenRow["repositories"],
      refs: t.refs !== null ? (JSON.parse(t.refs) as string[]) : null,
      paths: t.paths !== null ? (JSON.parse(t.paths) as string[]) : null,
      expiresAt: t.expires_at,
      lastUsedAt: t.last_used_at,
      revokedAt: t.revoked_at,
      createdAt: t.created_at,
    };
  }

  /** Mint a token; the secret is returned once and only its hash is kept. */
  async createToken(o: {
    kind?: TokenKind;
    name?: string;
    full: boolean;
    permissions?: Record<string, "read" | "write">;
    repositories?: string[] | "all";
    refs?: string[] | null;
    paths?: string[] | null;
    expiresAt?: number | null;
  }): Promise<{ token: string; row: TokenRow } | null> {
    const a = this.info();
    // A revoked account gets no new credential: only restore() undoes a revocation.
    if (a === undefined || a.type === "Organization" || a.revokedAt !== null)
      return null;
    const kind = o.kind ?? "p";
    const refs = o.refs ?? null;
    const paths = o.paths ?? null;
    const expiresAt = o.expiresAt ?? null;
    const token = mintToken(kind, a.login);
    const id = crypto.randomUUID();
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO tokens (id, kind, name, hash, full, permissions, repositories, refs, paths, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      kind,
      o.name ?? "",
      await sha256(token),
      o.full ? 1 : 0,
      JSON.stringify(o.permissions ?? {}),
      JSON.stringify(o.repositories ?? "all"),
      refs !== null ? JSON.stringify(refs) : null,
      paths !== null ? JSON.stringify(paths) : null,
      expiresAt,
      now,
    );
    // Sessions are short-lived: drop the expired ones as new ones come.
    if (kind === "s")
      this.sql.exec(
        "DELETE FROM tokens WHERE kind = 's' AND expires_at < ?",
        now,
      );
    else if (expiresAt !== null && expiresAt > 0)
      await retainBy(
        this.ctx.storage,
        "tokens",
        expiresAt + ENDED_TOKEN_KEEP_MS,
      );
    return {
      token,
      row: this.row(
        this.sql
          .exec<TokenDbRow>("SELECT * FROM tokens WHERE id = ?", id)
          .one(),
      ),
    };
  }

  /**
   * Sign in with a full-access token: a session token, or null. Agents may sign in too (the UI
   * lets a reader agent read and comment; tests/web checks it), which MODEL.md §3 had ruled out.
   */
  async signIn(hash: string): Promise<{
    session: string;
    expiresAt: number;
    account: AccountInfo;
  } | null> {
    const v = this.verify(hash);
    if (v === null || v.kind !== "p" || v.token !== null) return null;
    const expiresAt = Date.now() + SESSION_MS;
    const out = await this.createToken({ kind: "s", full: true, expiresAt });
    return out === null
      ? null
      : { session: out.token, expiresAt, account: v.account };
  }

  /**
   * A session for a person who signed in with a linked external identity (signin/flow.ts, which
   * has verified it). With `admin`, they have just claimed the instance as its first
   * administrator: the flag is set (and announced, for the index's list) in the same call.
   */
  async openSession(o: { admin?: boolean } = {}): Promise<{
    session: string;
    expiresAt: number;
    account: AccountInfo;
  } | null> {
    const a = this.info();
    if (a === undefined || a.type !== "User" || a.revokedAt !== null)
      return null;
    if (o.admin === true && !a.siteAdmin) {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE account SET site_admin = 1");
        emit(this.sql, {
          type: "account",
          action: "edited",
          actor: SYSTEM,
          payload: {
            account: { id: a.id, login: a.login, type: a.type },
            site_admin: true,
          },
        });
      });
      await this.outbox.flush();
    }
    const expiresAt = Date.now() + SESSION_MS;
    const out = await this.createToken({ kind: "s", full: true, expiresAt });
    return out === null
      ? null
      : { session: out.token, expiresAt, account: this.info()! };
  }

  endSession(hash: string): void {
    this.sql.exec("DELETE FROM tokens WHERE kind = 's' AND hash = ?", hash);
  }

  /**
   * A token the owner asked for (api/tokens.ts): refused, saying why, once the account holds
   * MAX_LIVE_TOKENS live ones. Rotation and new agents mint through createToken, one live token each.
   */
  async createPersonalToken(
    o: Omit<Parameters<Account["createToken"]>[0], "kind">,
  ): Promise<{ token: string; row: TokenRow } | { refused: string } | null> {
    const live = this.sql
      .exec<{ n: number }>(
        `SELECT count(*) AS n FROM tokens WHERE kind = 'p' AND (${ENDED} IS NULL OR ${ENDED} > ?)`,
        Date.now(),
      )
      .one().n;
    if (live >= MAX_LIVE_TOKENS)
      return {
        refused: `the account already holds ${MAX_LIVE_TOKENS} live tokens; revoke one first`,
      };
    return this.createToken({ ...o, kind: "p" });
  }

  /**
   * The personal access tokens: live ones first, then ended ones, newest first within each. At most
   * MAX_LIVE_TOKENS, which holds every live token; `more` says ended ones were cut.
   */
  listTokens(): { rows: TokenRow[]; more: boolean } {
    const rows = this.sql
      .exec<TokenDbRow>(
        `SELECT * FROM tokens WHERE kind = 'p' ORDER BY coalesce(${ENDED} <= ?, 0), created_at DESC, id DESC LIMIT ?`,
        Date.now(),
        MAX_LIVE_TOKENS + 1,
      )
      .toArray();
    return {
      rows: rows.slice(0, MAX_LIVE_TOKENS).map((t) => this.row(t)),
      more: rows.length > MAX_LIVE_TOKENS,
    };
  }

  async revokeToken(id: string): Promise<boolean> {
    const now = Date.now();
    const ok =
      this.sql.exec(
        "UPDATE tokens SET revoked_at = ? WHERE id = ? AND kind = 'p' AND revoked_at IS NULL",
        now,
        id,
      ).rowsWritten > 0;
    if (ok)
      await retainBy(this.ctx.storage, "tokens", now + ENDED_TOKEN_KEEP_MS);
    return ok;
  }

  /**
   * Revoke the account: every token and session ends, and it stays revoked (verify() refuses it,
   * no token can be minted) until restore(). The account and its history stay. Emits `account
   * revoked`. Returns the account's owner (null for none), or false if there's no such account.
   * `admin`: a site administrator revokes it (or a cascade one started), which only an
   * administrator undoes; an administrator's revoke of an account already revoked raises it so.
   */
  async revokeAll(
    by: EventActor,
    admin = false,
  ): Promise<{ owner: string | null } | false> {
    const a = this.info();
    if (a === undefined) return false;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE tokens SET revoked_at = ? WHERE kind = 'p' AND revoked_at IS NULL",
        now,
      );
      this.sql.exec("DELETE FROM tokens WHERE kind = 's'");
      revokeAllGrants(this.sql, now);
      if (a.revokedAt === null) {
        this.sql.exec(
          "UPDATE account SET revoked_at = ?, revoked_by_admin = ?",
          now,
          admin ? 1 : 0,
        );
        this.accountEvent(a, "revoked", by);
      } else if (admin)
        this.sql.exec("UPDATE account SET revoked_by_admin = 1");
    });
    await retainBy(this.ctx.storage, "tokens", now + ENDED_TOKEN_KEEP_MS);
    await this.outbox.flush();
    return { owner: a.owner ?? null };
  }

  /**
   * Undo revokeAll(): the account may hold credentials again (its old ones stay ended). A
   * revocation a site administrator made is undone only by one (`admin`): "outranked" otherwise,
   * so an owner can't undo it.
   */
  async restore(
    by: EventActor,
    admin = false,
  ): Promise<AccountInfo | null | "outranked"> {
    const a = this.info();
    if (a === undefined) return null;
    // A retired agent stays retired: its work and its agents have moved up.
    if (a.retiredAt !== null) return null;
    if (a.revokedAt !== null) {
      const rank = this.sql
        .exec<{ admin: number }>(
          "SELECT revoked_by_admin AS admin FROM account",
        )
        .one().admin;
      if (rank === 1 && !admin) return "outranked";
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          "UPDATE account SET revoked_at = NULL, revoked_by_admin = 0",
        );
        this.accountEvent(a, "restored", by);
      });
      await this.outbox.flush();
    }
    return this.info() ?? null;
  }

  // ---- revocation's cascade (V2-2; accounts/cascade.ts) ----

  /**
   * An agent this account created, or that moved up to it: a revoke reaches it from here. One
   * that arrives after this account was revoked (made in the race with the revoke, its cascade
   * already past it or done) is revoked by the cascade, started or moved back for it, within one
   * alarm hop.
   */
  async addChild(id: number, login: string): Promise<void> {
    this.sql.exec(
      "INSERT OR REPLACE INTO children (id, login) VALUES (?, ?)",
      id,
      login,
    );
    if (this.info()?.revokedAt == null) return;
    const s = this.cascadeState();
    const next: CascadeState =
      s !== undefined
        ? { ...s, after: Math.min(s.after, id - 1), gen: (s.gen ?? 0) + 1 }
        : { by: SYSTEM, started_at: Date.now(), after: id - 1 };
    this.sql.exec("UPDATE account SET cascade = ?", JSON.stringify(next));
    await alarmBy(this.ctx.storage, Date.now() + 50);
  }

  /** An agent that moved to another creator (V2-2 adoption, V2-3's move): no longer this one's. */
  dropChild(id: number): void {
    this.sql.exec("DELETE FROM children WHERE id = ?", id);
  }

  private cascadeState(): CascadeState | undefined {
    const r = this.sql
      .exec<{ cascade: string | null }>("SELECT cascade FROM account LIMIT 1")
      .toArray()[0];
    return r === undefined || r.cascade === null
      ? undefined
      : (JSON.parse(r.cascade) as CascadeState);
  }

  /** A revoke's cascade through this account's children while it runs: `remaining`, children not yet reached here. */
  revokeCascade(): ReturnType<typeof cascadeShape> | null {
    const s = this.cascadeState();
    if (s === undefined) return null;
    const n = this.sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM children WHERE id > ?",
        s.after,
      )
      .one().n;
    return cascadeShape(s, n);
  }

  /**
   * Revoke this account and everything below it. In this call: itself, and up to `budget`
   * accounts below, each child given an even share of what's left, so the whole call makes at
   * most `budget` Account calls however the tree is shaped. The rest goes a page per alarm, here
   * and on each child. `listed`: the caller has marked this account in the directory and its
   * owner's list (the revoke route); a cascade's child marks its own. False: no such account.
   */
  async revokeTree(
    by: EventActor,
    budget: number,
    listed = false,
    admin = false,
  ): Promise<{ owner: string | null; reached: number } | false> {
    const r = await this.revokeAll(by, admin);
    if (r === false) return false;
    const a = this.info()!;
    if (this.cascadeState() === undefined)
      this.sql.exec(
        "UPDATE account SET cascade = ?",
        JSON.stringify({
          by,
          started_at: Date.now(),
          after: 0,
          ...(admin ? { admin } : {}),
        } satisfies CascadeState),
      );
    const [reached] = await Promise.all([
      this.cascadePage(budget),
      listed ? null : listRevoked(this.env, a),
    ]);
    if (this.cascadeState() !== undefined)
      await alarmBy(this.ctx.storage, Date.now() + 50);
    return { owner: r.owner, reached };
  }

  /**
   * One page of the cascade: ≤ min(CASCADE_PAGE, budget) children, each revoked (with an even
   * share of the budget left) in parallel; the cursor moves past those that answered. A list from
   * before V2-2 is filled from the directory first, a page per call. Returns accounts reached.
   */
  private async cascadePage(budget: number): Promise<number> {
    const take = Math.min(CASCADE_PAGE, budget);
    if (take <= 0 || this.cascadeState() === undefined) return 0;
    if (!(await this.fillChildren())) return 0;
    const s = this.cascadeState()!;
    const rows = this.sql
      .exec<{ id: number; login: string }>(
        "SELECT id, login FROM children WHERE id > ? ORDER BY id LIMIT ?",
        s.after,
        take,
      )
      .toArray();
    if (rows.length === 0) {
      this.sql.exec("UPDATE account SET cascade = NULL");
      return 0;
    }
    const share = Math.floor((budget - rows.length) / rows.length);
    const out = await Promise.allSettled(
      rows.map((c) =>
        accountStub(this.env, c).revokeTree(
          s.by,
          share,
          false,
          s.admin === true,
        ),
      ),
    );
    // The cursor stops before the first that failed: the alarm tries it again (revoking twice is harmless).
    let after = s.after;
    let reached = 0;
    for (const [i, c] of rows.entries()) {
      const o = out[i];
      if (o === undefined)
        throw new Error(
          "revoke cascade: allSettled gave fewer results than calls",
        );
      if (o.status === "rejected") {
        this.cascadeMissed++;
        console.error(
          `revoke cascade ${this.info()?.login} → ${c.login}: ${o.reason instanceof Error ? o.reason.message : String(o.reason)}`,
        );
        break;
      }
      after = c.id;
      reached += 1 + (o.value !== false ? o.value.reached : 0);
    }
    // Read again: while the children answered, a child may have joined at any id (addChild, a
    // retirement's reparent), rewinding the cursor and bumping `gen`. Then the rewound cursor
    // wins and the page is gone over again: revoking a child twice is harmless, skipping one isn't.
    const fresh = this.cascadeState();
    if (fresh !== undefined && (fresh.gen ?? 0) !== (s.gen ?? 0))
      after = Math.min(after, fresh.after);
    const more =
      this.sql
        .exec("SELECT 1 FROM children WHERE id > ? LIMIT 1", after)
        .toArray().length > 0;
    this.sql.exec(
      "UPDATE account SET cascade = ?",
      more ? JSON.stringify({ ...(fresh ?? s), after }) : null,
    );
    return reached;
  }

  /** A list from before V2-2: one page from the directory per call. True once it's complete. */
  private async fillChildren(): Promise<boolean> {
    const r = this.sql
      .exec<{ id: number; children_filled: string | null }>(
        "SELECT id, children_filled FROM account LIMIT 1",
      )
      .toArray()[0];
    if (r === undefined || r.children_filled === "done") return true;
    const after = r.children_filled !== null ? Number(r.children_filled) : 0;
    const rows = await childrenFromDirectory(this.env, r.id, after);
    for (const c of rows)
      this.sql.exec(
        "INSERT OR IGNORE INTO children (id, login) VALUES (?, ?)",
        c.id,
        c.login,
      );
    const done = rows.length < CHILDREN_FILL_PAGE;
    const last = rows.at(-1);
    this.sql.exec(
      "UPDATE account SET children_filled = ?",
      done || last === undefined ? "done" : String(last.id),
    );
    return done;
  }

  /** A page of this account's own agents by login (V2-3's moves and re-chains); null while a list from before V2-2 is still filling. */
  private async childPage(
    after: string,
  ): Promise<{ logins: string[]; next: string | null } | null> {
    if (!(await this.fillChildren())) return null;
    const rows = this.sql
      .exec<{ login: string }>(
        "SELECT login FROM children WHERE lower(login) > lower(?) ORDER BY lower(login) LIMIT ?",
        after,
        RETIRE_PAGE + 1,
      )
      .toArray();
    const page = rows.slice(0, RETIRE_PAGE);
    const last = page.at(-1);
    return {
      logins: page.map((r) => r.login),
      next:
        rows.length > RETIRE_PAGE && last !== undefined
          ? last.login.toLowerCase()
          : null,
    };
  }

  /** A page of this account's own agents by login, for its org's orphan pages (V2-2); null while still filling. */
  children(
    after: string,
  ): Promise<{ logins: string[]; next: string | null } | null> {
    return this.childPage(after);
  }

  /** Its creator `member` left `org`, which owns it (V2-2): marked stopped, and true; else false (not this one's case). */
  creatorLeft(org: string, member: string): boolean {
    const a = this.info();
    if (a === undefined || a.type !== "Bot" || a.retiredAt !== null)
      return false;
    if (
      (a.owner ?? "").toLowerCase() !== org.toLowerCase() ||
      (a.creator?.login ?? "").toLowerCase() !== member.toLowerCase()
    )
      return false;
    this.sql.exec(
      "UPDATE account SET stopped = ?",
      JSON.stringify({ reason: "creator_left", org: a.owner }),
    );
    return true;
  }

  /** Its creator `member` came back to `org` (V2-2): no longer stopped, if it still answers to them. */
  creatorBack(org: string, member: string): void {
    const a = this.info();
    if (
      a?.stopped === undefined ||
      a.stopped.org.toLowerCase() !== org.toLowerCase() ||
      (a.creator?.login ?? "").toLowerCase() !== member.toLowerCase()
    )
      return;
    this.sql.exec("UPDATE account SET stopped = NULL");
  }

  /** The alarm's cascade step: a page, then again soon while any is left. */
  private async cascadeWork(): Promise<void> {
    if (this.cascadeState() === undefined) return;
    const missed = this.cascadeMissed;
    await this.cascadePage(CASCADE_PAGE);
    if (this.cascadeState() !== undefined)
      await alarmBy(this.ctx.storage, Date.now() + 1000);
    // A child that didn't answer: the alarm's pass backs off before trying it again, rather than
    // waking every second while it can't answer (src/retention.ts alone).
    if (this.cascadeMissed !== missed)
      throw new Error(
        `revoke cascade ${this.info()?.login}: a child didn't answer`,
      );
  }

  /** Counts the cascade pages that stopped at a child that didn't answer (cascadeWork's backoff). */
  private cascadeMissed = 0;

  // ---- retiring (V2-3; accounts/retire.ts) ----

  /** The retirement's progress, or null. */
  private retireState(): RetireState | undefined {
    const r = this.sql
      .exec<{ retire: string | null }>("SELECT retire FROM account LIMIT 1")
      .toArray()[0];
    return r === undefined || r.retire === null
      ? undefined
      : storedRetire(JSON.parse(r.retire) as StoredRetire);
  }

  /** What GET /users/:agent shows of a retirement: when, and the cascade while it runs. */
  retirement(): {
    retiredAt: number;
    cascade: ReturnType<typeof cascadeOf>;
  } | null {
    const a = this.info();
    return a !== undefined && a.retiredAt !== null
      ? { retiredAt: a.retiredAt, cascade: cascadeOf(this.retireState()) }
      : null;
  }

  /**
   * Retire this agent (POST /api/v3/users/:agent/retire), if `who` may: its creator, anyone in
   * its chain, its owner, a site administrator, or (`orgOwner`, which the caller checked) an
   * owner of the org that owns it. A caller who might be that org's owner gets `{check: org}` and
   * asks again. Revokes it at once (verify refuses every credential from here), marks it
   * retired_at for good, and starts moving what it held on this DO's alarm. Again: no change.
   */
  async retire(
    by: EventActor,
    who: { id: number | null; siteAdmin: boolean; orgOwner: boolean },
  ): Promise<
    | { missing: true }
    | { denied: true }
    | { check: string }
    | {
        account: AccountInfo;
        already: boolean;
        cascade: ReturnType<typeof cascadeOf>;
        /** The runner job that ends its session and deletes its folder, for the caller to queue. */
        runnerJob?: RetireJob | undefined;
      }
  > {
    // The chain asked first: the agent is read after the await (another request may run during it).
    const before = this.info();
    const chained =
      before !== undefined &&
      who.id !== null &&
      (await this.inChain(before, (l) => l.id === who.id));
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return { missing: true };
    const near = who.id !== null && (a.ownerId === who.id || chained);
    if (!near && !who.siteAdmin && !who.orgOwner) {
      if (a.ownerType === "Organization" && a.owner !== null && who.id !== null)
        return { check: a.owner };
      return { denied: true };
    }
    if (a.retiredAt !== null)
      return {
        account: a,
        already: true,
        cascade: cascadeOf(this.retireState()),
      };
    const now = Date.now();
    // What it held goes to its creator; a root's (an org's agent from before V2) to the person
    // retiring it; with no person to take it (the administrator token), nothing moves.
    const to: ChainLink | null =
      a.chain[0] ??
      (who.id !== null && by.type === "User"
        ? { id: who.id, login: by.login, type: "User" }
        : null);
    const state: RetireState = {
      by,
      to,
      started_at: now,
      phase: to !== null ? "children" : "done",
      after: "",
      children: 0,
      handed: 0,
      seen: 0,
      unreached: 0,
      full: 0,
      listed: false,
    };
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE tokens SET revoked_at = ? WHERE kind = 'p' AND revoked_at IS NULL",
        now,
      );
      this.sql.exec("DELETE FROM tokens WHERE kind = 's'");
      if (a.revokedAt === null)
        this.sql.exec("UPDATE account SET revoked_at = ?", now);
      this.sql.exec(
        "UPDATE account SET retired_at = ?, retire = ?",
        now,
        JSON.stringify(state),
      );
      this.accountEvent(a, "retired", by);
    });
    await retainBy(this.ctx.storage, "tokens", now + ENDED_TOKEN_KEEP_MS);
    if (state.phase !== "done") await alarmBy(this.ctx.storage, now + 100);
    await this.outbox.flush();
    return {
      account: this.info()!,
      already: false,
      cascade: cascadeOf(state),
      runnerJob: this.retireJob(a, by.login, now),
    };
  }

  /**
   * Retiring: its live session stops (the owner's list hears when the runner answers), and the
   * runner that holds its folder, the newest session's, gets a retire job. None if it never ran.
   */
  private retireJob(
    a: AccountInfo,
    by: string,
    now: number,
  ): RetireJob | undefined {
    if (a.owner === null) return undefined;
    const s = SessionsSql.live(this.sql) ?? SessionsSql.list(this.sql, 1)[0];
    if (s === undefined) return undefined;
    if (s.state !== "ended")
      SessionsSql.move(this.sql, s.id, "stopping", now, { by });
    return {
      runner: s.runner,
      owner: a.owner,
      session: s.id,
      jobAgent: this.jobAgent(a),
    };
  }

  /**
   * This agent moves up to a new creator `to` (V2-3: its creator retired), whose own chain is
   * `toChain`: its creator and chain are re-stored, and its own agents' chains follow on its alarm.
   * Its grant stays (it was within its old creator's, which was within `to`'s). False: no such agent.
   */
  async reparent(to: ChainLink, toChain: ChainLink[]): Promise<boolean> {
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return false;
    const chain = [to, ...toChain].slice(0, MAX_CHAIN);
    // A new creator: an orphaned agent (its creator left its org) isn't one any more.
    this.sql.exec(
      "UPDATE account SET creator_id = ?, creator_login = ?, chain = ?, rechain_after = '', stopped = NULL",
      to.id,
      to.login,
      JSON.stringify(chain),
    );
    // V2-2: its new creator's list has it, so a revoke there reaches it, and its old one's doesn't.
    const was = a.creator !== null && a.creator.id !== to.id ? a.creator : null;
    await Promise.all([
      accountStub(this.env, to).addChild(a.id, a.login),
      was !== null ? accountStub(this.env, was).dropChild(a.id) : null,
    ]);
    await alarmBy(this.ctx.storage, Date.now() + 100);
    return true;
  }

  /** One above this agent moved (V2-3): its chain is now `chain` (its creator first); its own agents' follow. */
  async restoreChain(chain: ChainLink[]): Promise<boolean> {
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return false;
    if (JSON.stringify(a.chain) === JSON.stringify(chain.slice(0, MAX_CHAIN)))
      return true;
    this.sql.exec(
      "UPDATE account SET chain = ?, rechain_after = ''",
      JSON.stringify(chain.slice(0, MAX_CHAIN)),
    );
    await alarmBy(this.ctx.storage, Date.now() + 100);
    return true;
  }

  /** One page of this agent's own agents' chains following its own (the alarm's): D1 1 + ≤ RETIRE_PAGE Account. */
  /** Where a chain re-stored goes on (accounts/rechain), or null when there's none. */
  private rechainAfter(): string | null {
    return (
      this.sql
        .exec<{ rechain_after: string | null }>(
          "SELECT rechain_after FROM account LIMIT 1",
        )
        .toArray()[0]?.rechain_after ?? null
    );
  }

  /** Whether an orphan job (accounts/retire.ts) waits. */
  private orphanJob(): boolean {
    return (
      this.sql.exec("SELECT 1 FROM orphan_jobs LIMIT 1").toArray().length > 0
    );
  }

  private async rechainWork(): Promise<void> {
    const after = this.rechainAfter();
    if (after === null) return;
    const a = this.info()!;
    const chain =
      this.sql
        .exec<{ chain: string | null }>("SELECT chain FROM account LIMIT 1")
        .toArray()[0]?.chain ?? null;
    try {
      const next = await rechainPage(this.env, a, after, (from) =>
        this.childPage(from),
      );
      // Only where the page began, under the chain it sent: a restart (reparent, restoreChain)
      // written during the page's calls stays, so its descendants follow the newer chain.
      this.sql.exec(
        "UPDATE account SET rechain_after = ? WHERE rechain_after = ? AND chain IS ?",
        next,
        after,
        chain,
      );
      if (next !== null) await alarmBy(this.ctx.storage, Date.now() + 1000);
    } catch (e) {
      // The alarm's pass backs off and tries the page again (src/retention.ts alone).
      throw new Error(`rechain ${a.login}: ${(e as Error).message}`, {
        cause: e,
      });
    }
  }

  /**
   * One page of a retirement (the alarm's): its children move up (V2-2's reparent), then its open
   * work is handed back, then its creator gets one notice. Fixed calls per alarm (accounts/retire.ts).
   */
  private async retireWork(): Promise<void> {
    const s = this.retireState();
    if (s === undefined || s.phase === "done") return;
    const a = this.info()!;
    const now = Date.now();
    try {
      if (
        s.phase === "children" &&
        s.after === "" &&
        a.owner !== null &&
        s.listed !== true
      ) {
        // Its owner's list shows it revoked (one call, once; the directory already does).
        await ownerStub(this.env, a.owner, a.ownerId).markAgent(a.login, true);
        s.listed = true;
      }
      if (s.phase === "children" && s.after === "" && s.budget !== true) {
        // V9: what it left unspent goes back up to its creator, an agent with a budget (one call,
        // once; a person's is unlimited, and holds nothing for it).
        const left = BudgetSql.retiring(this.sql, s.by.login, now);
        if (s.to !== null && s.to.type === "Bot" && left.budget !== null)
          await accountStub(this.env, s.to).budgetReturned(a.login, left);
        s.budget = true;
      }
      if (s.phase === "children") {
        const page = await moveChildren(this.env, a, s, (after) =>
          this.childPage(after),
        );
        // Moved up: they're `to`'s children now (each told it, in reparent), not this one's.
        if (page.logins.length > 0)
          this.sql.exec(
            "DELETE FROM children WHERE lower(login) IN (SELECT lower(value) FROM json_each(?))",
            JSON.stringify(page.logins),
          );
        s.children += page.moved;
        if (page.next === null) Object.assign(s, { phase: "work", after: 0 });
        else s.after = page.next;
      } else {
        // `to`'s grant and chain, once: each Repo DO resolves its reach from them.
        if (s.to !== null && s.toSubject === undefined) {
          const info = await accountStub(this.env, s.to).profile();
          if (info !== null) s.toSubject = subjectOf(info);
          else s.to = null; // its creator is gone: nobody to hand to
          this.sql.exec("UPDATE account SET retire = ?", JSON.stringify(s));
        }
        const page = await handPage(this.env, a, s);
        s.handed += page.handed;
        s.unreached += page.unreached;
        s.full += page.full;
        s.seen += page.seen;
        if (page.next === null) s.phase = "done";
        else s.after = page.next;
      }
    } catch (e) {
      // A DO or D1 that can't answer now: the alarm's pass backs off and tries the page again
      // (src/retention.ts alone).
      throw new Error(`retire ${a.login}: ${(e as Error).message}`, {
        cause: e,
      });
    }
    this.sql.exec("UPDATE account SET retire = ?", JSON.stringify(s));
    if (s.phase !== "done") {
      await alarmBy(this.ctx.storage, now + 1000);
      return;
    }
    if (s.to === null) return;
    try {
      await notifyAccount(
        this.env,
        [s.to.login],
        { title: retireNotice(a.login, s), url: `/${a.login}` },
        `agents:${a.login.toLowerCase()}:retired`,
      );
    } catch (e) {
      // A courtesy: the items' own events notified them already.
      console.error(`retire ${a.login}: notice: ${(e as Error).message}`);
    }
  }

  /** PATCH /user: the profile's name and bio. */
  setProfile(p: { name?: string; bio?: string }): AccountInfo | null {
    if (this.info() === undefined) return null;
    if (p.name !== undefined)
      this.sql.exec("UPDATE account SET name = ?", p.name);
    if (p.bio !== undefined) this.sql.exec("UPDATE account SET bio = ?", p.bio);
    return this.info() ?? null;
  }

  /** Where this account's events come from, with its tenant (DOs from before tenants get theirs here). */
  private identify(a: AccountInfo): void {
    const o = orgIdentity(this.sql);
    if (o === undefined || o.tenant === undefined || o.type === undefined)
      setOrgIdentity(this.sql, {
        id: a.id,
        login: a.login,
        tenant: o?.tenant ?? tenantOf(a),
        type: a.type,
      });
  }

  /** An `account` event about this account (inside the caller's transaction). */
  private accountEvent(a: AccountInfo, action: string, by: EventActor): void {
    this.identify(a);
    emit(this.sql, {
      type: "account",
      action,
      actor: by,
      payload: { account: { id: a.id, login: a.login, type: a.type } },
    });
  }

  // ---- plans (src/plans; nothing here runs unless PLANS is set) ----
  //
  // The account that pays is the one that owns repositories: a person or an org. An agent that
  // owns repositories pays through its owner: its DO forwards to the owner's (one call).

  /** The page that shows this (paying) account's plan. */
  private planPage(): string | undefined {
    const a = this.info();
    return a !== undefined
      ? planPage(a.login, a.type === "Organization")
      : undefined;
  }

  /** `r` with the page that shows this (paying) account's plan. */
  private paged<T extends Refusal | null>(r: T): T {
    const page = this.planPage();
    return r !== null && page !== undefined ? { ...r, page } : r;
  }

  /**
   * This account, when plans apply to it: PLANS is set, the account exists, and it isn't the
   * built-in acceptance org (the administrator's, which no plan limits).
   */
  private planned(): AccountInfo | undefined {
    if (!plansOn(this.env)) return undefined;
    const a = this.info();
    return a !== undefined && a.login.toLowerCase() !== ACCEPTANCE_ORG
      ? a
      : undefined;
  }

  /** The paying account's stub when this is an agent with an owner; undefined when this account pays. */
  private payer(): DurableObjectStub<Account> | undefined {
    const a = this.info();
    return a?.type === "Bot" && a.owner !== null
      ? ownerStub(this.env, a.owner, a.ownerId)
      : undefined;
  }

  /**
   * An account notice in the inbox of this account (a person) or its owners (an org): a plan's
   * warning, or billing's news. `event` is its stable id (a resend is one thread); `url` a path on
   * the host, the plan page when absent. One queue send.
   */
  async accountNotice(
    title: string,
    event: string,
    url?: string,
  ): Promise<void> {
    const a = this.info();
    if (a === undefined) return;
    const notice = { title, url: url ?? this.planPage() ?? "/" };
    if (a.type !== "Organization") {
      await this.sendNotice([a.login], notice, event);
      return;
    }
    // An org's owners, a page (NOTICE_RECIPIENTS) at a time: this call sends the first, and the
    // alarm the rest, one a turn (noticeWork), so every owner hears however many there are.
    const page = this.ownersAfter("");
    await this.sendNotice(page.logins, notice, event);
    if (page.more !== null) {
      this.sql.exec(
        "INSERT OR REPLACE INTO notice_pages (event, title, url, after) VALUES (?, ?, ?, ?)",
        event,
        notice.title,
        notice.url,
        page.more,
      );
      await alarmBy(this.ctx.storage, Date.now() + 1000);
    }
  }

  /** The org's owners after `after` (a lowercased login), a page; `more`: the page's last, if more follow. */
  private ownersAfter(after: string): {
    logins: string[];
    more: string | null;
  } {
    const rows = this.sql
      .exec<{ login: string; login_lc: string }>(
        "SELECT login, login_lc FROM members WHERE role = 'owner' AND login_lc > ? ORDER BY login_lc LIMIT ?",
        after,
        NOTICE_RECIPIENTS + 1,
      )
      .toArray();
    const page = rows.slice(0, NOTICE_RECIPIENTS);
    return {
      logins: page.map((r) => r.login),
      more:
        rows.length > NOTICE_RECIPIENTS
          ? (page.at(-1)?.login_lc ?? null)
          : null,
    };
  }

  private async sendNotice(
    to: string[],
    notice: { title: string; url: string },
    event: string,
  ): Promise<void> {
    try {
      await notifyAccount(this.env, to, notice, event);
    } catch (e) {
      // A notice is a courtesy: the warning also shows on every push and the plan page.
      console.error(`plans: notice ${event}: ${(e as Error).message}`);
    }
  }

  /** An org notice with owners left to tell (accountNotice). */
  private noticePage():
    | { event: string; title: string; url: string; after: string }
    | undefined {
    return this.sql
      .exec<{ event: string; title: string; url: string; after: string }>(
        "SELECT event, title, url, after FROM notice_pages ORDER BY event LIMIT 1",
      )
      .toArray()[0];
  }

  /** The next page of an org notice's owners (one sendBatch); re-arms while pages remain. */
  private async noticeWork(): Promise<void> {
    const n = this.noticePage();
    if (n === undefined) return;
    const page = this.ownersAfter(n.after);
    await this.sendNotice(page.logins, { title: n.title, url: n.url }, n.event);
    if (page.more !== null)
      this.sql.exec(
        "UPDATE notice_pages SET after = ? WHERE event = ?",
        page.more,
        n.event,
      );
    else this.sql.exec("DELETE FROM notice_pages WHERE event = ?", n.event);
    if (this.noticePage() !== undefined)
      await alarmBy(this.ctx.storage, Date.now() + 1000);
  }

  private async sendNotices(
    login: string,
    notices: readonly Notice[],
  ): Promise<void> {
    for (const n of notices)
      await this.accountNotice(
        n.title,
        `plans:${login.toLowerCase()}:${n.key}`,
      );
  }

  /**
   * The plan and this month's usage, for `viewer`: the account itself, an org's member, one of
   * its agents, or a site administrator (`admin`, who also sees the operator's engine minutes).
   * null when plans are off or the viewer may not see it.
   */
  async planUsage(viewer: string): Promise<UsageView | null> {
    const a = this.planned();
    if (a === undefined) return null;
    const v = viewer.toLowerCase();
    const p = this.payer();
    if (p !== undefined)
      return v === a.login.toLowerCase() || v === "admin"
        ? p.planUsage(v === "admin" ? "admin" : a.owner!)
        : null;
    const may =
      v === "admin" ||
      v === a.login.toLowerCase() ||
      this.sql.exec("SELECT 1 FROM members WHERE login_lc = ?", v).toArray()
        .length > 0 ||
      this.sql.exec("SELECT 1 FROM agents WHERE login_lc = ?", v).toArray()
        .length > 0;
    return may
      ? PlansOps.usageView(
          this.env,
          this.sql,
          a.login,
          this.agentCount(),
          Date.now(),
          v === "admin",
        )
      : null;
  }

  /** Set this account's plan (billing, administrators). */
  setPlan(change: PlanChange): PlanChangeResult {
    const a = this.planned();
    if (a === undefined) return { ok: false, error: "unknown plan" };
    return PlansOps.applyPlan(this.env, this.sql, a.login, change);
  }

  /** A push to repository `repo` (storage key) is starting: admit it (storage), record its engine time. null: plans off. */
  async admitPush(repo: string): Promise<PushAdmission | null> {
    const a = this.planned();
    if (a === undefined) return null;
    const p = this.payer();
    if (p !== undefined) return p.admitPush(repo);
    const r = PlansOps.admitPush(this.env, this.sql, a.login, repo, Date.now());
    if (!r.ok) return { ok: false, refusal: this.paged(r.refusal) };
    const page = this.planPage();
    return page !== undefined ? { ...r, page } : r;
  }

  /** Would a push be refused now? Records nothing (a push's discovery, git.ts infoRefs). */
  async pushCheck(): Promise<Refusal | null> {
    const a = this.planned();
    if (a === undefined) return null;
    const p = this.payer();
    if (p !== undefined) return p.pushCheck();
    return this.paged(PlansOps.pushCheck(this.env, this.sql, a.login));
  }

  /** The refusal for a pushed pack of `bytes` that didn't fit what admitPush left. */
  async pushTooLarge(bytes: number): Promise<Refusal | null> {
    const a = this.planned();
    if (a === undefined) return null;
    const p = this.payer();
    if (p !== undefined) return p.pushTooLarge(bytes);
    return this.paged(
      PlansOps.storageRefusal(this.env, this.sql, a.login, bytes),
    );
  }

  /** May an upload of `bytes` (release asset, CI artifact or cache entry) be stored? null when it may (or plans are off). */
  async storageRoom(bytes: number, use: StorageUse): Promise<Refusal | null> {
    const a = this.planned();
    if (a === undefined) return null;
    const p = this.payer();
    if (p !== undefined) return p.storageRoom(bytes, use);
    return this.paged(
      PlansOps.storageRoom(this.env, this.sql, a.login, bytes, use),
    );
  }

  /** May a CI dispatch start? null when it may (or plans are off). */
  async admitCompute(): Promise<Refusal | null> {
    const a = this.planned();
    if (a === undefined) return null;
    const p = this.payer();
    if (p !== undefined) return p.admitCompute();
    return this.paged(
      PlansOps.admitCompute(this.env, this.sql, a.login, Date.now()),
    );
  }

  /** CI minutes, each charge once by key; returns the account's warnings after them. */
  async chargeCompute(charges: ComputeCharge[]): Promise<Warning[]> {
    const a = this.planned();
    if (a === undefined) return [];
    const p = this.payer();
    if (p !== undefined) return p.chargeCompute(charges);
    const now = Date.now();
    const { notices } = PlansOps.chargeCompute(
      this.env,
      this.sql,
      a.login,
      charges,
      now,
    );
    await this.sendNotices(a.login, notices);
    return PlansOps.warningsOf(this.env, this.sql, a.login, now);
  }

  /**
   * Repository `repo` (storage key; `name` its owner/name) holds `bytes` of live packs as of its
   * report `seq`. Returns the account's warnings after it (the repository shows them to its admins).
   */
  async setRepoStorage(
    repo: string,
    name: string,
    bytes: number,
    seq: number,
  ): Promise<Warning[]> {
    const a = this.planned();
    if (a === undefined) return [];
    const p = this.payer();
    if (p !== undefined) return p.setRepoStorage(repo, name, bytes, seq);
    const now = Date.now();
    const { notices } = PlansOps.setRepoStorage(
      this.env,
      this.sql,
      a.login,
      repo,
      name,
      bytes,
      seq,
      now,
    );
    await this.sendNotices(a.login, notices);
    return PlansOps.warningsOf(this.env, this.sql, a.login, now);
  }

  /** The most repositories this account's plan allows, with the refusal to give at it; null: no limit. */
  async repoLimit(): Promise<{ max: number; refusal: Refusal } | null> {
    const a = this.planned();
    if (a === undefined) return null;
    const p = this.payer();
    if (p !== undefined) return p.repoLimit();
    const max = PlansOps.limitOf(this.env, this.sql, a.login, "repositories");
    return max === undefined
      ? null
      : {
          max,
          refusal: this.paged(
            PlansOps.countRefusal(
              this.env,
              this.sql,
              a.login,
              "repositories",
              max,
            ),
          ),
        };
  }

  // ---- an owner's agents ----

  /** Whether this owner has an agent called `name` (its owned login's second part), revoked or not. */
  private agentNamed(name: string): boolean {
    const me = this.info()?.login;
    return (
      me !== undefined &&
      this.sql
        .exec(
          "SELECT 1 FROM agents WHERE login_lc = ?",
          scopedLogin(me, name).toLowerCase(),
        )
        .toArray().length > 0
    );
  }

  /**
   * Reserve a place in this owner's list for a new agent, before the agent is made; false when
   * the list is full (MAX_AGENTS). The caller removes it again if making the agent fails.
   */
  addAgent(login: string): "ok" | "full" | "exists" | "team" | Refusal {
    const lc = login.toLowerCase();
    if (
      this.sql.exec("SELECT 1 FROM agents WHERE login_lc = ?", lc).toArray()
        .length > 0
    )
      return "exists";
    // An org's teams and agents share one set of names (`@acme/x` reaches either).
    const name = scopedParts(login)?.name.toLowerCase();
    if (
      name !== undefined &&
      this.sql.exec("SELECT 1 FROM teams WHERE slug = ?", name).toArray()
        .length > 0
    )
      return "team";
    if (this.agentCount() >= MAX_AGENTS) return "full";
    // Plans (src/plans): the owner's plan may allow fewer.
    const planMax =
      this.planned() !== undefined
        ? PlansOps.limitOf(this.env, this.sql, this.info()!.login, "agents")
        : undefined;
    if (planMax !== undefined && this.agentCount() >= planMax)
      return this.paged(
        PlansOps.countRefusal(
          this.env,
          this.sql,
          this.info()!.login,
          "agents",
          this.agentCount(),
        ),
      );
    this.sql.exec(
      "INSERT INTO agents (login_lc, login, created_at) VALUES (?, ?, ?)",
      lc,
      login,
      Date.now(),
    );
    this.sql.exec("UPDATE counters SET v = v + 1 WHERE k = 'agents'");
    return "ok";
  }

  /** How many agents this owner has (kept, one row read). */
  agentCount(): number {
    return (
      this.sql
        .exec<{ v: number }>("SELECT v FROM counters WHERE k = 'agents'")
        .toArray()[0]?.v ?? 0
    );
  }

  /** Fill in a reserved agent's id and name once it is made. */
  async agentMade(
    login: string,
    id: number,
    name: string,
    creator: string | null = null,
    budget: BudgetSql.State | null = null,
  ): Promise<void> {
    this.sql.exec(
      "UPDATE agents SET id = ?, name = ?, creator_login = ?, budget = ? WHERE login_lc = ?",
      id,
      name,
      creator,
      budget === null ? null : JSON.stringify(budget),
      login.toLowerCase(),
    );
    if (creator === null) return;
    // V2-2: its creator's children list, for a revoke's cascade: this one's own when the owner
    // made it, else the creator's (an agent, or an org's member), told from here so the request
    // that made it makes no further call.
    if (creator.toLowerCase() === this.info()?.login.toLowerCase())
      await this.addChild(id, login);
    else await accountStubByLogin(this.env, creator).addChild(id, login);
  }

  dropAgent(login: string): void {
    if (
      this.sql.exec(
        "DELETE FROM agents WHERE login_lc = ?",
        login.toLowerCase(),
      ).rowsWritten > 0
    )
      this.sql.exec("UPDATE counters SET v = v - 1 WHERE k = 'agents'");
  }

  /** Agents of this owner's that moved up to a new creator (V2-3): their list rows name it. */
  setAgentsCreator(logins: string[], creator: string): void {
    this.sql.exec(
      "UPDATE agents SET creator_login = ? WHERE login_lc IN (SELECT value FROM json_each(?))",
      creator,
      JSON.stringify(logins.map((l) => l.toLowerCase())),
    );
  }

  /** Mark an agent in this owner's list revoked or not; false if it isn't this owner's. */
  markAgent(login: string, revoked: boolean): boolean {
    return (
      this.sql.exec(
        "UPDATE agents SET revoked = ? WHERE login_lc = ?",
        revoked ? 1 : 0,
        login.toLowerCase(),
      ).rowsWritten > 0
    );
  }

  ownsAgent(login: string): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM agents WHERE login_lc = ?", login.toLowerCase())
        .toArray().length > 0
    );
  }

  /**
   * One page of agents by login, after `after` (the Link header's cursor: a primary-key seek), or
   * `offset` rows in (GitHub's `page=`). At most 101 rows cross the call either way.
   */
  /** `agents()` and how many there are (with `creator`, how many it made), in one call: "128 agents". */
  agentsPage(
    after: string,
    limit: number,
    offset = 0,
    creator?: string,
  ): { rows: OwnedAgent[]; total: number } {
    return {
      rows: this.agents(after, limit, offset, creator),
      total: (creator === undefined
        ? this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM agents")
        : this.sql.exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM agents WHERE lower(creator_login) = ? AND creator_login IS NOT NULL",
            creator.toLowerCase(),
          )
      ).one().n,
    };
  }

  agents(
    after: string,
    limit: number,
    offset = 0,
    /** Only the agents this agent made (its list of them: GET /user/agents as an agent). */
    creator?: string,
  ): OwnedAgent[] {
    return this.sql
      .exec<{
        login: string;
        id: number;
        name: string;
        created_at: number;
        revoked: number;
        creator_login: string | null;
        session_state: string | null;
        session_since: number | null;
        usage: string | null;
        activity: string | null;
        activity_since: number | null;
        budget: string | null;
      }>(
        creator === undefined
          ? "SELECT login, id, name, created_at, revoked, creator_login, session_state, session_since, usage, activity, activity_since, budget FROM agents WHERE login_lc > ? ORDER BY login_lc LIMIT ? OFFSET ?"
          : "SELECT login, id, name, created_at, revoked, creator_login, session_state, session_since, usage, activity, activity_since, budget FROM agents WHERE lower(creator_login) = ? AND creator_login IS NOT NULL AND login_lc > ? ORDER BY lower(creator_login), login_lc LIMIT ? OFFSET ?",
        ...(creator === undefined ? [] : [creator.toLowerCase()]),
        after.toLowerCase(),
        Math.max(1, Math.min(limit, 101)),
        Math.max(0, Math.min(offset, MAX_AGENTS)),
      )
      .toArray()
      .map((r) => ({
        login: r.login,
        id: r.id,
        name: r.name,
        createdAt: r.created_at,
        revoked: r.revoked !== 0,
        creator: r.creator_login ?? null,
        session: {
          state: r.session_state ?? "none",
          since: r.session_since,
        },
        usage: UsageSql.listedOf(r),
        budget: BudgetSql.listedOf(r),
      }));
  }

  // ---- organizations ----

  /** For authorize(): this account as a repository owner, seen by `login` (null: anonymous). */
  /**
   * The caller's standing here, and with `chain` (V2: an agent's ancestors, ≤ MAX_CHAIN) each
   * ancestor's membership, in the same call: what authorize() caps an agent's role by.
   */
  ownerView(login: string | null, chain: string[] = []): OwnerView | null {
    const a = this.info();
    if (a === undefined) return null;
    const view: OwnerView = {
      type: a.type,
      login: a.login,
      id: a.id,
      baseRole: a.baseRole,
      botOwner: a.type === "Bot" ? a.owner : null,
      membership: login !== null ? this.membershipOf(a, login) : null,
    };
    if (chain.length > 0)
      view.chain = Object.fromEntries(
        chain
          .slice(0, MAX_CHAIN)
          .map((l) => [l.toLowerCase(), this.membershipOf(a, l)]),
      );
    return view;
  }

  /**
   * A page of this org's team memberships, ordered by (team id, login), after `after`: what a
   * Tenant's resync sets its copy to (tenant.ts resyncTeams). `seq` is the org's last event seq when
   * read, so the Tenant applies the page as of then: an event before it changes nothing, one after
   * it wins. `done` when the page reaches the end. Local SQL only.
   */
  teamPage(
    after: [number, string] | null,
    limit: number,
  ): { seq: number; rows: { tid: number; login: string }[]; done: boolean } {
    const n = Math.max(1, Math.min(limit, TEAM_PAGE_MAX));
    const [t, l] = after ?? [-1, ""];
    // The rest of the cursor's team, then the teams after it: each in the order an index has
    // (teams_tid, then team_members' (slug, login_lc) key), so a page reads about n rows.
    const rows = this.sql
      .exec<{ tid: number; login: string }>(
        `SELECT * FROM (SELECT t.tid, m.login_lc AS login FROM teams t JOIN team_members m ON m.slug = t.slug
                         WHERE t.tid = ?1 AND m.login_lc > ?2 ORDER BY m.login_lc LIMIT ?3)
         UNION ALL
         SELECT * FROM (SELECT t.tid, m.login_lc AS login FROM teams t JOIN team_members m ON m.slug = t.slug
                         WHERE t.tid > ?1 ORDER BY t.tid, m.login_lc LIMIT ?3)
         LIMIT ?3`,
        t,
        l,
        n + 1,
      )
      .toArray();
    return {
      seq: lastSeq(this.sql),
      rows: rows.slice(0, n),
      done: rows.length <= n,
    };
  }

  /**
   * A page of this org's members, by login, after `after`, with their role as the index keeps it
   * ("admin" for an owner), and the org's base role ("none", or the role): what a Tenant's resync
   * sets its copy to (tenant.ts resyncMembers), as of `seq`, the org's last event seq. Local SQL.
   */
  memberPage(
    after: string,
    limit: number,
  ): {
    seq: number;
    base: string;
    rows: { login: string; role: "admin" | "member" }[];
    done: boolean;
  } {
    const n = Math.max(1, Math.min(limit, TEAM_PAGE_MAX));
    const rows = this.sql
      .exec<{ login: string; role: "member" | "owner" }>(
        "SELECT login_lc AS login, role FROM members WHERE login_lc > ? ORDER BY login_lc LIMIT ?",
        after,
        n + 1,
      )
      .toArray();
    const base =
      this.sql
        .exec<{ b: string | null }>(
          "SELECT base_role AS b FROM account LIMIT 1",
        )
        .toArray()[0]?.b ?? null;
    return {
      seq: lastSeq(this.sql),
      base: base ?? "none",
      rows: rows
        .slice(0, n)
        .map((r) => ({ login: r.login, role: ghRole(r.role) })),
      done: rows.length <= n,
    };
  }

  private membershipOf(a: AccountInfo, login: string): OwnerView["membership"] {
    if (a.type !== "Organization") return null;
    const lc = login.toLowerCase();
    const m = this.sql
      .exec<{ role: "member" | "owner" }>(
        "SELECT role FROM members WHERE login_lc = ?",
        lc,
      )
      .toArray()[0];
    if (m === undefined) return null;
    // By team id (can() matches grants by id, not slug).
    const rows = this.sql
      .exec<{ tid: number; slug: string }>(
        "SELECT t.tid, t.slug FROM team_members m JOIN teams t ON t.slug = m.slug WHERE m.login_lc = ? ORDER BY t.tid",
        lc,
      )
      .toArray();
    return {
      role: m.role,
      teams: rows.map((t) => String(t.tid)),
      slugs: rows.map((t) => t.slug),
    };
  }

  private org(): AccountInfo {
    const a = this.info();
    if (a === undefined || a.type !== "Organization")
      throw new Error("not an organization");
    return a;
  }

  /**
   * An org change and its events, in one transaction; then the outbox (one sendBatch). `fn`
   * returns its result and the events it made, so nothing is emitted when nothing changed.
   */
  private async change<T>(
    by: EventActor,
    fn: (org: AccountInfo) => {
      out: T;
      events: {
        type: string;
        action: string;
        payload: Record<string, unknown>;
      }[];
    },
  ): Promise<T> {
    return (await this.changeAt(by, fn)).out;
  }

  /** change, with the seq of each event it appended, in order. */
  private async changeAt<T>(
    by: EventActor,
    fn: (org: AccountInfo) => {
      out: T;
      events: {
        type: string;
        action: string;
        payload: Record<string, unknown>;
      }[];
    },
  ): Promise<{ out: T; seqs: number[] }> {
    const done = this.ctx.storage.transactionSync(() => {
      const org = this.org();
      const r = fn(org);
      if (r.events.length > 0) this.identify(org);
      const seqs = r.events.map((e) =>
        emit(this.sql, {
          type: e.type,
          action: e.action,
          actor: by,
          payload: e.payload,
        }),
      );
      return { out: r.out, seqs };
    });
    await this.outbox.flush();
    // V2-2: a member who left or came back has agents to mark or clear, on the alarm.
    if (this.sql.exec("SELECT 1 FROM orphan_jobs LIMIT 1").toArray().length > 0)
      await alarmBy(this.ctx.storage, Date.now() + 50);
    return done;
  }

  /**
   * Retries what the outbox couldn't send (it sets the alarm), deletes sent events past 7 days
   * and tokens 90 days after they ended (a page of each, docs/selfhost/retention.md), and fills a Bot's owner id and type when
   * it was made before ids were kept: one directory lookup, once per account, never on a request.
   */
  override async alarm(): Promise<void> {
    // Each pass stands alone (src/retention.ts alone and retain): one that throws is logged, the
    // rest still run, and it is tried again backing off from a minute to an hour while it keeps
    // failing. A subrequest budget overrun propagates.
    const st = this.ctx.storage;
    await alone(st, "owner", Date.now(), () => this.backfillOwner());
    // One page of paged work per alarm (≤ 12 subrequests; CEILINGS.Account), the first that has
    // any: a revocation's cascade, the V2 walk, an orphan job, then a retirement (which waits for
    // the walk) or else a chain re-stored.
    const settled = this.needsOwner() === undefined;
    const works: {
      name: string;
      pending: () => boolean;
      run: () => Promise<void>;
    }[] = [
      {
        name: "cascade",
        pending: () => this.cascadeState() !== undefined,
        run: () => this.cascadeWork(),
      },
      {
        name: "tree",
        pending: () => this.treeWork() !== undefined,
        run: () => this.backfillTree(),
      },
      {
        name: "orphans",
        pending: () => this.orphanJob(),
        run: () => this.orphanWork(),
      },
      {
        name: "retire",
        pending: () => {
          const s = this.retireState();
          return settled && s !== undefined && s.phase !== "done";
        },
        run: () => this.retireWork(),
      },
      {
        name: "rechain",
        pending: () => settled && this.rechainAfter() !== null,
        run: () => this.rechainWork(),
      },
      // An org notice's next page of owners (1 sendBatch).
      {
        name: "notices",
        pending: () => this.noticePage() !== undefined,
        run: () => this.noticeWork(),
      },
      // Transcripts' small parts merged (≤ 9: MERGE_PARTS gets and one put).
      {
        name: "transcripts-merge",
        pending: () => TranscriptsSql.mergeDue(this.sql),
        run: () => this.mergeTranscript(),
      },
    ];
    // The first that has work and isn't backing off after a failure: one that keeps failing holds
    // back none of the others.
    const work = works.find(
      (w) => w.pending() && !backingOff(this.sql, w.name, Date.now()),
    );
    if (work !== undefined) {
      const ok = await alone(st, work.name, Date.now(), () => work.run());
      // Work with pages left re-arms for its next page itself; once it's done or backing off,
      // what waited gets the next alarm.
      if (
        (!ok || !work.pending()) &&
        works.some(
          (w) => w.pending() && !backingOff(this.sql, w.name, Date.now()),
        )
      )
        await alarmBy(st, Date.now() + 1000);
    }
    await alone(st, "flush", Date.now(), () => this.outbox.flush());
    const now = Date.now();
    await this.outbox.prune(now);
    await retain(this.ctx.storage, "tokens", now, (t) =>
      pruneEndedTokens(this.sql, t),
    );
    await retain(this.ctx.storage, "transcripts-age", now, async (t) => {
      const login = this.info()?.login;
      if (login === undefined) return undefined;
      const r = TranscriptsSql.expire(this.sql, login, t);
      if (r.dropped)
        await retainBy(
          this.ctx.storage,
          "transcripts",
          t + TranscriptsSql.GONE_GRACE_MS,
        );
      return r.next;
    });
    await retain(this.ctx.storage, "transcripts", now, (t) =>
      TranscriptsSql.dropGone(this.sql, this.env.packs, t),
    );
    await alone(st, "size", now, () =>
      warnIfLarge(
        this.ctx.storage,
        `Account DO ${this.info()?.login ?? this.ctx.id.toString()}`,
        now,
      ),
    );
    // The actor queue (accounts/queue): aspects' serialized work, a bounded batch per alarm. It
    // exists only with billing on; queued work waits while billing is switched off.
    if (BillingStripe.stripeConfig(this.env) !== undefined)
      await alone(st, "queue", Date.now(), () =>
        QueueOps.drain(
          { sql: this.sql, storage: this.ctx.storage },
          (message, row) =>
            AccountActor.receive(
              { billing: () => this.billingAccess() },
              message,
              row,
            ),
        ),
      );
  }

  /** A Bot with an owner login and no owner id (made before provenance) or type (before v0.3.1). */
  private needsOwner(): string | undefined {
    const r = this.sql
      .exec<{
        owner: string | null;
        owner_id: number | null;
        owner_type: string | null;
      }>(
        "SELECT owner, owner_id, owner_type FROM account WHERE type = 'Bot' LIMIT 1",
      )
      .toArray()[0];
    // An owner since deleted was looked for once (owner_type ''): settled, with no id to find, so
    // neither a lookup on every alarm nor a retirement or re-chain held back for good.
    return r !== undefined &&
      r.owner !== null &&
      (r.owner_type === null || (r.owner_id === null && r.owner_type !== ""))
      ? r.owner
      : undefined;
  }

  /**
   * V2 (agents-tree.md): a person's agent from before V2 is a root with no chain; it gets its
   * owner as creator and chain (no call: the owner's id is here), then 'walking'. An org's agent
   * from before stays a root. 'walking' or this: the alarm has V2 work.
   */
  private treeWork(): "fill" | "walk" | undefined {
    const r = this.sql
      .exec<{
        owner: string | null;
        owner_id: number | null;
        owner_type: string | null;
        chain: string | null;
        narrow_state: string | null;
      }>(
        "SELECT owner, owner_id, owner_type, chain, narrow_state FROM account WHERE type = 'Bot' LIMIT 1",
      )
      .toArray()[0];
    if (r === undefined) return undefined;
    if (r.narrow_state === "walking") return "walk";
    return r.narrow_state === null &&
      r.chain === null &&
      r.owner !== null &&
      r.owner_id !== null &&
      r.owner_type === "User"
      ? "fill"
      : undefined;
  }

  /** The fill, then a page of the narrowing walk per alarm (≤ NARROW_PAGE Repo calls), then one notice to the person. */
  private async backfillTree(): Promise<void> {
    let work = this.treeWork();
    if (work === undefined) return;
    if (work === "fill") {
      const a = this.info()!;
      const chain: ChainLink[] = [
        { id: a.ownerId!, login: a.owner!, type: "User" },
      ];
      this.sql.exec(
        "UPDATE account SET creator_id = ?, creator_login = ?, chain = ?, narrow_state = 'walking', narrow_after = '' WHERE chain IS NULL",
        a.ownerId,
        a.owner,
        JSON.stringify(chain),
      );
      work = "walk";
    }
    const a = this.info()!;
    const after =
      this.sql
        .exec<{ narrow_after: string | null }>(
          "SELECT narrow_after FROM account",
        )
        .one().narrow_after ?? "";
    let page: Awaited<ReturnType<typeof narrowPage>>;
    try {
      page = await narrowPage(
        this.env,
        {
          id: a.id,
          login: a.login,
          owner: a.owner,
          ownerId: a.ownerId,
          ownerType: a.ownerType,
          chain: a.chain,
        },
        after,
      );
    } catch (e) {
      // A Repo DO that can't answer now: the alarm's pass backs off and tries this page again
      // (src/retention.ts alone).
      throw new Error(`narrow ${a.login}: ${(e as Error).message}`, {
        cause: e,
      });
    }
    const now = Date.now();
    for (const r of page.rows)
      this.sql.exec(
        "INSERT OR REPLACE INTO narrowed (repo, was, now, by_login, at) VALUES (?, ?, ?, ?, ?)",
        r.repo,
        r.was,
        r.now,
        r.by,
        now,
      );
    if (page.next !== null) {
      this.sql.exec("UPDATE account SET narrow_after = ?", page.next);
      await alarmBy(this.ctx.storage, now + 1000);
      return;
    }
    this.sql.exec(
      "UPDATE account SET narrow_state = 'done', narrow_after = NULL",
    );
    const total = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM narrowed")
      .one().n;
    if (total === 0) return;
    const rows = this.sql
      .exec<{ repo: string; was: Role; now: Role | null }>(
        "SELECT repo, was, now FROM narrowed ORDER BY repo LIMIT 3",
      )
      .toArray();
    // Rows were narrowed, so the walk had a chain (narrowPage answers none without one).
    const person = a.chain.at(-1)?.login;
    if (person === undefined)
      throw new Error(`narrow ${a.login}: narrowed rows but no chain`);
    try {
      await notifyAccount(
        this.env,
        [person],
        {
          title: narrowNotice(a.login, person, rows, total),
          url: agentPage(a.login),
        },
        `agents:${a.login.toLowerCase()}:narrowed`,
      );
    } catch (e) {
      // A courtesy: the agent's page and the Access page say the same.
      console.error(`narrow ${a.login}: notice: ${(e as Error).message}`);
    }
  }

  private async backfillOwner(): Promise<void> {
    const owner = this.needsOwner();
    if (owner === undefined) return;
    const [o] = await lookupAccounts(this.env, [owner]);
    if (o !== undefined)
      this.sql.exec(
        "UPDATE account SET owner_id = COALESCE(owner_id, ?), owner_type = COALESCE(owner_type, ?)",
        o.id,
        o.type,
      );
    // An owner since deleted has no type to find: '' records that the type was looked for, so a
    // missing type alone doesn't bring this lookup back on every start (a missing id still does,
    // as before).
    else
      this.sql.exec(
        "UPDATE account SET owner_type = '' WHERE owner_type IS NULL",
      );
  }

  setBaseRole(role: Role | null, by: EventActor): Promise<void> {
    return this.change(by, (org) => {
      this.sql.exec("UPDATE account SET base_role = ?", role);
      const was = org.baseRole ?? "none";
      const now = role ?? "none";
      return {
        out: undefined,
        events:
          was === now
            ? []
            : [
                {
                  type: "organization",
                  action: "edited",
                  payload: {
                    default_repository_permission: now,
                    changes: { default_repository_permission: { from: was } },
                  },
                },
              ],
      };
    });
  }

  /** Upsert members; the events for those added or whose role changed. */
  private upsertMembers(list: { login: string; role: "member" | "owner" }[]) {
    const events = [];
    for (const m of list) {
      const lc = m.login.toLowerCase();
      const was = this.sql
        .exec<{ role: string }>(
          "SELECT role FROM members WHERE login_lc = ?",
          lc,
        )
        .toArray()[0]?.role;
      this.sql.exec(
        "INSERT OR REPLACE INTO members (login_lc, login, role) VALUES (?, ?, ?)",
        lc,
        m.login,
        m.role,
      );
      if (was === undefined) this.memberBack(m.login);
      if (was !== m.role)
        events.push({
          type: "organization",
          action: "member_added",
          payload: {
            membership: {
              user: { login: m.login },
              role: ghRole(m.role),
              state: "active",
            },
          },
        });
    }
    return events;
  }

  /** `restore`: an administrator's restore of a backup (PUT /api/admin/orgs/:org/members/:login); its event says so. */
  setMember(
    login: string,
    role: "member" | "owner",
    by: EventActor,
    restore = false,
  ): Promise<void> {
    return this.change(by, () => {
      const events = this.upsertMembers([{ login, role }]);
      return {
        out: undefined,
        events: restore
          ? events.map((e) => ({
              ...e,
              payload: { ...e.payload, restore: true },
            }))
          : events,
      };
    });
  }

  /** Several at once (org creation): one call however many. */
  setMembers(
    list: { login: string; role: "member" | "owner" }[],
    by: EventActor,
  ): Promise<void> {
    return this.change(by, () => ({
      out: undefined,
      events: this.upsertMembers(list.slice(0, 100)),
    }));
  }

  /**
   * Remove a member and their team memberships (the index drops those on member_removed). The
   * org's agents they made are marked stopped, and its owners hear once, on this DO's alarm (V2-2).
   */
  /**
   * Remove `login` from the org: the seq of its `member_removed` event (accounts/orgs.ts hands it
   * to hideRemoved, which applies it to their home's index at once), or null when they weren't a
   * member.
   */
  async removeMember(login: string, by: EventActor): Promise<number | null> {
    const { out: removed, seqs } = await this.changeAt(by, () => {
      const lc = login.toLowerCase();
      const m = this.sql
        .exec<{ login: string; role: "member" | "owner" }>(
          "SELECT login, role FROM members WHERE login_lc = ?",
          lc,
        )
        .toArray()[0];
      this.sql.exec("DELETE FROM team_members WHERE login_lc = ?", lc);
      this.sql.exec("DELETE FROM members WHERE login_lc = ?", lc);
      if (m !== undefined)
        this.sql.exec(
          "INSERT OR REPLACE INTO orphan_jobs (member_lc, member, kind, after) VALUES (?, ?, 'left', '')",
          lc,
          m.login,
        );
      return {
        out: m !== undefined,
        events:
          m !== undefined
            ? [
                {
                  type: "organization",
                  action: "member_removed",
                  payload: {
                    membership: {
                      user: { login: m.login },
                      role: ghRole(m.role),
                      state: "active",
                    },
                  },
                },
              ]
            : [],
      };
    });
    return removed ? (seqs[0] ?? null) : null;
  }

  /** A member came back: their agents marked stopped here are cleared, on the alarm (V2-2). */
  private memberBack(login: string): boolean {
    const lc = login.toLowerCase();
    this.sql.exec(
      "DELETE FROM orphan_jobs WHERE member_lc = ? AND kind = 'left'",
      lc,
    );
    if (
      this.sql
        .exec("SELECT 1 FROM orphaned WHERE member_lc = ? LIMIT 1", lc)
        .toArray().length === 0
    )
      return false;
    this.sql.exec(
      "INSERT OR REPLACE INTO orphan_jobs (member_lc, member, kind, after) VALUES (?, ?, 'back', '')",
      lc,
      login,
    );
    return true;
  }

  /**
   * One page of an orphan job (V2-2): 'left' asks the member's DO for a page of its agents and
   * marks those this org owns (≤ RETIRE_PAGE + 1 calls); at the end, one notice to the org's owners
   * listing them. 'back' clears a page of those marked (≤ RETIRE_PAGE calls).
   */
  private async orphanWork(): Promise<void> {
    const j = this.sql
      .exec<{
        member_lc: string;
        member: string;
        kind: "left" | "back";
        after: string;
      }>("SELECT member_lc, member, kind, after FROM orphan_jobs LIMIT 1")
      .toArray()[0];
    if (j === undefined) return;
    const org = this.info()!.login;
    const stub = (l: string) => accountStubByLogin(this.env, l);
    try {
      if (j.kind === "back") {
        const rows = this.sql
          .exec<{ agent: string }>(
            "SELECT agent FROM orphaned WHERE member_lc = ? ORDER BY agent LIMIT ?",
            j.member_lc,
            RETIRE_PAGE,
          )
          .toArray();
        await Promise.all(
          rows.map((r) => stub(r.agent).creatorBack(org, j.member)),
        );
        for (const r of rows)
          this.sql.exec(
            "DELETE FROM orphaned WHERE member_lc = ? AND agent = ?",
            j.member_lc,
            r.agent,
          );
        if (rows.length < RETIRE_PAGE)
          this.sql.exec(
            "DELETE FROM orphan_jobs WHERE member_lc = ?",
            j.member_lc,
          );
      } else {
        const page = await stub(j.member).children(j.after);
        if (page !== null) {
          const marked = await Promise.all(
            page.logins.map((l) => stub(l).creatorLeft(org, j.member)),
          );
          page.logins.forEach(
            (l, i) =>
              marked[i] === true &&
              this.sql.exec(
                "INSERT OR IGNORE INTO orphaned (member_lc, agent) VALUES (?, ?)",
                j.member_lc,
                l,
              ),
          );
          if (page.next !== null)
            this.sql.exec(
              "UPDATE orphan_jobs SET after = ? WHERE member_lc = ?",
              page.next,
              j.member_lc,
            );
          else {
            this.sql.exec(
              "DELETE FROM orphan_jobs WHERE member_lc = ?",
              j.member_lc,
            );
            await this.orphanNotice(j.member_lc, j.member);
          }
        }
      }
    } catch (e) {
      console.error(`orphans ${org} ${j.member}: ${(e as Error).message}`);
    }
    if (this.sql.exec("SELECT 1 FROM orphan_jobs LIMIT 1").toArray().length > 0)
      await alarmBy(this.ctx.storage, Date.now() + 1000);
  }

  /** One notice to the org's owners: the agents `member` made for it that stopped when they left. */
  private async orphanNotice(memberLc: string, member: string): Promise<void> {
    const n = this.sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM orphaned WHERE member_lc = ?",
        memberLc,
      )
      .one().n;
    if (n === 0) return;
    const org = this.info()!.login;
    const shown = this.sql
      .exec<{ agent: string }>(
        "SELECT agent FROM orphaned WHERE member_lc = ? ORDER BY agent LIMIT 5",
        memberLc,
      )
      .toArray()
      .map((r) => r.agent);
    const more = n > shown.length ? ` and ${n - shown.length} more` : "";
    const title = `${member} left ${org}: ${n === 1 ? "an agent" : `${n} agents`} they made for ${org} stopped (${shown.join(", ")}${more}). An org owner can adopt ${n === 1 ? "it" : "them"}.`;
    await this.accountNotice(
      title,
      `orphans:${org.toLowerCase()}:${memberLc}`,
      `/${shown[0]}`,
    );
  }

  private team(
    slug: string,
  ): { id: number; slug: string; name: string } | undefined {
    return this.sql
      .exec<{ id: number; slug: string; name: string }>(
        "SELECT tid AS id, slug, name FROM teams WHERE slug = ?",
        slug,
      )
      .toArray()[0];
  }

  private nextTeamId(): number {
    return this.sql
      .exec<{ v: number }>(
        "INSERT INTO counters (k, v) VALUES ('next_team', 1) ON CONFLICT (k) DO UPDATE SET v = v + 1 RETURNING v",
      )
      .one().v;
  }

  /** Members by login, `after` one; only those with `role` when it's given (filtered in the read). */
  members(
    after: string,
    limit: number,
    role?: "member" | "owner",
  ): { login: string; role: "member" | "owner" }[] {
    this.org();
    return this.sql
      .exec<{ login: string; role: "member" | "owner" }>(
        "SELECT login, role FROM members WHERE login_lc > ? AND (? IS NULL OR role = ?) ORDER BY login_lc LIMIT ?",
        after.toLowerCase(),
        role ?? null,
        role ?? null,
        limit,
      )
      .toArray();
  }

  /**
   * Make a team; "taken" when one has the slug, "agent" when this org's agent has the name (teams
   * and agents share one set of names, `@org/x` reaching either).
   */
  createTeam(
    slug: string,
    name: string,
    by: EventActor,
  ): Promise<"made" | "taken" | "agent"> {
    return this.change(by, () => {
      if (this.agentNamed(slug)) return { out: "agent" as const, events: [] };
      const made =
        this.team(slug) === undefined &&
        this.sql.exec(
          "INSERT INTO teams (slug, name, created_at, tid) VALUES (?, ?, ?, ?)",
          slug,
          name,
          Date.now(),
          this.nextTeamId(),
        ).rowsWritten > 0;
      return {
        out: made ? ("made" as const) : ("taken" as const),
        events: made
          ? [
              {
                type: "team",
                action: "created",
                payload: { team: this.team(slug) },
              },
            ]
          : [],
      };
    });
  }

  /** Delete a team: its members and repository list go too (the index drops both on team deleted). */
  deleteTeam(slug: string, by: EventActor): Promise<boolean> {
    return this.change(by, () => {
      const t = this.team(slug);
      this.sql.exec("DELETE FROM team_members WHERE slug = ?", slug);
      // The Repo DOs keep their team_grants rows for the slug; they grant nothing without the team
      // (roleOf reads team membership from here), and a new team of that name starts with none.
      this.sql.exec("DELETE FROM team_repos WHERE slug = ?", slug);
      this.sql.exec("DELETE FROM teams WHERE slug = ?", slug);
      return {
        out: t !== undefined,
        events:
          t !== undefined
            ? [{ type: "team", action: "deleted", payload: { team: t } }]
            : [],
      };
    });
  }

  /**
   * A page of the org's teams, by slug: `limit` after the slug `after` ("" from the first),
   * skipping `offset`. Callers ask one past the page to learn whether there's more.
   */
  teams(after: string, limit: number, offset = 0): Team[] {
    this.org();
    return this.sql
      .exec<Team>(
        `SELECT ${TEAM_COLUMNS} FROM teams t WHERE t.slug > ? ORDER BY t.slug LIMIT ? OFFSET ?`,
        after,
        limit,
        offset,
      )
      .toArray();
  }

  /** `teams()` and how many teams the org has, in one call: a page that can say "12 teams". */
  teamsPage(
    after: string,
    limit: number,
    offset = 0,
  ): { rows: Team[]; total: number } {
    return {
      rows: this.teams(after, limit, offset),
      total: this.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM teams")
        .one().n,
    };
  }

  /** Those of `slugs` that name a team here (one indexed read). */
  teamsNamed(slugs: readonly string[]): Team[] {
    this.org();
    if (slugs.length === 0) return [];
    return this.sql
      .exec<Team>(
        `SELECT ${TEAM_COLUMNS} FROM teams t WHERE t.slug IN (SELECT value FROM json_each(?)) ORDER BY t.slug`,
        JSON.stringify(slugs),
      )
      .toArray();
  }

  /** Add a member to a team; they must be a member of the org. */
  addTeamMember(
    slug: string,
    login: string,
    by: EventActor,
  ): Promise<"ok" | "no team" | "not a member"> {
    return this.change(by, () => {
      const lc = login.toLowerCase();
      const t = this.team(slug);
      if (t === undefined) return { out: "no team" as const, events: [] };
      const m = this.sql
        .exec<{ login: string }>(
          "SELECT login FROM members WHERE login_lc = ?",
          lc,
        )
        .toArray()[0];
      if (m === undefined) return { out: "not a member" as const, events: [] };
      const added =
        this.sql.exec(
          "INSERT OR IGNORE INTO team_members (slug, login_lc) VALUES (?, ?)",
          slug,
          lc,
        ).rowsWritten > 0;
      return {
        out: "ok" as const,
        events: added
          ? [
              {
                type: "membership",
                action: "added",
                payload: { scope: "team", member: { login: m.login }, team: t },
              },
            ]
          : [],
      };
    });
  }

  removeTeamMember(
    slug: string,
    login: string,
    by: EventActor,
  ): Promise<boolean> {
    return this.change(by, () => {
      const t = this.team(slug);
      const gone =
        this.sql.exec(
          "DELETE FROM team_members WHERE slug = ? AND login_lc = ?",
          slug,
          login.toLowerCase(),
        ).rowsWritten > 0;
      return {
        out: gone,
        events:
          gone && t !== undefined
            ? [
                {
                  type: "membership",
                  action: "removed",
                  payload: { scope: "team", member: { login }, team: t },
                },
              ]
            : [],
      };
    });
  }

  /**
   * A page of team `slug`'s members, by login, as teams() pages teams (`after`: a login); null: no
   * such team.
   */
  teamMembers(
    slug: string,
    after: string,
    limit: number,
    offset = 0,
  ): { login: string; role: "member" | "owner" }[] | null {
    this.org();
    if (
      this.sql.exec("SELECT 1 FROM teams WHERE slug = ?", slug).toArray()
        .length === 0
    )
      return null;
    return this.sql
      .exec<{ login: string; role: "member" | "owner" }>(
        "SELECT m.login, m.role FROM team_members t JOIN members m ON m.login_lc = t.login_lc WHERE t.slug = ? AND t.login_lc > ? ORDER BY t.login_lc LIMIT ? OFFSET ?",
        slug,
        after.toLowerCase(),
        limit,
        offset,
      )
      .toArray();
  }

  // ---- memberships (people and agents) ----

  /** Record (or, with null, forget) membership of `org`; the org's members row is the truth. */
  recordMembership(org: string, role: "member" | "owner" | null): void {
    if (role !== null)
      this.sql.exec(
        "INSERT OR REPLACE INTO memberships (org_lc, org, role) VALUES (?, ?, ?)",
        org.toLowerCase(),
        org,
        role,
      );
    else
      this.sql.exec(
        "DELETE FROM memberships WHERE org_lc = ?",
        org.toLowerCase(),
      );
  }

  /** A page of the orgs this account belongs to, by login, as teams() pages teams (`after`: an org's login). */
  memberships(
    after: string,
    limit: number,
    offset = 0,
  ): { org: string; role: "member" | "owner" }[] {
    return this.sql
      .exec<{ org: string; role: "member" | "owner" }>(
        "SELECT org, role FROM memberships WHERE org_lc > ? ORDER BY org_lc LIMIT ? OFFSET ?",
        after.toLowerCase(),
        limit,
        offset,
      )
      .toArray();
  }

  /** This account's own copy of its membership of `org` (one indexed read), or null. */
  membership(org: string): { org: string; role: "member" | "owner" } | null {
    return (
      this.sql
        .exec<{ org: string; role: "member" | "owner" }>(
          "SELECT org, role FROM memberships WHERE org_lc = ?",
          org.toLowerCase(),
        )
        .toArray()[0] ?? null
    );
  }

  // ---- team repositories (orgs) ----

  /**
   * Record (or, with null, forget) a team's grant on `repo` (owner/name). Returns the team's id
   * for the Repo DO's grant (null when removing a grant of a team that is gone), or "no team".
   */
  recordTeamRepo(
    slug: string,
    repo: string,
    role: Role | null,
  ): { id: number | null } | "no team" {
    this.org();
    const t = this.team(slug);
    if (role === null) {
      this.sql.exec(
        "DELETE FROM team_repos WHERE slug = ? AND repo_lc = ?",
        slug,
        repo.toLowerCase(),
      );
      return { id: t?.id ?? null };
    }
    if (t === undefined) return "no team";
    this.sql.exec(
      "INSERT OR REPLACE INTO team_repos (slug, repo_lc, repo, role) VALUES (?, ?, ?, ?)",
      slug,
      repo.toLowerCase(),
      repo,
      role,
    );
    return { id: t.id };
  }

  teamRepos(
    slug: string,
    after: string,
    limit: number,
    /** A fine-grained token's repositories (auth/can.ts tokenScope): only these. */
    scope: Scope,
  ): { repo: string; role: Role }[] | null {
    this.org();
    if (
      this.sql.exec("SELECT 1 FROM teams WHERE slug = ?", slug).toArray()
        .length === 0
    )
      return null;
    const [w, wa] = inScope("repo_lc", scope);
    return this.sql
      .exec<{ repo: string; role: Role }>(
        `SELECT repo, role FROM team_repos WHERE slug = ? AND repo_lc > ? AND ${w} ORDER BY repo_lc LIMIT ?`,
        slug,
        after.toLowerCase(),
        ...wa,
        // 501: a page of 500 and one more, that says there are more (api/orgs.ts pageOf).
        Math.max(1, Math.min(limit, 501)),
      )
      .toArray();
  }

  /** A deleted repository leaves every team's list (one statement, indexed). */
  forgetRepo(repo: string): void {
    this.sql.exec(
      "DELETE FROM team_repos WHERE repo_lc = ?",
      repo.toLowerCase(),
    );
  }

  // ---- runners (src/runners: an aspect of this DO; program projects/runner/notebooks/server.md) ----

  /**
   * Register a runner for this person or org: its row and credential here (the secret returned
   * once, only its hash kept). The caller sets up its queue (RunnerQueue.init). Null when the
   * account can't hold runners (an agent, a revoked account); "full" at MAX_RUNNERS.
   */
  async addRunner(o: {
    name: string;
    kind: RunnerKind;
    capacity: number;
    by: string;
  }): Promise<
    | { token: string; row: RunnerRow; owner: RunnerCaller["owner"] }
    | "full"
    | null
  > {
    const a = this.info();
    if (a === undefined || a.type === "Bot" || a.revokedAt !== null)
      return null;
    if (RunnersSql.count(this.sql) >= MAX_RUNNERS) return "full";
    const token = mintRunnerToken(a.login);
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    RunnersSql.insert(this.sql, {
      id,
      name: o.name,
      kind: o.kind,
      capacity: o.capacity,
      hash: await sha256(token),
      createdAt: Date.now(),
      createdBy: o.by,
    });
    return {
      token,
      row: RunnersSql.get(this.sql, id)!,
      owner: { login: a.login, id: a.id, type: a.type },
    };
  }

  /** This account's runners (not removed), by name. */
  runners(): RunnerRow[] {
    return RunnersSql.list(this.sql);
  }

  runner(id: string): RunnerRow | null {
    const r = RunnersSql.get(this.sql, id);
    return r === undefined || r.revokedAt !== null ? null : r;
  }

  /** The runner a start that names none goes to (runners-sql.ts pick); null: no runner. */
  pickRunner(): RunnerPick | null {
    const a = this.info();
    if (a === undefined || a.type === "Bot" || a.revokedAt !== null)
      return null;
    return RunnersSql.pick(this.sql, Date.now()) ?? null;
  }

  /** Remove a runner: its credential stops at once. The caller revokes its queue too. */
  removeRunner(id: string): boolean {
    return RunnersSql.revoke(this.sql, id, Date.now());
  }

  setRunnerCapacity(id: string, capacity: number): boolean {
    return RunnersSql.setCapacity(this.sql, id, capacity);
  }

  /**
   * A runner credential by hash: the runner and its owner (this account), or null. Unlike
   * verify(), an org answers: an org's runners are the org's. A revoked owner's runners stop.
   */
  verifyRunner(hash: string): RunnerCaller | null {
    const a = this.info();
    if (a === undefined || a.type === "Bot" || a.revokedAt !== null)
      return null;
    const r = RunnersSql.byHash(this.sql, hash, Date.now());
    return r === undefined
      ? null
      : { runner: r.id, owner: { login: a.login, id: a.id, type: a.type } };
  }

  // ---- sessions (src/runners/sessions-sql.ts; program projects/runner/notebooks/server.md) ----

  /**
   * Who may start, stop or renew this agent's sessions: its person, anyone in its chain while
   * entitled to be (inChain), an administrator.
   */
  private async mayRun(
    a: AccountInfo | undefined,
    by: SessionCaller,
  ): Promise<boolean> {
    if (by.siteAdmin) return true;
    if (a === undefined || a.type !== "Bot") return false;
    const lc = by.login.toLowerCase();
    if (a.ownerType !== "Organization" && (a.owner ?? "").toLowerCase() === lc)
      return true;
    // By id: a chain link keeps the login it had, which someone else may hold since.
    const { id } = by;
    return id !== null && (await this.inChain(a, (l) => l.id === id));
  }

  /**
   * Is the caller (the link `match` picks) in this agent's chain, its creator included, and still
   * entitled to be? A person counts in an organization's agent's chain only while they're a member
   * of the organization, asked of its Account at the time of the call (1): someone removed keeps
   * nothing over the agents they made there, at any depth, nor through a connector or token acting
   * as them. An agent in the chain counts while it's in it; its own revocation or retirement ends
   * what it may do. No call otherwise.
   */
  private async inChain(
    a: AccountInfo,
    match: (l: { id: number; login: string }) => boolean,
  ): Promise<boolean> {
    let link: ChainLink | undefined;
    if (a.creator !== null && match(a.creator)) {
      // The creator heads the chain; one missing from it is taken as a person, the stricter.
      const { id, login } = a.creator;
      link = a.chain.find((l) => l.id === id) ?? { id, login, type: "User" };
    } else link = a.chain.find(match);
    if (link === undefined) return false;
    if (
      link.type === "Bot" ||
      a.ownerType !== "Organization" ||
      a.owner === null
    )
      return true;
    const view = await ownerStub(this.env, a.owner, a.ownerId).ownerView(
      link.login,
    );
    return view !== null && view.membership !== null;
  }

  /** The owner's list shows this agent's compact state: one call to the owner's Account DO. */
  private async listCompact(
    a: AccountInfo,
    c: SessionsSql.Compact | undefined,
  ): Promise<void> {
    if (c === undefined || a.owner === null) return;
    // The runner its live session is on, so the owner can count each runner's sessions (pick).
    const runner =
      c.session !== null
        ? (SessionsSql.get(this.sql, c.session)?.runner ?? null)
        : null;
    await ownerStub(this.env, a.owner, a.ownerId).agentSessionState(
      a.login,
      c,
      runner,
    );
  }

  /**
   * Start a session of this agent on `runner` (or, with `renews`, a fresh one replacing that
   * live session, which goes to stopping): recorded here as starting, with who started it, its goal
   * and first words. The caller queues the job on the runner, and undoes this (undoStart) if the
   * runner refuses. One call: the owner's list hears its compact state.
   */
  /** This agent as a runner job carries it: its login and git identity (accounts/git-identity.ts). */
  private jobAgent(a: { login: string; id: number }): JobAgent {
    return {
      login: a.login,
      ...gitIdentity({ login: a.login, id: a.id }, noreplyHost(this.env)),
    };
  }

  async startSession(o: {
    id: string;
    /** Null: the owner's pick (runners-sql.ts pick), one call to the owner's Account DO. */
    runner: string | null;
    by: SessionCaller;
    /** Undefined: a renew keeps its session's goal (none for a start); null: none. */
    goal: Goal | null | undefined;
    /** The goal repository's `.githost/config` on transcripts, when the goal was given. */
    transcripts?: { keep: boolean; days: number | null } | undefined;
    message: string | null;
    renews: string | null;
    /** Its role's guide (runners/guide.ts), read by the caller at the program's tip. */
    guide?: Guide | undefined;
    /** Start fresh even when its last session was stopped and could be resumed. */
    fresh?: boolean | undefined;
  }): Promise<
    | {
        ok: true;
        /** The goal it started with. */
        goal: Goal | null;
        /** Whether its transcript is kept (its program's `transcripts:`). */
        transcripts: boolean;
        agent: { login: string; name: string };
        /** The agent as its runner job carries it: its login and git identity. */
        jobAgent: JobAgent;
        owner: string;
        renewed: SessionsSql.SessionRow | null;
        /** The runner it's on, and, when the owner's pick chose it, how that runner stands. */
        runner: string;
        picked: RunnerPick | null;
        /** V8a: the stopped session it resumes, on that one's runner, and its native id. */
        resumes: { id: string; nativeId: string } | null;
      }
    | { refused: SessionRefusal }
  > {
    // Decided first: the agent is read after the await (another request may run during it).
    const allowed = await this.mayRun(this.info(), o.by);
    const a = this.info();
    if (a === undefined || a.type !== "Bot" || a.owner === null)
      return { refused: "not-agent" };
    if (!allowed) return { refused: "not-allowed" };
    if (a.revokedAt !== null || a.retiredAt !== null || a.stopped !== undefined)
      return { refused: "revoked" };
    // V8a: a stopped agent started again resumes its last session's conversation, on the runner
    // that holds its folder, unless the caller asks for it fresh or names another runner.
    const last =
      o.renews === null && o.fresh !== true
        ? SessionsSql.list(this.sql, 1)[0]
        : undefined;
    const resumes =
      last !== undefined &&
      last.state === "ended" &&
      last.endedWhy === "stopped" &&
      last.nativeId !== null &&
      (o.runner === null || o.runner === last.runner)
        ? { id: last.id, nativeId: last.nativeId, runner: last.runner }
        : null;
    let picked: RunnerPick | null = null;
    if (o.runner === null && resumes === null) {
      // Before anything is read here: what follows sees this DO as it is after the call.
      picked = await ownerStub(this.env, a.owner, a.ownerId).pickRunner();
      if (picked === null) return { refused: "no-runner" };
    }
    const runner = o.runner ?? resumes?.runner ?? picked!.id;
    const now = Date.now();
    const live = SessionsSql.live(this.sql);
    let renewed: SessionsSql.SessionRow | null = null;
    if (o.renews === null) {
      if (live !== undefined) return { refused: "busy" };
    } else {
      if (
        live === undefined ||
        live.id !== o.renews ||
        live.state === "starting"
      )
        return { refused: "no-session" };
      if (live.runner !== runner) return { refused: "wrong-runner" };
      renewed = live;
    }
    const goal = o.goal !== undefined ? o.goal : (renewed?.goal ?? null);
    let c: SessionsSql.Compact | undefined;
    this.ctx.storage.transactionSync(() => {
      if (renewed !== null)
        SessionsSql.move(this.sql, renewed.id, "stopping", now, {
          by: o.by.login,
        });
      SessionsSql.insert(this.sql, {
        id: o.id,
        runner,
        runnerOwner: a.owner!,
        startedBy: o.by.login,
        goal,
        message: o.message,
        renews: o.renews,
        resumes: resumes?.id ?? null,
        now,
      });
      if (o.guide !== undefined)
        SessionsSql.setGuide(this.sql, o.id, o.guide, o.by.login, now);
      // Its transcript, kept as its program says: given at a start with a goal, else as the
      // session it renews was (0: none at all).
      TranscriptsSql.begin(
        this.sql,
        o.id,
        o.transcripts !== undefined
          ? o.transcripts.keep
            ? o.transcripts.days
            : 0
          : renewed !== null
            ? TranscriptsSql.keepDays(this.sql, renewed.id)
            : null,
      );
      c = SessionsSql.recompact(this.sql);
    });
    await this.listCompact(a, c);
    // The record keeps KEEP_SESSIONS: transcripts of the ones it let go are deleted from R2.
    if (TranscriptsSql.prune(this.sql, a.login, now))
      await retainBy(this.ctx.storage, "transcripts", now);
    return {
      ok: true,
      goal,
      transcripts: TranscriptsSql.keepDays(this.sql, o.id) !== 0,
      agent: { login: a.login, name: a.name },
      jobAgent: this.jobAgent(a),
      owner: a.owner,
      renewed,
      runner,
      picked,
      resumes:
        resumes !== null
          ? { id: resumes.id, nativeId: resumes.nativeId }
          : null,
    };
  }

  /** The runner refused the job: the session never started, and a renewed one is as it was. */
  async undoStart(
    id: string,
    why: string,
    renewed: { id: string; state: SessionState; since: number } | null,
  ): Promise<void> {
    let c: SessionsSql.Compact | undefined;
    this.ctx.storage.transactionSync(() => {
      SessionsSql.move(this.sql, id, "ended", Date.now(), { why });
      if (renewed !== null) SessionsSql.revert(this.sql, renewed);
      c = SessionsSql.recompact(this.sql);
    });
    const a = this.info();
    if (a !== undefined) await this.listCompact(a, c);
  }

  /**
   * Have this agent's session `id` stop: stopping until its runner answers (its tokens still
   * valid, so it can push its work). The runner it's on, or a refusal. One call: the owner's list.
   */
  async stopSession(
    id: string,
    by: SessionCaller,
  ): Promise<
    | {
        runner: string;
        agent: string;
        jobAgent: JobAgent;
        owner: string;
        state: string;
      }
    | { refused: SessionRefusal }
  > {
    // Decided first: the agent is read after the await (another request may run during it).
    const allowed = await this.mayRun(this.info(), by);
    const a = this.info();
    if (a === undefined || a.type !== "Bot" || a.owner === null)
      return { refused: "not-agent" };
    if (!allowed) return { refused: "not-allowed" };
    const s = SessionsSql.get(this.sql, id);
    if (s === undefined || s.state === "ended")
      return { refused: "no-session" };
    if (s.state !== "stopping") {
      SessionsSql.move(this.sql, id, "stopping", Date.now(), {
        by: by.login,
      });
      await this.listCompact(a, SessionsSql.recompact(this.sql));
    }
    return {
      runner: s.runner,
      agent: a.login,
      jobAgent: this.jobAgent(a),
      owner: a.owner,
      state: s.state,
    };
  }

  /**
   * Set a live session's goal (and first words) anew: an act like the start, recorded as when and
   * by whom. The session as it is now, with its runner and owner, for the caller to wake it if
   * it's asleep. No calls.
   */
  async setSessionGoal(
    id: string,
    by: SessionCaller,
    goal: Goal | null,
    message: string | null,
  ): Promise<
    | {
        session: SessionsSql.SessionRow;
        /** The goal before this (events/slots.ts: a goal set back within the settle is no change). */
        was: Goal | null;
        owner: string;
        agent: string;
        jobAgent: JobAgent;
      }
    | { refused: SessionRefusal }
  > {
    // Decided first: the agent is read after the await (another request may run during it).
    const allowed = await this.mayRun(this.info(), by);
    const a = this.info();
    if (a === undefined || a.type !== "Bot" || a.owner === null)
      return { refused: "not-agent" };
    if (!allowed) return { refused: "not-allowed" };
    const was = SessionsSql.get(this.sql, id)?.goal ?? null;
    if (
      !SessionsSql.setGoal(this.sql, id, {
        goal,
        message,
        by: by.login,
        now: Date.now(),
      })
    )
      return { refused: "no-session" };
    return {
      session: SessionsSql.get(this.sql, id)!,
      was,
      owner: a.owner,
      agent: a.login,
      jobAgent: this.jobAgent(a),
    };
  }

  /**
   * A live session's role set anew (V11): its guide, read by the caller from the program at its
   * tip, or null for none. The role before, for the line the agent hears.
   */
  async setSessionRole(
    id: string,
    by: SessionCaller,
    guide: Guide | null,
  ): Promise<
    | { session: SessionsSql.SessionRow; agent: string; was: string | null }
    | { refused: SessionRefusal }
  > {
    // Decided first: the agent is read after the await (another request may run during it).
    const allowed = await this.mayRun(this.info(), by);
    const a = this.info();
    if (a === undefined || a.type !== "Bot" || a.owner === null)
      return { refused: "not-agent" };
    if (!allowed) return { refused: "not-allowed" };
    const s = SessionsSql.get(this.sql, id);
    if (s === undefined || s.state === "ended" || s.state === "stopping")
      return { refused: "no-session" };
    const was = SessionsSql.guideOf(this.sql, id)?.role ?? null;
    if (guide === null) SessionsSql.clearGuide(this.sql, id);
    else SessionsSql.setGuide(this.sql, id, guide, by.login, Date.now());
    return {
      session: { ...s, guide: SessionsSql.guideOf(this.sql, id) },
      agent: a.login,
      was,
    };
  }

  /** May `by` wake this agent's session `id`? The runner it's on, if it's asleep or running. */
  async wakeable(
    id: string,
    by: SessionCaller,
  ): Promise<
    | { runner: string; agent: string; jobAgent: JobAgent; owner: string }
    | { refused: SessionRefusal }
  > {
    // Decided first: the agent is read after the await (another request may run during it).
    const allowed = await this.mayRun(this.info(), by);
    const a = this.info();
    if (a === undefined || a.type !== "Bot" || a.owner === null)
      return { refused: "not-agent" };
    if (!allowed) return { refused: "not-allowed" };
    const s = SessionsSql.get(this.sql, id);
    if (s === undefined || (s.state !== "asleep" && s.state !== "running"))
      return { refused: "no-session" };
    return {
      runner: s.runner,
      agent: a.login,
      jobAgent: this.jobAgent(a),
      owner: a.owner,
    };
  }

  /**
   * A session moved on its runner (the runner's queue tells, from its outbox). Applied unless the
   * session is ended here; the owner's list hears of a changed compact state (one call).
   */
  async sessionMoved(m: {
    session: string;
    runner: string;
    state: SessionState;
    why: string | null;
    nativeId: string | null;
    workdir: string | null;
    kept?: readonly KeptWork[] | null;
  }): Promise<boolean> {
    const s = SessionsSql.get(this.sql, m.session);
    // Only the runner the session is on speaks for it.
    if (s === undefined || s.runner !== m.runner) return false;
    let c: SessionsSql.Compact | undefined;
    this.ctx.storage.transactionSync(() => {
      // A resuming session's runner says whether it resumed, as its first move's why.
      if (m.state === "running" && m.why !== null && s.resumes !== null)
        SessionsSql.setResumed(this.sql, m.session, m.why);
      SessionsSql.move(this.sql, m.session, m.state, Date.now(), {
        why: m.state === "ended" ? m.why : null,
        nativeId: m.nativeId,
        workdir: m.workdir,
        kept: m.kept,
      });
      c = SessionsSql.recompact(this.sql);
    });
    const a = this.info();
    if (a !== undefined) await this.listCompact(a, c);
    // Asleep: whatever take its plugin held is dead. Its Inbox ends it, frees what it leased, and
    // judges a wake now (events/inbox.ts asleep), so a mention just after it sleeps wakes it
    // within the settle time. One call, from here, whatever moved it (the state route or a
    // report's reconcile). Without it the producer still wakes it about a minute after its last take.
    if (m.state === "asleep" && a !== undefined)
      await inboxStub(this.env, a.login)
        .asleep()
        .catch((e: unknown) =>
          console.error(`${a.login}: telling its Inbox it sleeps`, e),
        );
    // Its transcript is kept its days from now, then the "transcripts-age" pass deletes it.
    if (m.state === "ended") {
      const now = Date.now();
      await retainBy(
        this.ctx.storage,
        "transcripts-age",
        TranscriptsSql.expiresAt(this.sql, m.session, now),
      );
    }
    return true;
  }

  /** The latest take's time notify reported (sessionHeard), on the Inbox's clock; 0 if none. */
  private heardAt(): number {
    return this.ctx.storage.kv.get<number>(HEARD_AT) ?? 0;
  }

  /**
   * notify says something takes this agent's deliveries again, after a wake was asked for: its
   * live session is no longer `unheard` (the owner's list hears, one call, only if it was). `at` is
   * the take's time on the Inbox's clock, kept so a wake from before it, delivered after it (the
   * queue doesn't keep order), doesn't mark the session again (wakeCheck). 0 from a message queued
   * before takes carried it.
   */
  async sessionHeard(at = 0): Promise<boolean> {
    if (at > this.heardAt()) this.ctx.storage.kv.put(HEARD_AT, at);
    const s = SessionsSql.live(this.sql);
    if (s === undefined || !SessionsSql.markHeard(this.sql, s.id)) return false;
    const a = this.info();
    if (a !== undefined)
      await this.listCompact(a, SessionsSql.recompact(this.sql));
    return true;
  }

  /**
   * What a comment box shows about this agent (runners/reach-routes.ts): its owner, creator and
   * chain, its live session's state and goal, and whether its budget is spent. A pure read, for
   * anyone who may see the agent (the route judges the viewer); null for an account that isn't a
   * live agent. No calls.
   */
  reachOf(): {
    login: string;
    id: number;
    owner: string;
    ownerType: AccountType | null;
    creator: string | null;
    chain: string[];
    session: {
      state: SessionsSql.SessionRow["state"];
      goal: Goal | null;
    } | null;
    exhausted: boolean;
  } | null {
    const a = this.info();
    if (
      a === undefined ||
      a.type !== "Bot" ||
      a.owner === null ||
      a.revokedAt !== null ||
      a.retiredAt !== null
    )
      return null;
    const s = SessionsSql.live(this.sql);
    return {
      login: a.login,
      id: a.id,
      owner: a.owner,
      ownerType: a.ownerType,
      creator: a.creator?.login ?? null,
      chain: a.chain.map((l) => l.login),
      session: s === undefined ? null : { state: s.state, goal: s.goal },
      exhausted: BudgetSql.get(this.sql).exhaustedAt !== null,
    };
  }

  /**
   * notify says this agent has a delivery waiting and nothing is taking (events/wake.ts). Wake it
   * only for an author inside its tree (V7): its chain, its person, an agent it made, or
   * `trusted` (an author the consumer found further below it, by that author's chain, or a teammate
   * notify judged can write where the line is, as the agent can). Asleep: the wake to queue. Running: nothing
   * is taking its deliveries, so its plugin died or never loaded; it's marked `unheard` (the
   * owner's list hears, one call), never woken twice. An author not judged here comes back as
   * `ask` for the consumer to look up, once.
   */
  async wakeCheck(
    authors: string[],
    trusted: string | null,
    at = Number.POSITIVE_INFINITY,
  ): Promise<
    | {
        wake: {
          session: string;
          runner: string;
          owner: string;
          agent: string;
          jobAgent: JobAgent;
        };
      }
    | { ask: string; owner: string }
    | { skip: string }
  > {
    const a = this.info();
    if (a === undefined || a.type !== "Bot" || a.owner === null)
      return { skip: "not an agent" };
    const s = SessionsSql.live(this.sql);
    if (s === undefined || (s.state !== "asleep" && s.state !== "running"))
      return { skip: "no session to wake" };
    const self = a.login.toLowerCase();
    const others = authors
      .map((x) => x.toLowerCase())
      .filter((x) => x !== self);
    const tree = new Set(a.chain.map((l) => l.login.toLowerCase()));
    if (a.ownerType !== "Organization") tree.add(a.owner.toLowerCase());
    if (trusted !== null) tree.add(trusted.toLowerCase());
    // The agents it made, from its own list (at most WAKE_AUTHORS authors are looked up).
    if (others.length > 0)
      for (const r of this.sql
        .exec<{ login: string }>(
          "SELECT login FROM children WHERE lower(login) IN (SELECT value FROM json_each(?))",
          JSON.stringify(others),
        )
        .toArray())
        tree.add(r.login.toLowerCase());
    if (!others.some((x) => tree.has(x))) {
      const unknown = others.find((x) => !tree.has(x));
      return unknown !== undefined && trusted === null
        ? { ask: unknown, owner: a.owner }
        : { skip: "no author inside its tree" };
    }
    if (s.state === "running") {
      // A take since this wake was said (sessionHeard): it's listening, whatever came first here.
      if (at <= this.heardAt()) return { skip: "running, heard since" };
      if (SessionsSql.markUnheard(this.sql, s.id, Date.now()))
        await this.listCompact(a, SessionsSql.recompact(this.sql));
      return { skip: "running, unheard" };
    }
    return {
      wake: {
        session: s.id,
        runner: s.runner,
        owner: a.owner,
        agent: a.login,
        jobAgent: this.jobAgent(a),
      },
    };
  }

  /** Its sessions, newest first, for whoever may run it or the agent itself; null otherwise. */
  async sessionList(
    by: SessionCaller,
    limit: number,
    before?: number,
  ): Promise<{
    compact: SessionsSql.Compact;
    sessions: SessionsSql.SessionRow[];
    /** The agent's reported usage across all its sessions, by model. */
    usage: UsageSql.ModelTokens[];
    /** Sessions started at or before this (ms) may be gone: retention keeps KEEP_SESSIONS. */
    prunedBefore: number | undefined;
    /** V9: its budget, spend and allotments. */
    budget: BudgetSql.State;
  } | null> {
    // Decided first: the agent is read after the await (another request may run during it).
    const allowed = await this.mayRun(this.info(), by);
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return null;
    if (!allowed && by.login.toLowerCase() !== a.login.toLowerCase())
      return null;
    return {
      compact: SessionsSql.compact(this.sql),
      usage: UsageSql.agentTotals(this.sql),
      prunedBefore: SessionsSql.prunedBefore(this.sql),
      budget: BudgetSql.get(this.sql),
      sessions: SessionsSql.list(this.sql, limit, before).map((s) => {
        const t = TranscriptsSql.get(this.sql, s.id);
        return {
          ...s,
          usage: UsageSql.ofSession(this.sql, s.id),
          guide: SessionsSql.guideOf(this.sql, s.id),
          transcript:
            t.bytes > 0 || t.finalAt !== null
              ? {
                  bytes: t.bytes,
                  keptFrom: t.keptFrom,
                  final: t.finalAt !== null,
                }
              : null,
        };
      }),
    };
  }

  /**
   * May the runner append `length` bytes at `start` to session `id`'s transcript? Only its own
   * session, while it's live or for a day after it ended, and only where the transcript ends.
   * The R2 key to put the bytes at, when it may. No calls.
   */
  transcriptCheck(
    id: string,
    runner: string,
    start: number,
    length: number,
  ):
    | { key: string }
    | { have: number }
    | { refused: TranscriptsSql.Refusal | "no-session" } {
    const a = this.info();
    const s = SessionsSql.get(this.sql, id);
    if (a === undefined || s === undefined || s.runner !== runner)
      return { refused: "no-session" };
    const c = TranscriptsSql.check(
      TranscriptsSql.get(this.sql, id),
      start,
      length,
    );
    if (!("ok" in c)) return c;
    if (
      s.endedAt !== null &&
      Date.now() - s.endedAt > TranscriptsSql.OPEN_AFTER_END_MS
    )
      return { refused: "closed" };
    return {
      key: TranscriptsSql.partKey(a.login, id, {
        start,
        length,
        merged: false,
      }),
    };
  }

  /**
   * Record an append whose bytes are in R2 (checked again: two racing appends, one wins). Parts
   * that went (past MAX_BYTES) wait for the retention pass; a run of small ones, for a merge.
   */
  async transcriptAppend(
    id: string,
    start: number,
    length: number,
    final: boolean,
  ): Promise<
    | { bytes: number; final: boolean }
    | { have: number }
    | { refused: TranscriptsSql.Refusal }
  > {
    const a = this.info();
    if (a === undefined) return { refused: "closed" };
    const now = Date.now();
    const r = TranscriptsSql.append(
      this.sql,
      a.login,
      id,
      start,
      length,
      final,
      now,
    );
    if (!("ok" in r)) return r;
    if (r.gone)
      await retainBy(
        this.ctx.storage,
        "transcripts",
        now + TranscriptsSql.GONE_GRACE_MS,
      );
    if (TranscriptsSql.mergeDue(this.sql)) await alarmBy(this.ctx.storage, now);
    const t = TranscriptsSql.get(this.sql, id);
    return { bytes: t.bytes, final: t.finalAt !== null };
  }

  /** Merging transcripts' small parts: alarm work, one merge (≤ MERGE_PARTS gets and a put). */
  private async mergeTranscript(): Promise<void> {
    const a = this.info();
    const m = TranscriptsSql.nextMerge(this.sql);
    if (a === undefined || m === undefined) return;
    if (m.parts.length < 2)
      return TranscriptsSql.mergeFailed(this.sql, m.session);
    const objects = await Promise.all(
      m.parts.map((p) =>
        this.env.packs.get(TranscriptsSql.partKey(a.login, m.session, p)),
      ),
    );
    const bodies: ArrayBuffer[] = [];
    for (const [i, o] of objects.entries()) {
      const b = o === null ? null : await o.arrayBuffer();
      if (b === null || b.byteLength < m.parts[i]!.length) {
        console.error(`transcript ${m.session}: a part is missing; not merged`);
        return TranscriptsSql.mergeFailed(this.sql, m.session);
      }
      bodies.push(b.slice(0, m.parts[i]!.length));
    }
    const first = m.parts[0]!;
    const last = m.parts.at(-1)!;
    const whole = new Uint8Array(last.start + last.length - first.start);
    let at = 0;
    for (const b of bodies) {
      whole.set(new Uint8Array(b), at);
      at += b.byteLength;
    }
    await this.env.packs.put(
      TranscriptsSql.partKey(a.login, m.session, {
        start: first.start,
        length: whole.byteLength,
        merged: true,
      }),
      whole,
      { httpMetadata: { contentType: "application/x-ndjson" } },
    );
    const now = Date.now();
    TranscriptsSql.merged(this.sql, a.login, m.session, m.parts, now);
    await retainBy(
      this.ctx.storage,
      "transcripts",
      now + TranscriptsSql.GONE_GRACE_MS,
    );
    if (TranscriptsSql.mergeDue(this.sql))
      await alarmBy(this.ctx.storage, now + 1000);
  }

  /**
   * A page of session `id`'s transcript from byte `from`, for whoever may see its sessions: the
   * R2 keys and the slice of each, how much there is, and whether it's closed. Null: no such
   * session for them. No calls.
   */
  async transcriptPage(
    by: SessionCaller,
    id: string,
    from: number,
  ): Promise<{
    bytes: number;
    keptFrom: number;
    final: boolean;
    parts: { key: string; start: number; length: number }[];
  } | null> {
    // Decided first: the agent is read after the await (another request may run during it).
    const allowed = await this.mayRun(this.info(), by);
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return null;
    if (!allowed && by.login.toLowerCase() !== a.login.toLowerCase())
      return null;
    if (SessionsSql.get(this.sql, id) === undefined) return null;
    const t = TranscriptsSql.get(this.sql, id);
    return {
      bytes: t.bytes,
      keptFrom: t.keptFrom,
      final: t.finalAt !== null,
      parts: TranscriptsSql.page(this.sql, id, from).map((p) => ({
        key: TranscriptsSql.partKey(a.login, id, p),
        start: p.start,
        length: p.length,
      })),
    };
  }

  /** The compact state (lists, the agent's page). */
  sessionCompact(): SessionsSql.Compact {
    return SessionsSql.compact(this.sql);
  }

  /**
   * What a session's harness used, turn by turn, as githost's plugin reports it: recorded on the
   * session and summed on the agent (usage-sql.ts), as reported. Only the agent itself reports, and
   * with a session token only for that session. Then its budget's check (V9, budget-sql.ts), after
   * the turn: what the new turns used is priced (prices.ts) and spent; `exhausted` while it has no
   * headroom, for the plugin to tell the session. The turn that used it up tells its supervisor
   * (1 Inbox call, events/budget.ts). Calls: the owner's list hears the agent's sums and budget (1),
   * and that one notice: at most 2.
   */
  async sessionUsage(
    by: { login: string; session: string | undefined },
    id: string,
    turns: readonly UsageSql.Turn[],
  ): Promise<
    | {
        recorded: number;
        repeats: number;
        budget: BudgetSql.State;
        exhausted: boolean;
      }
    | { refused: "not-agent" | "not-allowed" | "no-session" }
  > {
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return { refused: "not-agent" };
    if (
      by.login.toLowerCase() !== a.login.toLowerCase() ||
      (by.session !== undefined && by.session !== id)
    )
      return { refused: "not-allowed" };
    if (SessionsSql.get(this.sql, id) === undefined)
      return { refused: "no-session" };
    const now = Date.now();
    const { out, spent } = this.ctx.storage.transactionSync(() => {
      const out = UsageSql.record(this.sql, id, turns, now);
      if (out.added.length === 0)
        return {
          out,
          spent: { state: BudgetSql.get(this.sql), exhausted: false },
        };
      const cost = out.added.reduce((t, m) => t + costMicros(m.model, m), 0);
      const unpriced = out.added
        .map((m) => m.model)
        .filter((m) => !priceOf(m).known);
      return {
        out,
        spent: BudgetSql.spend(this.sql, cost, unpriced, id, now),
      };
    });
    if (out.recorded > 0 && a.owner !== null) {
      const live = SessionsSql.live(this.sql);
      const r =
        live !== undefined ? UsageSql.ofSession(this.sql, live.id) : null;
      await ownerStub(this.env, a.owner, a.ownerId).agentUsage(
        a.login,
        {
          tokens: UsageSql.total(UsageSql.agentTotals(this.sql)),
          activity: r?.activity ?? null,
          activitySince: r?.activitySince ?? null,
        },
        spent.state,
      );
    }
    const sup = a.chain[0];
    if (spent.exhausted && sup !== undefined)
      await this.budgetNews(
        budgetDelivery({
          to: { login: sup.login, type: sup.type },
          agent: a.login,
          news: "exhausted",
          by: { login: a.login, type: "Bot" },
          usd: spent.state.budget === null ? null : usd(spent.state.budget),
          at: now,
        }),
      );
    return {
      recorded: out.recorded,
      repeats: out.repeats,
      budget: spent.state,
      exhausted: spent.state.exhaustedAt !== null,
    };
  }

  /** A budget's news to one inbox (1 call); a courtesy, so a failure is logged, not thrown. */
  private async budgetNews(d: Delivery): Promise<void> {
    try {
      await inboxStub(this.env, d.login).deliver(d);
    } catch (e) {
      console.error(`budget: news for ${d.login}: ${(e as Error).message}`);
    }
  }

  /** On an owner's Account DO: an agent's reported usage, and its budget, in its list. */
  agentUsage(
    login: string,
    l: UsageSql.Listed,
    budget?: BudgetSql.State,
  ): boolean {
    const ok = UsageSql.setListed(this.sql, login, l);
    if (budget !== undefined) BudgetSql.setListed(this.sql, login, budget);
    return ok;
  }

  /** On an owner's Account DO: an agent's budget state in its list. */
  agentBudget(login: string, s: BudgetSql.State): boolean {
    return BudgetSql.setListed(this.sql, login, s);
  }

  /** Its budget state in its owner's list (1 call; none without an owner). */
  private async listBudget(a: AccountInfo, st: BudgetSql.State): Promise<void> {
    if (a.owner === null) return;
    await ownerStub(this.env, a.owner, a.ownerId).agentBudget(a.login, st);
  }

  /** An agent's budget, spend and allotments, and its newest ledger rows (`before` an id), for
   *  whoever may see its sessions. */
  async budgetView(
    by: SessionCaller,
    limit: number,
    before: number | null,
  ): Promise<{
    state: BudgetSql.State;
    ledger: ReturnType<typeof BudgetSql.ledger>;
  } | null> {
    // Decided first: the agent is read after the await (another request may run during it).
    const allowed = await this.mayRun(this.info(), by);
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return null;
    if (!allowed && by.login.toLowerCase() !== a.login.toLowerCase())
      return null;
    return {
      state: BudgetSql.get(this.sql),
      ledger: BudgetSql.ledger(this.sql, limit, before),
    };
  }

  /**
   * On a creator agent's Account DO (V9): hand `amount` micro-dollars down to `child` (a new agent's
   * budget, or a fund), out of its headroom. `amount` null (a new agent given no budget): refused
   * with `needs` when it has a budget itself, since budgets only narrow. Not an agent: `unlimited`,
   * nothing recorded. Its owner's list hears (1 call).
   */
  async allotBudget(
    child: string,
    amount: number | null,
    by: string,
  ): Promise<
    | { unlimited: true }
    | { state: BudgetSql.State }
    | { short: number }
    | { needs: number }
  > {
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return { unlimited: true };
    const was = BudgetSql.get(this.sql);
    const h = BudgetSql.headroom(was);
    if (amount === null)
      return h === null ? { unlimited: true } : { needs: Math.max(0, h) };
    const r = this.ctx.storage.transactionSync(() =>
      BudgetSql.allot(this.sql, amount, child, by, Date.now()),
    );
    if ("state" in r) await this.listBudget(a, r.state);
    return r;
  }

  /** Undo an allotBudget whose agent wasn't made or funded after all (1 call: the owner's list). */
  async releaseBudget(
    child: string,
    amount: number,
    by: string,
  ): Promise<void> {
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return;
    const st = this.ctx.storage.transactionSync(() =>
      BudgetSql.release(this.sql, amount, child, by, Date.now()),
    );
    await this.listBudget(a, st);
  }

  /**
   * Fund this agent (V9): `amount` micro-dollars more budget, from its creator, anyone in its chain,
   * its owner, a site administrator, or (`orgOwner`, which the caller checked) an owner of the org
   * that owns it; the same who as retiring it. The caller allotted it from its own headroom first,
   * when it has a budget. One exhausted until now is told (an Inbox delivery: its session goes on,
   * and an asleep one wakes, the funder being inside its tree). Calls: the owner's list 1, the
   * news 1.
   */
  async fundBudget(
    by: { login: string; type: "User" | "Bot" },
    who: { id: number | null; siteAdmin: boolean; orgOwner: boolean },
    amount: number,
  ): Promise<
    | { missing: true }
    | { denied: true }
    | { check: string }
    | { retired: true }
    | { state: BudgetSql.State; resumed: boolean; login: string }
  > {
    // The chain asked first: the agent is read after the await (another request may run during it).
    const before = this.info();
    const chained =
      before !== undefined &&
      who.id !== null &&
      (await this.inChain(before, (l) => l.id === who.id));
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return { missing: true };
    const near = who.id !== null && (a.ownerId === who.id || chained);
    // An agent funds only the agents it made: its allotment is what their budget holds, and what
    // comes back when they retire.
    if (by.type === "Bot" && (who.id === null || a.creator?.id !== who.id))
      return { denied: true };
    if (!near && !who.siteAdmin && !who.orgOwner) {
      if (a.ownerType === "Organization" && a.owner !== null && who.id !== null)
        return { check: a.owner };
      return { denied: true };
    }
    if (a.retiredAt !== null) return { retired: true };
    const now = Date.now();
    const r = this.ctx.storage.transactionSync(() =>
      BudgetSql.fund(this.sql, amount, by.login, now),
    );
    await this.listBudget(a, r.state);
    if (r.resumed) {
      const h = BudgetSql.headroom(r.state);
      await this.budgetNews(
        budgetDelivery({
          to: { login: a.login, type: "Bot" },
          agent: a.login,
          news: "funded",
          by,
          usd: h === null ? null : usd(h),
          at: now,
        }),
      );
    }
    return { ...r, login: a.login };
  }

  /**
   * On a creator agent's Account DO (V9): `child` retired with `c` its budget state; what it left
   * unspent comes back (budget-sql.ts returned). Its owner's list hears (1 call).
   */
  async budgetReturned(child: string, c: BudgetSql.State): Promise<void> {
    const a = this.info();
    if (a === undefined || a.type !== "Bot") return;
    const st = this.ctx.storage.transactionSync(() =>
      BudgetSql.returned(this.sql, child, c, Date.now()),
    );
    if (st !== null) await this.listBudget(a, st);
  }

  /** On an owner's Account DO: an agent's compact state in its list. */
  agentSessionState(
    login: string,
    c: SessionsSql.Compact,
    runner: string | null = null,
  ): boolean {
    return SessionsSql.setListed(this.sql, login, c, runner);
  }

  // ---- billing (src/billing: an aspect of this DO; off unless Stripe is configured) ----

  /** Billing's access, or null when billing is off, or for a missing account or an agent. */
  private billingAccess(): Billing.Access | null {
    const stripe = BillingStripe.stripeConfig(this.env);
    const account = this.info();
    if (stripe === undefined || account === undefined || account.type === "Bot")
      return null;
    return {
      env: this.env,
      sql: this.sql,
      storage: this.ctx.storage,
      account,
      stripe,
      notice: (title, event) => this.accountNotice(title, event),
    };
  }

  /** The billing page's state; null when billing is off or the account doesn't exist. */
  billingView(): Billing.View | null {
    const access = this.billingAccess();
    return access !== null ? BillingOps.view(access) : null;
  }

  /** Start Checkout for a plan (people and orgs; the gateway checked who may). */
  billingCheckout(
    o: Billing.CheckoutStart,
  ): Promise<Billing.Result<{ url: string }>> {
    return this.billing((access) => BillingOps.startCheckout(access, o));
  }

  /** A customer portal session for the account's recorded customer. */
  billingPortal(returnUrl: string): Promise<Billing.Result<{ url: string }>> {
    return this.billing((access) => BillingOps.startPortal(access, returnUrl));
  }

  /**
   * Accept one verified Stripe event (the webhook, billing/billing-service.ts): checked, recorded
   * and queued synchronously; the alarm applies it (billing-ops.ts applyEvent).
   */
  async acceptStripeEvent(
    ev: Billing.EventPointer,
  ): Promise<Billing.Result<Billing.Acceptance>> {
    const r = await this.billing(async (access) =>
      BillingOps.acceptEvent(access, ev),
    );
    if (r.ok && r.value.outcome === "queued")
      await QueueOps.scheduleNextAlarm({
        sql: this.sql,
        storage: this.ctx.storage,
      });
    return r;
  }

  /**
   * Cancel the account's Stripe subscriptions. Whatever deletes an account calls this first and
   * stops if it fails (external resources before state; githost has no account deletion yet).
   * With billing off there is nothing to cancel.
   */
  billingCancelForDeletion(): Promise<Billing.Result<{ canceled: string[] }>> {
    if (BillingStripe.stripeConfig(this.env) === undefined)
      return Promise.resolve({ ok: true, value: { canceled: [] } });
    return this.billing((access) => BillingOps.cancelForDeletion(access));
  }

  private async billing<T>(
    fn: (access: Billing.Access) => Promise<T>,
  ): Promise<Billing.Result<T>> {
    if (BillingStripe.stripeConfig(this.env) === undefined)
      return { ok: false, status: 404, error: "billing is not configured" };
    const access = this.billingAccess();
    if (access === null)
      return { ok: false, status: 404, error: "no such account" };
    try {
      return { ok: true, value: await fn(access) };
    } catch (e) {
      if (e instanceof Billing.Refusal)
        return { ok: false, status: e.status, error: e.message };
      if (e instanceof BillingStripe.StripeError) {
        console.error(
          "stripe (" +
            access.account.login +
            "): " +
            e.status +
            " " +
            e.message,
        );
        return { ok: false, status: 502, error: "Stripe: " + e.message };
      }
      throw e;
    }
  }
}

async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
