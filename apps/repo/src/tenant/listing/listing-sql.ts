// The listing aspect's table (migrations/listing): agent_listing, one row per agent this Tenant is
// home to. Every write is by primary key and changes only what its fact says; `changed_at` and
// `ready` move only when the run, stop, spent budget, readiness or status change, so a spend tick
// writes the row and no index. A page is one range of one index.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import * as CreatorPath from "@githost/lib/creator-path";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/listing/0001-listing.sql";
import type * as Listing from "./listing.ts";

const listingMigrations: readonly Migration[] = [
  { aspect: "listing", version: 1, name: "listing", sql: migration0001 },
];

/** An agent's name in its login (`owner/name`): what the listing keeps, and `below=` names. */
function nameOf(login: string): string {
  return login.split("/").at(-1) ?? login;
}

const COLUMNS =
  "account_id AS accountId, login, name, created_at AS createdAt, path, creator_id AS creatorId, " +
  "head_id AS headId, " +
  "created, revoked_at AS revokedAt, run_state AS runState, run_since AS runSince, " +
  "run_session AS runSession, goal, stopped_at AS stoppedAt, stopped_by AS stoppedBy, " +
  "stopped_why AS stoppedWhy, spent, budget, allotted, exhausted_at AS exhaustedAt, " +
  "status_id AS statusId, status_text AS statusText, status_repo AS statusRepo, " +
  "status_repo_id AS statusRepoId, status_number AS statusNumber, status_path AS statusPath, " +
  "status_at AS statusAt, changed_at AS changedAt, ready";

type Row = {
  readonly accountId: number;
  readonly login: string;
  readonly name: string;
  readonly createdAt: number | null;
  readonly path: string;
  readonly creatorId: number | null;
  readonly headId: number | null;
  readonly created: number;
  readonly revokedAt: number | null;
  readonly runState: string;
  readonly runSince: number | null;
  readonly runSession: string | null;
  readonly goal: string | null;
  readonly stoppedAt: number | null;
  readonly stoppedBy: string | null;
  readonly stoppedWhy: string | null;
  readonly spent: number | null;
  readonly budget: number | null;
  readonly allotted: number | null;
  readonly exhaustedAt: number | null;
  readonly statusId: number | null;
  readonly statusText: string | null;
  readonly statusRepo: string | null;
  readonly statusRepoId: number | null;
  readonly statusNumber: number | null;
  readonly statusPath: string | null;
  readonly statusAt: number | null;
  readonly changedAt: number;
  readonly ready: number;
};

const RUN_STATES: readonly Listing.RunState[] = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
  "unheard",
  "none",
];

function fromRow(r: Row): Listing.Row {
  const state = RUN_STATES.find((s) => s === r.runState) ?? "none";
  return {
    accountId: r.accountId,
    login: r.login,
    name: r.name,
    createdAt: r.createdAt,
    path: r.path,
    depth: CreatorPath.depthOf(r.path),
    creatorId: r.creatorId,
    headId: r.headId,
    created: r.created,
    revokedAt: r.revokedAt,
    run: { state, since: r.runSince, session: r.runSession },
    goal: r.goal,
    stop:
      r.stoppedAt === null
        ? null
        : { at: r.stoppedAt, by: r.stoppedBy ?? "", why: r.stoppedWhy ?? "" },
    spend:
      r.spent === null
        ? null
        : {
            spent: r.spent,
            budget: r.budget,
            allotted: r.allotted ?? 0,
            exhaustedAt: r.exhaustedAt,
          },
    status:
      r.statusId === null || r.statusAt === null
        ? null
        : {
            id: r.statusId,
            text: r.statusText ?? "",
            issue:
              r.statusRepo === null || r.statusRepoId === null
                ? null
                : r.statusNumber !== null
                  ? {
                      repo: r.statusRepo,
                      repoId: r.statusRepoId,
                      number: r.statusNumber,
                    }
                  : {
                      repo: r.statusRepo,
                      repoId: r.statusRepoId,
                      path: r.statusPath ?? "",
                    },
            at: r.statusAt,
          },
    changedAt: r.changedAt,
    readyForYou: r.ready === 1,
  };
}

/** One agent's row; undefined when it has none here. */
function select(sql: SqlStorage, accountId: number): Listing.Row | undefined {
  const row = sql
    .exec<Row>(
      "SELECT " + COLUMNS + " FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** The one with this name (or `owner/name`, any case); undefined when none. */
function selectByLogin(
  sql: SqlStorage,
  login: string,
): Listing.Row | undefined {
  const row = sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM agent_listing WHERE login = ? COLLATE NOCASE LIMIT 1",
      nameOf(login),
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** A creator's count of the live agents it made, moved by `by` (one with no row here: none). */
function bumpCreated(sql: SqlStorage, creatorId: number, by: 1 | -1): void {
  sql
    .exec(
      "UPDATE agent_listing SET created = max(created + ?, 0) WHERE account_id = ? RETURNING account_id",
      by,
      creatorId,
    )
    .toArray();
}

/** A new agent here (account/created): listed at the top until its chain says where. */
function insert(
  sql: SqlStorage,
  ownerId: number,
  a: {
    readonly accountId: number;
    readonly login: string;
    readonly name: string;
    readonly at: number;
  },
): void {
  sql
    .exec(
      "INSERT INTO agent_listing (account_id, login, name, created_at, path, changed_at) " +
        "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET login = excluded.login, " +
        "name = excluded.name RETURNING account_id",
      a.accountId,
      nameOf(a.login),
      a.name,
      a.at,
      CreatorPath.creatorPath(ownerId, [], a.accountId, isAgentId),
      a.at,
    )
    .toArray();
}

/** Its login or display name changed (account/renamed, account/profile). */
function setNames(
  sql: SqlStorage,
  accountId: number,
  names: { readonly login?: string; readonly name?: string },
): void {
  sql
    .exec(
      "UPDATE agent_listing SET login = coalesce(?, login), name = coalesce(?, name) " +
        "WHERE account_id = ? RETURNING account_id",
      names.login === undefined ? null : nameOf(names.login),
      names.name ?? null,
      accountId,
    )
    .toArray();
}

/**
 * Its chain (account/chain, creator first): its path and creator follow, and the counts of the
 * creator it left and the one it joined. Those below it get chain facts of their own.
 */
function setChain(
  sql: SqlStorage,
  ownerId: number,
  accountId: number,
  chain: readonly number[],
): void {
  const held = sql
    .exec<{ creatorId: number | null; headId: number | null; path: string }>(
      "SELECT creator_id AS creatorId, head_id AS headId, path FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  if (held === undefined) return;
  const creatorId = chain[0] ?? null;
  const last = chain.at(-1);
  const headId = last === undefined || isAgentId(last) ? null : last;
  const path = CreatorPath.creatorPath(ownerId, chain, accountId, isAgentId);
  if (
    held.creatorId === creatorId &&
    held.headId === headId &&
    held.path === path
  )
    return;
  sql
    .exec(
      "UPDATE agent_listing SET creator_id = ?, head_id = ?, path = ? WHERE account_id = ? " +
        "RETURNING account_id",
      creatorId,
      headId,
      path,
      accountId,
    )
    .toArray();
  if (held.creatorId === creatorId) return;
  if (held.creatorId !== null) bumpCreated(sql, held.creatorId, -1);
  if (creatorId !== null) bumpCreated(sql, creatorId, 1);
}

/** It's revoked (or restored: null). */
function setRevoked(
  sql: SqlStorage,
  accountId: number,
  at: number | null,
): void {
  sql
    .exec(
      "UPDATE agent_listing SET revoked_at = ? WHERE account_id = ? RETURNING account_id",
      at,
      accountId,
    )
    .toArray();
}

/** It's retired or deleted: its row goes, and its creator counts one fewer. */
function remove(sql: SqlStorage, accountId: number): void {
  const gone = sql
    .exec<{ creatorId: number | null }>(
      "DELETE FROM agent_listing WHERE account_id = ? RETURNING creator_id AS creatorId",
      accountId,
    )
    .toArray()[0];
  if (gone?.creatorId !== undefined && gone.creatorId !== null)
    bumpCreated(sql, gone.creatorId, -1);
}

/** What a state fact changes: the columns it sets, and whether that's a change the page orders by. */
type Patch = Readonly<Record<string, string | number | null>>;

/**
 * Write `patch` to its row unless it changes nothing; when `marks` (run, stop, spent budget, status),
 * `changed_at` moves to `at` and `ready` is recomputed. Reads the row once. A row it has none of: no-op.
 */
function patch(
  sql: SqlStorage,
  accountId: number,
  set: Patch,
  marks: (held: Row) => boolean,
  at: number,
): void {
  const held = sql
    .exec<Row>(
      "SELECT " + COLUMNS + " FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  if (held === undefined) return;
  const current = held as unknown as Record<string, unknown>;
  const names = Object.keys(set);
  if (names.every((n) => current[camel(n)] === set[n])) return;
  const moved = marks(held);
  const stopped = "stopped_at" in set ? set["stopped_at"] : held.stoppedAt;
  const exhausted =
    "exhausted_at" in set ? set["exhausted_at"] : held.exhaustedAt;
  const ready = stopped !== null || exhausted !== null ? 1 : 0;
  const columns = [
    ...names,
    ...(moved || ready !== held.ready ? ["changed_at", "ready"] : []),
  ];
  const values = [
    ...names.map((n) => set[n] ?? null),
    ...(moved || ready !== held.ready ? [at, ready] : []),
  ];
  sql
    .exec(
      "UPDATE agent_listing SET " +
        columns.map((c) => c + " = ?").join(", ") +
        " WHERE account_id = ? RETURNING account_id",
      ...values,
      accountId,
    )
    .toArray();
}

/** A column's name as COLUMNS reads it. */
function camel(column: string): string {
  return column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** Its run, as its compact state (account/run), and what it's on. */
function setRun(
  sql: SqlStorage,
  accountId: number,
  run: Listing.Run,
  goal: string | null,
  at: number,
): void {
  patch(
    sql,
    accountId,
    {
      run_state: run.state,
      run_since: run.since,
      run_session: run.session,
      goal,
    },
    (held) =>
      held.runState !== run.state ||
      held.runSince !== run.since ||
      held.runSession !== run.session,
    at,
  );
}

/** Its stop, as account/grant carries it (null: none stands). */
function setStop(
  sql: SqlStorage,
  accountId: number,
  stop: Listing.Stop | null,
  at: number,
): void {
  patch(
    sql,
    accountId,
    {
      stopped_at: stop?.at ?? null,
      stopped_by: stop?.by ?? null,
      stopped_why: stop?.why ?? null,
    },
    (held) => held.stoppedAt !== (stop?.at ?? null),
    at,
  );
}

/** Its spend (account/spend): only a budget spent or funded again moves it in the changed order. */
function setSpend(
  sql: SqlStorage,
  accountId: number,
  spend: Listing.Spend,
  at: number,
): void {
  patch(
    sql,
    accountId,
    {
      spent: spend.spent,
      budget: spend.budget,
      allotted: spend.allotted,
      exhausted_at: spend.exhaustedAt,
    },
    (held) => held.exhaustedAt !== spend.exhaustedAt,
    at,
  );
}

/** Its newest status (null: it removed the one shown). */
function setStatus(
  sql: SqlStorage,
  accountId: number,
  status: Listing.Status | null,
  at: number,
): void {
  const issue = status?.issue ?? null;
  patch(
    sql,
    accountId,
    {
      status_id: status?.id ?? null,
      status_text: status?.text ?? null,
      status_repo: issue?.repo ?? null,
      status_repo_id: issue?.repoId ?? null,
      status_number: issue !== null && "number" in issue ? issue.number : null,
      status_path: issue !== null && "path" in issue ? issue.path : null,
      status_at: status?.at ?? null,
    },
    () => true,
    at,
  );
}

/**
 * A page of rows, at most `limit` + 1: one index range (path, changed, or the ready ones), so the
 * rows read follow the page, never the team. `below` is the subtree's root path, without it.
 */
function page(
  sql: SqlStorage,
  q: {
    readonly sort: "tree" | "changed";
    readonly below: string | null;
    readonly ready: boolean;
    readonly after: string | null;
    readonly limit: number;
  },
): Listing.Row[] {
  if (q.sort === "tree") {
    const range =
      q.below === null
        ? { from: "", to: CreatorPath.RANGE_END }
        : CreatorPath.subtreeRange(q.below);
    const from =
      q.after !== null && q.after > range.from ? q.after : range.from;
    return sql
      .exec<Row>(
        "SELECT " +
          COLUMNS +
          " FROM agent_listing INDEXED BY agent_listing_path WHERE path > ? AND path < ? " +
          "ORDER BY path LIMIT ?",
        from,
        range.to,
        q.limit + 1,
      )
      .toArray()
      .map(fromRow);
  }
  const [atText, idText] = (q.after ?? "").split(".");
  const at = q.after === null ? Number.MAX_SAFE_INTEGER : Number(atText);
  const id = q.after === null ? Number.MAX_SAFE_INTEGER : Number(idText);
  return sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        (q.ready
          ? " FROM agent_listing INDEXED BY agent_listing_ready WHERE ready = 1 AND "
          : " FROM agent_listing INDEXED BY agent_listing_changed WHERE ") +
        "(changed_at, account_id) < (?, ?) ORDER BY changed_at DESC, account_id DESC LIMIT ?",
      at,
      id,
      q.limit + 1,
    )
    .toArray()
    .map(fromRow);
}

export {
  bumpCreated,
  insert,
  listingMigrations as migrations,
  page,
  remove,
  select,
  selectByLogin,
  setChain,
  setNames,
  setRevoked,
  setRun,
  setSpend,
  setStatus,
  setStop,
};
