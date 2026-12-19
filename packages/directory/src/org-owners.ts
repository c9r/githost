// Each organization's owners (migration 0016): a copy of its Tenant's member rows, written by the
// Tenant as they change, and what it's for: whether any owner of an organization can still act. An
// owner acts while they're a person whose account is neither revoked nor retired, which the
// directory knows (accounts.revoked, marked before a revoke answers) and a Tenant doesn't.

import { primary, write, type Query, type Reads, type Writer } from "./d1.ts";
import { MAX_LOOKUP } from "./read.ts";

/** An organization, as these reads name it. */
export interface NamedOrg {
  readonly id: number;
  readonly login: string;
}

/** Some organizations with no owner who can act. */
export interface OrgsWithoutOwner {
  readonly organizations: readonly NamedOrg[];
  /** There are more than these. */
  readonly more: boolean;
  /** False while some organization's owners aren't copied here yet, so one may be missing. */
  readonly complete: boolean;
}

/** A statement whose rows are `T`. */
const statement = <T>(q: Query<T>): Query<T> => q;

/** The account `alias` is a person who can act. */
const acts = (alias: string): string =>
  `${alias}.type = 'User' AND ${alias}.revoked = 0 AND ${alias}.retired_at IS NULL`;

const COMPLETE: Query<{ complete: number }[]> = {
  sql: "SELECT NOT EXISTS (SELECT 1 FROM org_owners_told WHERE at IS NULL) AS complete",
  params: [],
};

/**
 * An organization's owners are these, as of `at` (its Tenant's clock; an older telling that arrives
 * late changes nothing). One subrequest.
 */
export async function setOrgOwners(
  w: Writer,
  orgId: number,
  ownerIds: readonly number[],
  at: number,
): Promise<void> {
  const ids = JSON.stringify(ownerIds);
  const newer =
    "EXISTS (SELECT 1 FROM org_owners_told WHERE org_id = ? AND (at IS NULL OR at < ?))";
  await write(w, [
    {
      sql:
        "DELETE FROM org_owners WHERE org_id = ? " +
        "AND account_id NOT IN (SELECT value FROM json_each(?)) AND " +
        newer,
      params: [orgId, ids, orgId, at],
    },
    {
      sql:
        "INSERT OR IGNORE INTO org_owners (account_id, org_id) " +
        "SELECT value, ? FROM json_each(?) WHERE " +
        newer,
      params: [orgId, ids, orgId, at],
    },
    {
      sql: "UPDATE org_owners_told SET at = ? WHERE org_id = ? AND (at IS NULL OR at < ?)",
      params: [at, orgId, at],
    },
  ]);
}

/**
 * Of `ids`, those who can act as an owner, at most MAX_LOOKUP of them: read on the primary, since a
 * change is decided from it. One subrequest, however many ids; none for none.
 */
export async function ownersWhoAct(
  r: Reads,
  ids: readonly number[],
): Promise<ReadonlySet<number>> {
  if (ids.length === 0) return new Set();
  const [rows] = await primary(r, [
    statement<{ id: number }[]>({
      sql:
        "SELECT a.id FROM accounts a WHERE a.id IN (SELECT value FROM json_each(?)) AND " +
        acts("a") +
        " LIMIT ?",
      params: [JSON.stringify(ids), MAX_LOOKUP],
    }),
  ] as const);
  return new Set(rows.map((x) => x.id));
}

/**
 * The organizations `accountId` owns that no other owner can act for: those a revoke of it leaves
 * without one, asked before it or after. Newest first. On the primary, after the revoke's own mark,
 * so of two owners revoked at once at least the later to ask is told. One subrequest.
 */
export async function ownedAlone(
  r: Reads,
  accountId: number,
): Promise<OrgsWithoutOwner> {
  const [rows, [state]] = await primary(r, [
    statement<NamedOrg[]>({
      sql:
        "SELECT g.id, g.login FROM org_owners o JOIN accounts g ON g.id = o.org_id " +
        "WHERE o.account_id = ? AND g.retired_at IS NULL AND NOT EXISTS (" +
        "SELECT 1 FROM org_owners x JOIN accounts p ON p.id = x.account_id " +
        "WHERE x.org_id = o.org_id AND x.account_id != o.account_id AND " +
        acts("p") +
        ") ORDER BY g.id DESC LIMIT ?",
      params: [accountId, MAX_LOOKUP + 1],
    }),
    COMPLETE,
  ] as const);
  return {
    organizations: rows.slice(0, MAX_LOOKUP),
    more: rows.length > MAX_LOOKUP,
    complete: state?.complete === 1,
  };
}

/**
 * The organizations with no owner who can act, newest first, with ids before `before` (null: from
 * the newest), at most `limit` (≤ MAX_LOOKUP). One subrequest.
 */
export async function orgsWithoutOwner(
  r: Reads,
  before: number | null,
  limit: number,
): Promise<OrgsWithoutOwner> {
  const n = Math.min(limit, MAX_LOOKUP);
  const [rows, [state]] = await primary(r, [
    statement<NamedOrg[]>({
      sql:
        "SELECT g.id, g.login FROM org_owners_told t JOIN accounts g ON g.id = t.org_id " +
        "WHERE t.at IS NOT NULL AND g.retired_at IS NULL" +
        (before === null ? "" : " AND t.org_id < ?") +
        " AND NOT EXISTS (SELECT 1 FROM org_owners x JOIN accounts p ON p.id = x.account_id " +
        "WHERE x.org_id = t.org_id AND " +
        acts("p") +
        ") ORDER BY t.org_id DESC LIMIT ?",
      params: before === null ? [n + 1] : [before, n + 1],
    }),
    COMPLETE,
  ] as const);
  return {
    organizations: rows.slice(0, n),
    more: rows.length > n,
    complete: state?.complete === 1,
  };
}

/**
 * Some organizations whose owners aren't copied here yet, at most `limit`, for their Tenants to be
 * asked. Picked at random, so one whose Tenant never answers doesn't hold back the rest.
 */
export async function orgsUntold(
  r: Reads,
  limit: number,
): Promise<readonly number[]> {
  const [rows] = await primary(r, [
    statement<{ id: number }[]>({
      sql: "SELECT org_id AS id FROM org_owners_told WHERE at IS NULL ORDER BY random() LIMIT ?",
      params: [limit],
    }),
  ] as const);
  return rows.map((x) => x.id);
}
