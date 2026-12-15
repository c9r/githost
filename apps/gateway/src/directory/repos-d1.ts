// The directory's repositories in D1, its source of truth (program projects/platform/notebooks/
// registry-design.md): names with numeric ids, their tenants and visibility. A create or delete
// spans D1 and the Repo DO, so its row says how far it got (`pending` until the DO is set up,
// `deleting` until the DO is gone) and the sweep (src/directory/sweep.ts) finishes what a request
// left. Each write is one `write()` batch of the Query<T> pieces below (backend-d1).

import { Conflict, primary, type Query, Refused, refuse, write } from "../d1";
import { accountsForWrite, type AccountRef } from "./accounts-d1";

const lc = (s: string): string => s.toLowerCase();

/** The repository row this batch just inserted: by its name and time, and the table's last id. */
const MADE_REPO =
  "SELECT id FROM repos WHERE full_name_lc = ? AND created_at = ? " +
  "AND id = (SELECT seq FROM sqlite_sequence WHERE name = 'repos')";

/** A repository whose create or delete didn't finish (the sweep's view of it). */
export interface UnsettledRepo {
  id: number;
  full_name_lc: string;
  handle: string;
  state: "pending" | "deleting";
  /** The owner's login, id and type (type null once the owner is gone). */
  owner: string;
  owner_id: number;
  owner_type: "User" | "Bot" | "Organization" | null;
}

/**
 * Rows the sweep reads per run. Its calls are bounded apart from this (SWEEP_CALLS, sweep.ts): a
 * pending row costs one, a deleting one one or two.
 */
export const SWEEP_ROWS = 12;
/** How long a create or delete may take before the sweep finishes it. */
export const SWEEP_AFTER_MS = 5 * 60_000;

// ---- queries ----

/**
 * The batch refuses ("stale") unless every account read before it still has the id, login, type
 * and owner it was read with: what a create decided from can't change under it.
 */
function unchangedQuery(read: AccountRef[]): Query<{ reason: string }[]> {
  return refuse(
    "stale",
    "EXISTS (SELECT 1 FROM json_each(?) b WHERE NOT EXISTS (" +
      "SELECT 1 FROM accounts a WHERE a.id = b.value->>0 AND a.login_lc = b.value->>1 " +
      "AND a.type = b.value->>2 AND a.owner IS b.value->>3))",
    [JSON.stringify(read.map((a) => [a.id, lc(a.login), a.type, a.owner]))],
  );
}

/**
 * Insert the repository, `pending`, if the owner has fewer than `max` (none: no limit). Counted in
 * the insert itself, so two concurrent creates can't both pass. A taken name fails the batch with
 * a UNIQUE (full_name_lc, handle, or owner_id with name_lc).
 */
function insertRepoQuery(r: {
  full: string;
  owner: AccountRef;
  name: string;
  handle: string;
  at: number;
  max: number | undefined;
}): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT INTO repos (full_name_lc, owner, owner_id, name, name_lc, handle, created_at, state, at) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ? " +
      "WHERE ? IS NULL OR (SELECT count(*) FROM repos WHERE owner_id = ?) < ? " +
      "RETURNING id",
    params: [
      r.full,
      r.owner.login,
      r.owner.id,
      r.name,
      lc(r.name),
      r.handle,
      r.at,
      r.at,
      r.max ?? null,
      r.owner.id,
      r.max ?? 0,
    ],
  };
}

function insertRepoVisQuery(
  full: string,
  at: number,
  isPublic: boolean,
): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT OR REPLACE INTO repo_vis (id, seq, public) " +
      "SELECT id, 0, ? FROM (" +
      MADE_REPO +
      ") RETURNING id",
    params: [isPublic ? 1 : 0, full, at],
  };
}

/** Search facts are public repositories' only (a private one's are its tenant's). */
function insertRepoFactsQuery(
  full: string,
  at: number,
  name: string,
  isPublic: boolean,
): Query<{ id: number }[]> {
  return {
    sql:
      "INSERT OR REPLACE INTO repo_facts (id, name) " +
      "SELECT id, ? FROM (" +
      MADE_REPO +
      ") WHERE ? RETURNING id",
    params: [name, full, at, isPublic ? 1 : 0],
  };
}

function insertRepoTenantQuery(
  full: string,
  at: number,
  ownerId: number,
): Query<{ id: number; tenant: number }[]> {
  return {
    sql:
      "INSERT OR REPLACE INTO repo_tenants (id, tenant) " +
      "SELECT r.id, coalesce((SELECT tenant FROM account_tenants WHERE id = ?), ?) FROM (" +
      MADE_REPO +
      ") r RETURNING id, tenant",
    params: [ownerId, ownerId, full, at],
  };
}

function settleQuery(id: number, at: number): Query<{ id: number }[]> {
  return {
    sql:
      "UPDATE repos SET state = 'ready', at = ? WHERE id = ? AND state = 'pending' " +
      "RETURNING id",
    params: [at, id],
  };
}

function markDeletingQuery(
  fullLc: string,
  at: number,
): Query<{ id: number; handle: string }[]> {
  return {
    sql:
      "UPDATE repos SET state = 'deleting', at = ? " +
      "WHERE full_name_lc = ? AND state IN ('ready', 'deleting') " +
      "RETURNING id, handle",
    params: [at, fullLc],
  };
}

function unmarkDeletingQuery(id: number): Query<{ id: number }[]> {
  return {
    sql:
      "UPDATE repos SET state = 'ready' WHERE id = ? AND state = 'deleting' " +
      "RETURNING id",
    params: [id],
  };
}

function deleteRepoQuery(id: number): Query<{ handle: string }[]> {
  return {
    sql: "DELETE FROM repos WHERE id = ? RETURNING handle",
    params: [id],
  };
}

function deleteRepoRowsQuery(
  table: "repo_facts" | "repo_tenants" | "repo_vis",
  id: number,
): Query<{ id: number }[]> {
  // `table` is one of three constants.
  return {
    sql: "DELETE FROM " + table + " WHERE id = ? RETURNING id",
    params: [id],
  };
}

function unsettledQuery(
  state: "pending" | "deleting",
  before: number,
): Query<UnsettledRepo[]> {
  return {
    sql:
      "SELECT r.id, r.full_name_lc, r.handle, r.state, r.owner, r.owner_id, a.type AS owner_type " +
      "FROM repos r LEFT JOIN accounts a ON a.id = r.owner_id " +
      "WHERE r.state = ? AND r.at < ? ORDER BY r.at LIMIT ?",
    params: [state, before, SWEEP_ROWS],
  };
}

function ownerTenantQuery(ownerId: number): Query<{ tenant: number }[]> {
  return {
    sql: "SELECT tenant FROM account_tenants WHERE id = ?",
    params: [ownerId],
  };
}

// ---- operations ----

/**
 * Claim `owner/name` for a new repository, `pending` until its Repo DO is set up (`settleRepo`).
 * The owner and grantees are read on the primary first, checked here (`ownedBy`), and bound by id
 * in the one write batch, which refuses if any of them changed since; it's then read again, once.
 * Returns its id, the owner's account, tenant and grantees, or why not.
 */
export async function createRepo(
  env: object,
  r: {
    owner: string;
    name: string;
    handle: string;
    grantees: string[];
    /** The most repositories the owner may have (its plan, src/plans); none when absent. */
    max?: number | undefined;
    /** Threat review H6: the grants may name only agents these accounts own. */
    ownedBy?: { logins: string[]; ownerless: boolean } | undefined;
    visibility: "private" | "public";
  },
): Promise<
  | { id: number; owner: AccountRef; tenant: number; grantees: AccountRef[] }
  | { error: "exists" | "no owner" | "limit" }
  | { error: "not owned"; logins: string[] }
> {
  for (let attempt = 0; ; attempt++) {
    const read = await accountsForWrite(env, [r.owner, ...r.grantees]);
    const by = new Map(read.map((a) => [lc(a.login), a]));
    const o = by.get(lc(r.owner));
    if (o === undefined) return { error: "no owner" };
    if (r.ownedBy !== undefined) {
      const own = new Set(r.ownedBy.logins.map(lc));
      const ownerless = r.ownedBy.ownerless;
      const bad = r.grantees.filter((g) => {
        const a = by.get(lc(g));
        // An agent with no owner (only administrators make them) is the site's: its keeper may add it.
        if (a?.type === "Bot" && a.owner === null) return !ownerless;
        return (
          a === undefined ||
          a.type !== "Bot" ||
          a.owner === null ||
          !own.has(lc(a.owner))
        );
      });
      if (bad.length > 0) return { error: "not owned", logins: bad };
    }
    const grantees = r.grantees
      .map((g) => by.get(lc(g)))
      .filter((a) => a !== undefined);
    const full = lc(o.login + "/" + r.name);
    const at = Date.now();
    const isPublic = r.visibility === "public";
    try {
      const [, made, , , , [t]] = await write(env, "accounts", [
        unchangedQuery([o, ...grantees]),
        insertRepoQuery({
          full,
          owner: o,
          name: r.name,
          handle: r.handle,
          at,
          max: r.max,
        }),
        insertRepoVisQuery(full, at, isPublic),
        insertRepoFactsQuery(full, at, r.name, isPublic),
        insertRepoTenantQuery(full, at, o.id),
        ownerTenantQuery(o.id),
      ] as const);
      const id = made[0]?.id;
      if (id === undefined) return { error: "limit" };
      return { id, owner: o, tenant: t?.tenant ?? o.id, grantees };
    } catch (e) {
      if (
        e instanceof Conflict &&
        (e.on === "repos.full_name_lc" ||
          e.on === "repos.handle" ||
          e.on === "repos.owner_id, repos.name_lc")
      )
        return { error: "exists" };
      if (e instanceof Refused && e.reason === "stale" && attempt === 0)
        continue;
      throw e;
    }
  }
}

/** A created repository's Repo DO is set up: it's `ready`. One statement. */
export async function settleRepo(env: object, id: number): Promise<void> {
  await write(env, "accounts", [settleQuery(id, Date.now())]);
}

/**
 * A repository is being deleted: `deleting` until its Repo DO is gone and `releaseRepo` drops its
 * rows (the sweep finishes one whose request ended first). Its id and handle, or undefined.
 */
export async function markDeleting(
  env: object,
  fullLc: string,
): Promise<{ id: number; handle: string } | undefined> {
  const [rows] = await write(env, "accounts", [
    markDeletingQuery(fullLc, Date.now()),
  ]);
  return rows[0];
}

/** The Repo DO refused to delete (busy): the repository stands, `ready` again. */
export async function unmarkDeleting(env: object, id: number): Promise<void> {
  await write(env, "accounts", [unmarkDeletingQuery(id)]);
}

/**
 * Release a repository's name: its row, its search facts and visibility (a recreated repository's
 * Repo DO counts from 1 again) and its tenant row, in one batch. The handle it went by, or undefined.
 */
export async function releaseRepo(
  env: object,
  id: number,
): Promise<string | undefined> {
  const [gone] = await write(env, "accounts", releaseQueries(id));
  return gone[0]?.handle;
}

function releaseQueries(
  id: number,
): readonly [
  Query<{ handle: string }[]>,
  Query<{ id: number }[]>,
  Query<{ id: number }[]>,
  Query<{ id: number }[]>,
] {
  return [
    deleteRepoQuery(id),
    deleteRepoRowsQuery("repo_facts", id),
    deleteRepoRowsQuery("repo_tenants", id),
    deleteRepoRowsQuery("repo_vis", id),
  ];
}

/** The sweep's write: settle some repositories and release others, in one batch. */
export async function finishRepos(
  env: object,
  settle: readonly number[],
  release: readonly number[],
): Promise<void> {
  if (settle.length === 0 && release.length === 0) return;
  const at = Date.now();
  await write(env, "accounts", [
    ...settle.map((id) => settleQuery(id, at)),
    ...release.flatMap((id) => releaseQueries(id)),
  ]);
}

/** Creates and deletes that didn't finish within SWEEP_AFTER_MS, oldest first, ≤ SWEEP_ROWS. */
export async function unsettledRepos(
  env: object,
  now: number,
): Promise<UnsettledRepo[]> {
  const before = now - SWEEP_AFTER_MS;
  const [pending, deleting] = await primary(env, "accounts", [
    unsettledQuery("pending", before),
    unsettledQuery("deleting", before),
  ] as const);
  return [...pending, ...deleting].slice(0, SWEEP_ROWS);
}

/** The repository whose storage key is `r<id>`: its full name, lowercased (its Repo DO's name). */
export async function repoOfStorage(
  env: object,
  key: string,
): Promise<string | undefined> {
  const id = /^r(\d+)$/.exec(key)?.[1];
  if (id === undefined) return undefined;
  const [rows] = await primary(env, "accounts", [
    fullNameQuery(Number(id)),
  ] as const);
  return rows[0]?.full_name_lc;
}

function fullNameQuery(id: number): Query<{ full_name_lc: string }[]> {
  return { sql: "SELECT full_name_lc FROM repos WHERE id = ?", params: [id] };
}
