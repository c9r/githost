// The Account Domain's composing aspect: the account, one object per account, addressed by the id
// the directory issued (program projects/platform/notebooks/design/account.md). Users,
// organizations and agents are one Domain with a kind. An organization's membership, teams, base
// role and invitations are its Tenant's, never this Domain's.
//
// This file holds the aspect's entity types, the wire types of its routes (the contract its callers
// code against) and the Domain's Context.

import type * as Agents from "../agents/agents.ts";
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type * as Budget from "../budget/budget.ts";
import type { Env } from "../cloudflare.ts";
import type * as RateLimitMemory from "../ratelimit/ratelimit-memory.ts";
import type { Caller } from "../route-guard.ts";
import type * as Session from "../session/session.ts";

/** An account's address: the id the directory issued. Its object is `"a" + accountId`. */
interface AccountRef {
  readonly accountId: number;
}

type AccountType = "User" | "Organization" | "Bot";

/** What every kind of account's Def has. Its id comes from the directory before construction. */
interface AccountDefBase extends AccountRef {
  readonly login: string;
  readonly name: string;
  readonly siteAdmin: boolean;
}

/** A person. */
interface AccountUserDef extends AccountDefBase {
  readonly type: "User";
  readonly ownerId: null;
}

/** An organization. Its membership and policy are its Tenant's. */
interface AccountOrganizationDef extends AccountDefBase {
  readonly type: "Organization";
  readonly ownerId: null;
}

/** An agent, owned by a person or an organization, fixed at creation. */
interface AccountBotDef extends AccountDefBase {
  readonly type: "Bot";
  readonly ownerId: number;
}

/** What defines an account, by its kind. */
type AccountDef = AccountUserDef | AccountOrganizationDef | AccountBotDef;

/** What every kind's Val adds to its Def. */
interface AccountValFields {
  readonly bio: string;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
  /**
   * An agent made as a placeholder for an identity from before githost (POST /agents/placeholders):
   * retired from the start, and never revived or empowered. Its `createdAt` is the identity's, shown
   * only; when it was really made is its audit log's. False for everyone else.
   */
  readonly placeholder: boolean;
}

/** The whole account: what the account itself, its person owner and an administrator see. */
type AccountVal = AccountDef & AccountValFields;

/** What anyone may see of an account. */
interface AccountPublicView {
  readonly accountId: number;
  readonly login: string;
  readonly type: AccountType;
  readonly name: string;
  readonly bio: string;
  readonly createdAt: number;
  readonly retiredAt: number | null;
  /** An agent's owner (a person or an organization); null for everyone else. */
  readonly ownerId: number | null;
  /** When the account was revoked (an agent stopped by its owner); null while it isn't. */
  readonly revokedAt: number | null;
  /** A site administrator: shown to anyone, as GitHub's `site_admin` is. A display copy, never authority. */
  readonly siteAdmin: boolean;
  /** An imported identity's placeholder (AccountValFields), so it reads as what it is. */
  readonly placeholder: boolean;
}

/**
 * POST / (construction), from auth's own create. The id and login were claimed in the directory
 * first. siteAdmin is never set at construction; the first administrator's claim sets it after.
 */
type AccountCreateBody =
  | {
      readonly accountId: number;
      readonly login: string;
      readonly type: "User";
      readonly name: string;
      /** The profile's bio from the start (a site administrator's, a restore's); "" when absent. */
      readonly bio?: string | undefined;
    }
  | {
      readonly accountId: number;
      readonly login: string;
      readonly type: "Organization";
      readonly name: string;
      /** Its description from the start; "" when absent. */
      readonly bio?: string | undefined;
      /**
       * The person creating it, who becomes its owner as its Tenant is constructed; null for one
       * with no owner yet: the built-in acceptance org, or one a site administrator makes (a
       * restore's, whose owners come back after it). auth decides; only auth constructs.
       */
      readonly firstOwner: number | null;
    }
  | {
      readonly accountId: number;
      readonly login: string;
      readonly type: "Bot";
      readonly name: string;
      readonly ownerId: number;
      /** The agent's grant (null: unrestricted), delivered to its home at version 0. */
      readonly grant: Agents.Grant | null;
      /** A person's choice it's held to (#105): its maker's, or its person's grant; null or absent: none. */
      readonly chosen?: Agents.Chosen | null | undefined;
      /** Who made it: its person owner, or another of the owner's agents. */
      readonly creatorId: number;
      /** Its chain, creator first, up to the root (at most lib's MAX_CLAIMS_CHAIN). */
      readonly chain: readonly number[];
      /** The budget it starts with, in micro-dollars; null or absent: none. */
      readonly budget?: number | null | undefined;
      /** The budget it spends from without one of its own: its maker's, when an agent made it. */
      readonly budgetId?: number | undefined;
      /** A placeholder's (its owner's POST /agents/placeholders): no grant, no budget, retired at once. */
      readonly placeholder?: AccountPlaceholder | undefined;
    };

/** How a placeholder is made: the identity's own time, shown, and who really made it, recorded. */
interface AccountPlaceholder {
  /** The identity's creation, shown as the account's: never after it was really made. */
  readonly createdAt: number;
  /** Who made it: an owner of its organization, or one of its agents with agents: write. */
  readonly by: number;
}

/** PATCH /: the fields a profile change may name; an absent one is unchanged. */
interface AccountProfileChange {
  readonly name?: string | undefined;
  readonly bio?: string | undefined;
}

/** GET /: everything for the account itself, its person owner or an administrator; else the public view. */
type AccountView = AccountVal | AccountPublicView;

/**
 * GET /whoami: the caller's own account, its current session and its budget, in one answer from the
 * one object that holds all three (mcp's whoami tool). Only the account itself asks it.
 */
interface AccountWhoAmI {
  readonly account: AccountVal;
  /** An agent's current session; null for a person, or an agent with none. */
  readonly session: Session.View | null;
  /** An agent's budget; null for a person. */
  readonly budget: Budget.State | null;
  /**
   * An agent's grant, the most it may do wherever it acts: `grant` null is its whole reach. Null for
   * a person, who has none. So an agent sees the wall before it meets it.
   */
  readonly grant: Agents.GrantView | null;
}

/** The Domain's state for one invocation (backend-types): what every aspect's ops read and write. */
interface AccountContext {
  readonly env: Env;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  /** This object's name, `a<accountId>`, from its row: the runtime may start it without one. */
  readonly selfName: string;
  /** The account row: every write that changes it reassigns it. */
  entity: AccountVal;
  /** The queued message running now, if any (lib's actor queue). */
  activeStream: AbortController | undefined;
  /** The rate limits' buckets, leases and caps, held for this wake (ratelimit-memory.ts). */
  readonly rate: RateLimitMemory.Memory;
}

/** The Context, and who is calling (route-guard.ts): what a route's ops take. */
interface AccountContextAccess {
  readonly context: AccountContext;
  readonly caller: Caller;
  /** The request's id, carried into the seals it signs. */
  readonly rid: string;
  /**
   * Who the caller is to this agent, as another object said it during this request, by question
   * (AccountOps.askOnce). Only a read that judges several things at once sets it (GET /page): a
   * change judges with an answer of its own.
   */
  readonly asked?: Map<string, Promise<unknown>>;
}

/** GET /site-admin: whether this account is a site administrator (auth's own check). */
interface AccountSiteAdmin {
  readonly siteAdmin: boolean;
}

/** The SQL row: siteAdmin as 0 or 1. */
type AccountRow = {
  readonly accountId: number;
  readonly login: string;
  readonly type: AccountType;
  readonly name: string;
  readonly bio: string;
  readonly siteAdmin: number;
  readonly ownerId: number | null;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
  readonly placeholder: number;
};

function fromAccountRow(row: AccountRow): AccountVal {
  const base = {
    accountId: row.accountId,
    login: row.login,
    name: row.name,
    bio: row.bio,
    siteAdmin: row.siteAdmin !== 0,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    retiredAt: row.retiredAt,
    placeholder: row.placeholder !== 0,
  };
  // The table's CHECK ties ownerId to Bot; a row that breaks it is a bug, not a kind.
  if (row.type === "Bot" && row.ownerId !== null)
    return { ...base, type: "Bot", ownerId: row.ownerId };
  if (row.type !== "Bot" && row.ownerId === null)
    return { ...base, type: row.type, ownerId: null };
  throw new Error("account: a row whose owner doesn't match its kind");
}

/** The prefix of an Account object's name, and of its entry in a seal's `aud`. */
const ACCOUNT_NAME_PREFIX = "a";

/** The object name (and `aud` entry) of the account `ref`. */
function accountObjectName(ref: AccountRef): string {
  return ACCOUNT_NAME_PREFIX + String(ref.accountId);
}

/** The most characters of a profile's name and bio (main's). */
const MAX_NAME = 200;
const MAX_BIO = 160;

export type {
  AccountRow as Row,
  AccountRef as Ref,
  AccountType as Type,
  AccountDef as Def,
  AccountUserDef as UserDef,
  AccountOrganizationDef as OrganizationDef,
  AccountBotDef as BotDef,
  AccountValFields as ValFields,
  AccountVal as Val,
  AccountPublicView as PublicView,
  AccountCreateBody as CreateBody,
  AccountPlaceholder as Placeholder,
  AccountProfileChange as ProfileChange,
  AccountView as View,
  AccountWhoAmI as WhoAmI,
  AccountContext as Context,
  AccountContextAccess as ContextAccess,
  AccountSiteAdmin as SiteAdmin,
};
export {
  fromAccountRow as fromRow,
  ACCOUNT_NAME_PREFIX as NAME_PREFIX,
  accountObjectName as objectName,
  MAX_NAME,
  MAX_BIO,
};
