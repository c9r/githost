// The directory's accounts in D1, its source of truth (program projects/platform/notebooks/
// registry-design.md): logins with numeric ids, their tenants, and the flags listings show. Each
// write is one `write()` batch of the Query<T> pieces below (backend-d1): one subrequest, one
// transaction. `login_lc UNIQUE` decides a login; a create that loses a race gets a Conflict on it.

import { Conflict, primary, type Query, write } from "../d1";

export type AccountType = "User" | "Bot" | "Organization";

/** An account as writes check it: its id, login, type and owner, with the owner's type. */
export type AccountRef = {
  id: number;
  login: string;
  type: AccountType;
  owner: string | null;
  /** That owner's type (from its row: null when the owner has been renamed or deleted). */
  ownerType?: AccountType | null;
};

/** A new account's fields. */
export interface AccountDef {
  login: string;
  type: AccountType;
  owner?: string | undefined;
  siteAdmin?: boolean | undefined;
  /** V2: an agent's creator (undefined: a root). */
  creatorId?: number | undefined;
}

/** A row of the accounts export (docs/selfhost/backup.md). */
export interface AccountItem {
  name: string;
  id: number;
  type: AccountType;
  owner: string | null;
  siteAdmin: boolean;
  revoked: boolean;
  createdAt: number;
}

/** At most this many logins per lookup (callers page above it). */
export const MAX_LOGINS = 1000;

const lc = (s: string): string => s.toLowerCase();

// ---- queries ----

/** Accounts by login (any case), with the owner's type by a self-join. */
export function accountsQuery(logins: string[]): Query<AccountRef[]> {
  return {
    sql:
      "SELECT a.id, a.login, a.type, a.owner, o.type AS ownerType " +
      "FROM accounts a LEFT JOIN accounts o ON o.login_lc = lower(a.owner) " +
      "WHERE a.login_lc IN (SELECT lower(value) FROM json_each(?))",
    params: [JSON.stringify(logins.slice(0, MAX_LOGINS))],
  };
}

/** Claim a login: its id. Fails the batch with a UNIQUE on accounts.login_lc if it's taken. */
export function insertAccountQuery(
  a: AccountDef,
  at: number,
): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT INTO accounts (login_lc, login, type, owner, site_admin, created_at, creator_id) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "RETURNING id",
    params: [
      lc(a.login),
      a.login,
      a.type,
      a.owner ?? null,
      a.siteAdmin === true ? 1 : 0,
      at,
      a.type === "Bot" ? (a.creatorId ?? null) : null,
    ],
  };
}

/**
 * The new account's tenant row: its owner's tenant for an agent with a known owner, else its own
 * id (users and organizations are tenants of their own).
 */
export function insertAccountTenantQuery(
  login: string,
): Query<{ id: number; tenant: number }[]> {
  return {
    sql:
      "INSERT INTO account_tenants (id, tenant) " +
      "SELECT a.id, coalesce(CASE WHEN a.type = 'Bot' AND a.owner IS NOT NULL THEN " +
      "(SELECT t.tenant FROM accounts o JOIN account_tenants t ON t.id = o.id WHERE o.login_lc = lower(a.owner)) " +
      "END, a.id) " +
      "FROM accounts a WHERE a.login_lc = ? " +
      "RETURNING id, tenant",
    params: [lc(login)],
  };
}

/** A root account's own tenant. */
export function insertTenantQuery(
  login: string,
): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT OR IGNORE INTO tenants (id, kind) " +
      "SELECT a.id, CASE a.type WHEN 'Organization' THEN 'org' ELSE 'person' END " +
      "FROM accounts a JOIN account_tenants t ON t.id = a.id AND t.tenant = a.id " +
      "WHERE a.login_lc = ? " +
      "RETURNING id",
    params: [lc(login)],
  };
}

/** The three statements that make an account (in this order, in one batch). */
export function makeAccountQueries(
  a: AccountDef,
  at: number,
): [
  Query<{ id: number }[]>,
  Query<{ id: number; tenant: number }[]>,
  Query<{ id: number }[]>,
] {
  return [
    insertAccountQuery(a, at),
    insertAccountTenantQuery(a.login),
    insertTenantQuery(a.login),
  ];
}

function ownerOfQuery(
  login: string,
): Query<{ ownerId: number | null; ownerType: AccountType | null }[]> {
  return {
    sql:
      "SELECT o.id AS ownerId, o.type AS ownerType " +
      "FROM accounts a LEFT JOIN accounts o ON o.login_lc = lower(a.owner) " +
      "WHERE a.login_lc = ?",
    params: [lc(login)],
  };
}

function setRevokedQuery(
  login: string,
  revoked: boolean,
): Query<{ id: number }[]> {
  return {
    sql:
      "UPDATE accounts SET revoked = ? WHERE login_lc = ? AND revoked != ? " +
      "RETURNING id",
    params: [revoked ? 1 : 0, lc(login), revoked ? 1 : 0],
  };
}

function setCreatorQuery(
  logins: string[],
  creatorId: number,
): Query<{ id: number }[]> {
  return {
    sql:
      "UPDATE accounts SET creator_id = ? " +
      "WHERE type = 'Bot' AND login_lc IN (SELECT value FROM json_each(?)) AND creator_id IS NOT ? " +
      "RETURNING id",
    params: [creatorId, JSON.stringify(logins.map(lc)), creatorId],
  };
}

function setRetiredQuery(login: string, at: number): Query<{ id: number }[]> {
  return {
    sql:
      "UPDATE accounts SET revoked = 1, retired_at = coalesce(retired_at, ?) " +
      "WHERE login_lc = ? AND type = 'Bot' " +
      "RETURNING id",
    params: [at, lc(login)],
  };
}

interface AccountRow {
  name: string;
  id: number;
  type: AccountType;
  owner: string | null;
  site_admin: number;
  revoked: number;
  created_at: number;
}

function accountPageQuery(after: string, limit: number): Query<AccountRow[]> {
  return {
    sql:
      "SELECT login AS name, id, type, owner, site_admin, revoked, created_at " +
      "FROM accounts WHERE login_lc > lower(?) ORDER BY login_lc LIMIT ?",
    params: [after, Math.max(1, Math.min(limit, 500))],
  };
}

// ---- operations ----

/**
 * Claim a login (case-insensitive) with its numeric id, tenant and owner (provenance's
 * on_behalf_of), in one batch; undefined if the login is taken.
 */
export async function createAccountWithOwner(
  env: object,
  a: AccountDef,
): Promise<
  | {
      id: number;
      ownerId: number | undefined;
      ownerType: AccountType | undefined;
      tenant: number;
    }
  | undefined
> {
  try {
    const [[made], [t], , [o]] = await write(env, "accounts", [
      ...makeAccountQueries(a, Date.now()),
      ownerOfQuery(a.login),
    ] as const);
    if (made === undefined || t === undefined)
      throw new Error("account insert returned no row");
    return {
      id: made.id,
      tenant: t.tenant,
      ownerId: o?.ownerId ?? undefined,
      ownerType: o?.ownerType ?? undefined,
    };
  } catch (e) {
    if (e instanceof Conflict && e.on === "accounts.login_lc") return undefined;
    throw e;
  }
}

/**
 * Accounts by login (any case), as created, for a write that checks an account an earlier request
 * may just have made: on the primary, so a replica's lag can't hide it. One subrequest.
 */
export async function accountsForWrite(
  env: object,
  logins: string[],
): Promise<AccountRef[]> {
  if (logins.length === 0) return [];
  const [rows] = await primary(env, "accounts", [accountsQuery(logins)]);
  return rows;
}

/** Mark an account's credentials revoked (or live again) for listings: whether a row changed. */
export async function setRevoked(
  env: object,
  login: string,
  revoked: boolean,
): Promise<boolean> {
  const [rows] = await write(env, "accounts", [
    setRevokedQuery(login, revoked),
  ]);
  return rows.length > 0;
}

/** Agents that moved up to a new creator (their creator retired): how many changed. */
export async function setCreator(
  env: object,
  logins: string[],
  creatorId: number,
): Promise<number> {
  if (logins.length === 0) return 0;
  const [rows] = await write(env, "accounts", [
    setCreatorQuery(logins, creatorId),
  ]);
  return rows.length;
}

/** Mark an agent retired: revoked for listings, and retired_at for mentions. Never undone. */
export async function setRetired(
  env: object,
  login: string,
  at: number,
): Promise<boolean> {
  const [rows] = await write(env, "accounts", [setRetiredQuery(login, at)]);
  return rows.length > 0;
}

/**
 * Every account by login, a page at a time, for the accounts export (docs/selfhost/backup.md), on
 * the primary so the export misses nothing a write just made. At most 500 a call.
 */
export async function exportAccounts(
  env: object,
  after = "",
  limit = 500,
): Promise<AccountItem[]> {
  const [rows] = await primary(env, "accounts", [
    accountPageQuery(after, limit),
  ]);
  return rows.map((a) => ({
    name: a.name,
    id: a.id,
    type: a.type,
    owner: a.owner,
    siteAdmin: a.site_admin !== 0,
    revoked: a.revoked !== 0,
    createdAt: a.created_at,
  }));
}
