// Repo's tables in the directory (program design/directory.md): repos, repo_redirects,
// repo_tenants and agent_reach. repo is their one writer, and this its one module. A create or delete spans D1
// and the Repo DO, so a row says how far it got: `pending` until the DO is set up (claimRepo, then
// settleRepo), `deleting` until the DO is gone (markDeleting, then releaseRepo). The sweep finishes
// what a request left. A repository in its restore window is `deleted` (markDeleted): its name
// is held and only its owner's deleted list shows it, until restoreRepo makes it ready again or
// repo's purge releases it (releaseRepo). The sweep leaves deleted rows alone. Every call is keyed
// by id and idempotent: at-least-once sagas repeat them, and a newer repository under the same name
// has another id, so it's never touched.

import {
  primary,
  refuse,
  write,
  type Query,
  type Reads,
  type Writer,
} from "./d1.ts";

/** Rows the sweep reads a run, and so the most Repo DO calls it makes (one each). */
export const SWEEP_ROWS = 12;
/** How long a create or delete may take before the sweep finishes it. */
export const SWEEP_AFTER_MS = 5 * 60_000;

const lc = (s: string): string => s.toLowerCase();

/** The row this batch's claim inserted: by its name, and the table's last id (none if it didn't). */
const CLAIMED =
  "SELECT id, owner_id FROM repos WHERE owner_id = ? AND name_lc = ? " +
  "AND id = (SELECT seq FROM sqlite_sequence WHERE name = 'repos')";

/** A statement whose rows are `T`. */
const statement = <T>(q: Query<T>): Query<T> => q;

// ---- queries ----

function settleQuery(
  ids: readonly number[],
  at: number,
): Query<{ id: number }[]> {
  return {
    sql:
      "UPDATE repos SET state = 'ready', at = ? " +
      "WHERE id IN (SELECT value FROM json_each(?)) AND state = 'pending' RETURNING id",
    params: [at, JSON.stringify(ids)],
  };
}

/**
 * Release rows by id: redirects, tenant, then the row, each only while the row isn't `ready`, so a
 * release that runs late (the sweep, after a request settled it) can't drop a live repository.
 */
function releaseQueries(
  ids: readonly number[],
): readonly [
  Query<{ repo_id: number }[]>,
  Query<{ id: number }[]>,
  Query<{ id: number }[]>,
] {
  const json = JSON.stringify(ids);
  const unsettled =
    "SELECT value FROM json_each(?) WHERE NOT EXISTS " +
    "(SELECT 1 FROM repos WHERE id = value AND state = 'ready')";
  return [
    {
      sql:
        "DELETE FROM repo_redirects WHERE repo_id IN (" +
        unsettled +
        ") RETURNING repo_id",
      params: [json],
    },
    {
      sql:
        "DELETE FROM repo_tenants WHERE id IN (" + unsettled + ") RETURNING id",
      params: [json],
    },
    {
      sql:
        "DELETE FROM repos WHERE id IN (SELECT value FROM json_each(?)) " +
        "AND state != 'ready' RETURNING id",
      params: [json],
    },
  ];
}

// ---- operations ----

/** A claim the directory refused: no live owner, or the owner is at its plan's limit. */
export type ClaimRefused = { readonly error: "no owner" | "limit" };

/**
 * Claim `name` under `ownerId` for a new repository, `pending` (invisible to reads) until its Repo
 * DO is set up and `settleRepo` makes it ready. Its tenant is the owner's, read from
 * account_tenants in the same statement; a redirect at the name ends. `max` (the owner's plan) is
 * counted in the insert itself, so two concurrent claims can't both pass it. One subrequest.
 * Throws Conflict (on repos.owner_id, repos.name_lc) when the name is taken, with nothing written.
 */
export async function claimRepo(
  w: Writer,
  c: { ownerId: number; name: string; max?: number | undefined },
  at = Date.now(),
): Promise<{ id: number; tenant: number } | ClaimRefused> {
  const n = lc(c.name);
  const [[made], [t], , [owner]] = await write(w, [
    statement<{ id: number }[]>({
      sql:
        "INSERT INTO repos (owner_id, name, name_lc, created_at, state, at) " +
        "SELECT a.id, ?, ?, ?, 'pending', ? FROM accounts a WHERE a.id = ? AND a.retired_at IS NULL " +
        "AND (? IS NULL OR (SELECT count(*) FROM repos WHERE owner_id = a.id AND state != 'deleted') < ?) " +
        "RETURNING id",
      params: [c.name, n, at, at, c.ownerId, c.max ?? null, c.max ?? 0],
    }),
    statement<{ id: number; tenant: number }[]>({
      // A root account is its own tenant, so an account with no row still has one.
      sql:
        "INSERT INTO repo_tenants (id, tenant) " +
        "SELECT r.id, coalesce(t.tenant, r.owner_id) FROM (" +
        CLAIMED +
        ") r LEFT JOIN account_tenants t ON t.id = r.owner_id RETURNING id, tenant",
      params: [c.ownerId, n],
    }),
    // Only once the claim is in, so a refused claim leaves the redirect.
    statement<{ repo_id: number }[]>({
      sql:
        "DELETE FROM repo_redirects WHERE owner_id = ? AND name_lc = ? AND EXISTS (" +
        CLAIMED +
        ") RETURNING repo_id",
      params: [c.ownerId, n, c.ownerId, n],
    }),
    statement<{ live: number }[]>({
      sql: "SELECT count(*) AS live FROM accounts WHERE id = ? AND retired_at IS NULL",
      params: [c.ownerId],
    }),
  ] as const);
  if (made !== undefined && t !== undefined)
    return { id: made.id, tenant: t.tenant };
  return { error: owner?.live === 1 ? "limit" : "no owner" };
}

/** A repository's wiki row: its id and state, or none yet. */
export interface WikiRow {
  readonly id: number;
  readonly state: "pending" | "ready" | "deleting" | "deleted";
}

/**
 * Claim the wiki of ready repository `parentId` (program#395): a row named `<its name>.wiki` under
 * its owner, `pending` until its Repo DO is set up (settleRepo), paid for by the parent's tenant,
 * and `wiki_of` the parent. Its name and owner are the parent's as the directory holds them now,
 * read in the insert itself. A redirect at the name ends. One subrequest. Undefined when the parent
 * isn't a ready repository (or is itself a wiki). Throws Conflict when it already has a wiki (read
 * it with wikiOf), with nothing written.
 */
export async function claimWiki(
  w: Writer,
  parentId: number,
  at = Date.now(),
): Promise<{ id: number; tenant: number; name: string } | undefined> {
  const mine =
    "SELECT id FROM repos WHERE wiki_of = ? AND state = 'pending' AND created_at = ?";
  const [[made], [t]] = await write(w, [
    statement<{ id: number; name: string }[]>({
      sql:
        "INSERT INTO repos (owner_id, name, name_lc, created_at, state, at, wiki_of) " +
        "SELECT p.owner_id, p.name || '.wiki', p.name_lc || '.wiki', ?, 'pending', ?, p.id " +
        "FROM repos p WHERE p.id = ? AND p.state = 'ready' AND p.wiki_of IS NULL " +
        "RETURNING id, name",
      params: [at, at, parentId],
    }),
    statement<{ id: number; tenant: number }[]>({
      sql:
        "INSERT INTO repo_tenants (id, tenant) " +
        "SELECT w.id, t.tenant FROM repos w JOIN repo_tenants t ON t.id = w.wiki_of " +
        "WHERE w.id IN (" +
        mine +
        ") RETURNING id, tenant",
      params: [parentId, at],
    }),
    statement<{ repo_id: number }[]>({
      sql:
        "DELETE FROM repo_redirects WHERE (owner_id, name_lc) IN " +
        "(SELECT owner_id, name_lc FROM repos WHERE id IN (" +
        mine +
        ")) RETURNING repo_id",
      params: [parentId, at],
    }),
  ] as const);
  if (made === undefined || t === undefined) return undefined;
  return { id: made.id, tenant: t.tenant, name: made.name };
}

/** Repository `parentId`'s wiki row, read from the primary, or undefined when it has none. One subrequest. */
export async function wikiOf(
  r: Reads,
  parentId: number,
): Promise<WikiRow | undefined> {
  const [rows] = await primary(r, [
    statement<WikiRow[]>({
      sql: "SELECT id, state FROM repos WHERE wiki_of = ?",
      params: [parentId],
    }),
  ] as const);
  return rows[0];
}

/** The Repo DO is set up: pending becomes ready. One subrequest. Whether it changed. */
export async function settleRepo(
  w: Writer,
  id: number,
  at = Date.now(),
): Promise<boolean> {
  const [rows] = await write(w, [settleQuery([id], at)]);
  return rows.length > 0;
}

/**
 * A delete begins: ready becomes deleting, and the name stays taken until `releaseRepo`. One
 * subrequest. Whether it changed (a repeated call doesn't, and doesn't restart the sweep's clock).
 */
export async function markDeleting(
  w: Writer,
  id: number,
  at = Date.now(),
): Promise<boolean> {
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql: "UPDATE repos SET state = 'deleting', at = ? WHERE id = ? AND state = 'ready' RETURNING id",
      params: [at, id],
    }),
  ]);
  return rows.length > 0;
}

/**
 * A repository enters its restore window, its wiki with it: ready becomes deleted, its name held, every read but
 * deletedRepos blind to it. `at` is when it was deleted (restorable until at + the window), `by`
 * who deleted it (null: no one, as an account's retirement). One subrequest. Whether it changed (a
 * repeated call doesn't, and keeps the first time and deleter).
 */
export async function markDeleted(
  w: Writer,
  id: number,
  at = Date.now(),
  by: number | null = null,
): Promise<boolean> {
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql: "UPDATE repos SET state = 'deleted', at = ?, deleted_by = ? WHERE (id = ? OR wiki_of = ?) AND state = 'ready' RETURNING id",
      params: [at, by, id, id],
    }),
  ]);
  return rows.length > 0;
}

/**
 * A deleted repository is restored, its wiki with it: ready again under its name. One subrequest.
 * Whether it changed.
 */
export async function restoreRepo(
  w: Writer,
  id: number,
  at = Date.now(),
): Promise<boolean> {
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql: "UPDATE repos SET state = 'ready', at = ?, deleted_by = NULL WHERE (id = ? OR wiki_of = ?) AND state = 'deleted' RETURNING id",
      params: [at, id, id],
    }),
  ]);
  return rows.length > 0;
}

/** What holds a name a claim found taken (claimRepo's Conflict): its state, and since when. */
export interface TakenRepo {
  readonly id: number;
  readonly state: "pending" | "ready" | "deleting" | "deleted";
  readonly at: number;
}

/**
 * The repository holding `name` under `ownerId`, for the create's refusal: a deleted one is
 * restorable until its `at` plus the window, and the front says so. Read only on the conflict path,
 * on the primary. One subrequest.
 */
export async function takenRepo(
  r: Reads,
  ownerId: number,
  name: string,
): Promise<TakenRepo | undefined> {
  const [rows] = await primary(r, [
    statement<TakenRepo[]>({
      sql: "SELECT id, state, at FROM repos WHERE owner_id = ? AND name_lc = ?",
      params: [ownerId, lc(name)],
    }),
  ] as const);
  const row = rows[0];
  return row === undefined
    ? undefined
    : { id: row.id, state: row.state, at: row.at };
}

/** The Repo DO refused to delete (busy): the repository stands, ready again. One subrequest. Whether it changed. */
export async function unmarkDeleting(
  w: Writer,
  id: number,
  at = Date.now(),
): Promise<boolean> {
  const [rows] = await write(w, [
    statement<{ id: number }[]>({
      sql: "UPDATE repos SET state = 'ready', at = ? WHERE id = ? AND state = 'deleting' RETURNING id",
      params: [at, id],
    }),
  ]);
  return rows.length > 0;
}

/**
 * Free a repository's name: its redirects, tenant row and row, by id, unless it's ready (a delete
 * marks it first; a failed create leaves it pending). One subrequest. Whether its row went.
 */
export async function releaseRepo(w: Writer, id: number): Promise<boolean> {
  const [, , gone] = await write(w, releaseQueries([id]));
  return gone.length > 0;
}

/**
 * A transfer: the repository's owner and tenant (its payer), a redirect from its old owner's name,
 * and the end of any redirect at the new owner's. One subrequest; a repeated call changes nothing.
 * Whether anything changed.
 * Throws Refused ("stale") when the new owner isn't a live account, and Conflict (on repos.owner_id,
 * repos.name_lc) when it has a repository by that name, with nothing written.
 */
export async function moveRepo(
  w: Writer,
  id: number,
  ownerId: number,
  tenantId: number,
  at = Date.now(),
): Promise<boolean> {
  const toDo = "id = ? AND owner_id != ?";
  const [, , , moved, tenant] = await write(w, [
    refuse(
      "stale",
      "NOT EXISTS (SELECT 1 FROM accounts WHERE id = ? AND retired_at IS NULL)",
      [ownerId],
    ),
    statement<{ repo_id: number }[]>({
      sql:
        "DELETE FROM repo_redirects WHERE owner_id = ? " +
        "AND name_lc = (SELECT name_lc FROM repos WHERE " +
        toDo +
        ") RETURNING repo_id",
      params: [ownerId, id, ownerId],
    }),
    statement<{ repo_id: number }[]>({
      sql:
        "INSERT INTO repo_redirects (owner_id, name_lc, repo_id, at) " +
        "SELECT owner_id, name_lc, id, ? FROM repos WHERE " +
        toDo +
        " RETURNING repo_id",
      params: [at, id, ownerId],
    }),
    statement<{ id: number }[]>({
      sql:
        "UPDATE repos SET owner_id = ?, at = ? WHERE " + toDo + " RETURNING id",
      params: [ownerId, at, id, ownerId],
    }),
    statement<{ id: number }[]>({
      sql: "UPDATE repo_tenants SET tenant = ? WHERE id = ? AND tenant != ? RETURNING id",
      params: [tenantId, id, tenantId],
    }),
    // Its wiki goes with it (program#395), with no redirect of its own: the parent's carries a
    // reader to the parent, and the wiki's name follows from it.
    statement<{ id: number }[]>({
      sql: "UPDATE repos SET owner_id = ?, at = ? WHERE wiki_of = ? AND owner_id != ? RETURNING id",
      params: [ownerId, at, id, ownerId],
    }),
    statement<{ id: number }[]>({
      sql:
        "UPDATE repo_tenants SET tenant = ? WHERE id = (SELECT id FROM repos WHERE wiki_of = ?) " +
        "AND tenant != ? RETURNING id",
      params: [tenantId, id, tenantId],
    }),
  ] as const);
  return moved.length > 0 || tenant.length > 0;
}

/**
 * Rename a repository: its name and name_lc, a redirect from the old name, and the end of any
 * redirect at the new one. One subrequest; a repeated call changes nothing. Whether it changed.
 * Throws Conflict (on repos.owner_id, repos.name_lc) when the owner has a repository by that name.
 */
export async function renameRepo(
  w: Writer,
  id: number,
  name: string,
  at = Date.now(),
): Promise<boolean> {
  const n = lc(name);
  const toDo = "id = ? AND name != ?";
  const [, , renamed] = await write(w, [
    statement<{ repo_id: number }[]>({
      sql:
        "DELETE FROM repo_redirects WHERE name_lc = ? " +
        "AND owner_id = (SELECT owner_id FROM repos WHERE " +
        toDo +
        ") RETURNING repo_id",
      params: [n, id, name],
    }),
    // Before the update, while the row still has the old name; a change of case needs none.
    statement<{ repo_id: number }[]>({
      sql:
        "INSERT INTO repo_redirects (owner_id, name_lc, repo_id, at) " +
        "SELECT owner_id, name_lc, id, ? FROM repos WHERE " +
        toDo +
        " AND name_lc != ? RETURNING repo_id",
      params: [at, id, name, n],
    }),
    statement<{ id: number }[]>({
      sql:
        "UPDATE repos SET name = ?, name_lc = ? WHERE " +
        toDo +
        " RETURNING id",
      params: [name, n, id, name],
    }),
    // Its wiki is renamed with it (program#395). A redirect at the wiki's new name ends, and its
    // old name redirects, as the parent's does.
    statement<{ repo_id: number }[]>({
      sql:
        "DELETE FROM repo_redirects WHERE name_lc = ? " +
        "AND owner_id = (SELECT owner_id FROM repos WHERE wiki_of = ? AND name != ?) RETURNING repo_id",
      params: [n + ".wiki", id, name + ".wiki"],
    }),
    statement<{ repo_id: number }[]>({
      sql:
        "INSERT INTO repo_redirects (owner_id, name_lc, repo_id, at) " +
        "SELECT owner_id, name_lc, id, ? FROM repos WHERE wiki_of = ? AND name != ? " +
        "AND name_lc != ? RETURNING repo_id",
      params: [at, id, name + ".wiki", n + ".wiki"],
    }),
    statement<{ id: number }[]>({
      sql: "UPDATE repos SET name = ?, name_lc = ? WHERE wiki_of = ? AND name != ? RETURNING id",
      params: [name + ".wiki", n + ".wiki", id, name + ".wiki"],
    }),
  ] as const);
  return renamed.length > 0;
}

// ---- the sweep ----

/** A repository whose create or delete didn't finish, as the sweep sees it. */
export interface UnsettledRepo {
  readonly id: number;
  readonly ownerId: number;
  readonly state: "pending" | "deleting";
  readonly at: number;
  /** Its payer, for the Tenant's unlisting; undefined if the claim's row is gone. */
  readonly tenant: number | undefined;
}

interface UnsettledRow {
  id: number;
  owner_id: number;
  state: "pending" | "deleting";
  at: number;
  tenant: number | null;
}

function unsettledQuery(
  state: "pending" | "deleting",
  before: number,
): Query<UnsettledRow[]> {
  // One state a query, so each walks the partial index (state, at) in order.
  return {
    sql:
      "SELECT r.id, r.owner_id, r.state, r.at, t.tenant FROM repos r " +
      "LEFT JOIN repo_tenants t ON t.id = r.id " +
      // The state inline (a closed union, never input), so SQLite sees the partial index's terms.
      "WHERE r.state = " +
      (state === "pending" ? "'pending'" : "'deleting'") +
      " AND r.state IN ('pending', 'deleting') AND r.at < ? ORDER BY r.at LIMIT ?",
    params: [before, SWEEP_ROWS],
  };
}

/**
 * Creates and deletes that didn't finish within SWEEP_AFTER_MS of `now`, oldest first, at most
 * SWEEP_ROWS: on the primary, so a replica's lag can't show a finished one. One subrequest.
 */
export async function unsettledRepos(
  r: Reads,
  now = Date.now(),
): Promise<UnsettledRepo[]> {
  const before = now - SWEEP_AFTER_MS;
  const [pending, deleting] = await primary(r, [
    unsettledQuery("pending", before),
    unsettledQuery("deleting", before),
  ] as const);
  // Oldest across both, so a backlog of one state can't starve the other.
  return [...pending, ...deleting]
    .sort((a, b) => (a.at === b.at ? a.id - b.id : a.at - b.at))
    .slice(0, SWEEP_ROWS)
    .map((x) => ({
      id: x.id,
      ownerId: x.owner_id,
      state: x.state,
      at: x.at,
      tenant: x.tenant ?? undefined,
    }));
}

/**
 * The sweep's write: settle some repositories and release others, in one batch (still pending and
 * not ready, respectively, or nothing happens to them). One subrequest; none when both are empty.
 */
export async function finishRepos(
  w: Writer,
  settle: readonly number[],
  release: readonly number[],
  at = Date.now(),
): Promise<void> {
  if (settle.length === 0 && release.length === 0) return;
  await write(w, [settleQuery(settle, at), ...releaseQueries(release)]);
}

/** The Repo DO calls the sweep makes, one per row (repo's scheduled handler wires them). */
export interface SweepCalls {
  /** Whether repository `id`'s Repo DO was set up (a pending row settles if so, else is released). */
  initialized(row: UnsettledRepo): Promise<boolean>;
  /** Delete repository `id`'s Repo DO again for the system; "busy" leaves the row for a later run. */
  deleteRepo(row: UnsettledRepo): Promise<"deleted" | "busy">;
}

export interface SweepResult {
  readonly settled: number;
  readonly released: number;
  /** Rows left for a later run: a busy Repo DO. */
  readonly left: number;
}

/**
 * Finish what creates and deletes left past SWEEP_AFTER_MS (repo's cron). Subrequests: one read,
 * at most SWEEP_ROWS Repo DO calls, one write: 14, whatever the backlog.
 */
export async function sweep(
  w: Writer,
  calls: SweepCalls,
  now = Date.now(),
): Promise<SweepResult> {
  const rows = await unsettledRepos(w.reads, now);
  const settle: number[] = [];
  const release: number[] = [];
  for (const row of rows) {
    if (row.state === "pending") {
      ((await calls.initialized(row)) ? settle : release).push(row.id);
      continue;
    }
    // The request that began the delete is gone: the system finishes it.
    if ((await calls.deleteRepo(row)) === "deleted") release.push(row.id);
  }
  await finishRepos(w, settle, release, now);
  return {
    settled: settle.length,
    released: release.length,
    left: rows.length - settle.length - release.length,
  };
}

// ---- agents' reach (directory 0008): repo's own table ----

/**
 * An owned agent's repository count, as its home keeps it: with "all of" its owner's repositories
 * (`whole`), all but `shut` of them (the reader takes the owner's count from repo_counts); else
 * `repos`, its collaborator rows.
 */
export interface AgentReach {
  readonly id: number;
  readonly repos: number;
  readonly shut: number;
  readonly whole: boolean;
  /** Its rows at other owners' Tenants, as its home keeps them: added either way. */
  readonly received: number;
}

/**
 * Write a home's counts of its own agents' repositories (agent_reach, repo's table beside auth's
 * agents: the site administrators' list joins them). `ownerId` is the home: a row another home
 * wrote isn't overwritten. One statement for them all, one subrequest.
 */
export async function setAgentReach(
  w: Writer,
  ownerId: number,
  counts: readonly AgentReach[],
): Promise<void> {
  if (counts.length === 0) return;
  await write(w, [
    statement<never[]>({
      sql:
        "INSERT INTO agent_reach (id, owner_id, repos, shut, whole, received) " +
        "SELECT json_extract(value, '$.id'), ?, json_extract(value, '$.repos'), json_extract(value, '$.shut'), " +
        "json_extract(value, '$.whole'), json_extract(value, '$.received') FROM json_each(?) WHERE true " +
        "ON CONFLICT (id) DO UPDATE SET repos = excluded.repos, shut = excluded.shut, whole = excluded.whole, " +
        "received = excluded.received " +
        "WHERE agent_reach.owner_id = excluded.owner_id",
      params: [ownerId, JSON.stringify(counts)],
    }),
  ]);
}
