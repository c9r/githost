// The runner aspect's DO SQL (migrations/runner/), at an owner's object: its computers, each with its
// credential's hash, its agents' containers, one each, and where its agents' live sessions run. Every
// statement reads by a key or an index and touches at most MAX_RUNNERS live runners: the lists and
// counts are of computers, since there's a container for every agent that has run in one.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/runner/0001-initial.sql";
import migration0002 from "../../migrations/runner/0002-container.sql";
import migration0003 from "../../migrations/runner/0003-allowed.sql";
import migration0004 from "../../migrations/runner/0004-revoked-by.sql";
import migration0005 from "../../migrations/runner/0005-key-found.sql";
import * as Runner from "./runner.ts";

/** The runner aspect's migrations, spread into the Domain's list. Append only. */
const runnerMigrations: readonly Migration[] = [
  { aspect: "runner", version: 1, name: "initial", sql: migration0001 },
  { aspect: "runner", version: 2, name: "container", sql: migration0002 },
  { aspect: "runner", version: 3, name: "allowed", sql: migration0003 },
  { aspect: "runner", version: 4, name: "revoked-by", sql: migration0004 },
  { aspect: "runner", version: 5, name: "key-found", sql: migration0005 },
];

const RUNNER_COLUMNS =
  "accountId, id, name, kind, capacity, hash, agentId, createdBy, createdAt, lastUsedAt, revokedAt, revokedBy, " +
  "keyFoundAt, keyFoundWhere, keyFoundNote";
const PLACEMENT_COLUMNS = "accountId, agentId, runnerId, since";

function selectRunner(
  sql: SqlStorage,
  ref: Runner.Ref,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "SELECT " +
        RUNNER_COLUMNS +
        " FROM Runner WHERE accountId = ? AND id = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/** A runner by its credential's hash, removed or not; undefined when no row has it. */
function selectRunnerByHash(
  sql: SqlStorage,
  hash: string,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "SELECT " + RUNNER_COLUMNS + " FROM Runner WHERE hash = ?",
      hash,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/** An agent's container, if it has had one. */
function selectRunnerByAgent(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "SELECT " +
        RUNNER_COLUMNS +
        " FROM Runner WHERE accountId = ? AND agentId = ?",
      accountId,
      agentId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/** The owner's computers not removed, by name. */
function listLiveRunners(sql: SqlStorage, accountId: number): Runner.Val[] {
  return sql
    .exec<Runner.Row>(
      "SELECT " +
        RUNNER_COLUMNS +
        " FROM Runner WHERE accountId = ? AND kind = 'local' AND revokedAt IS NULL ORDER BY name, id LIMIT ?",
      accountId,
      Runner.MAX_RUNNERS,
    )
    .toArray()
    .map(Runner.fromRow);
}

/** The owner's computers removed since `since`, newest first. */
function listRemovedRunners(
  sql: SqlStorage,
  accountId: number,
  since: number,
): Runner.Val[] {
  return sql
    .exec<Runner.Row>(
      "SELECT " +
        RUNNER_COLUMNS +
        " FROM Runner WHERE accountId = ? AND kind = 'local' AND revokedAt >= ? ORDER BY revokedAt DESC, id LIMIT ?",
      accountId,
      since,
      Runner.MAX_RUNNERS,
    )
    .toArray()
    .map(Runner.fromRow);
}

/** How many computers the owner has not removed. */
function countLiveRunners(sql: SqlStorage, accountId: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM Runner WHERE accountId = ? AND kind = 'local' AND revokedAt IS NULL",
      accountId,
    )
    .one().n;
}

function insertRunner(
  sql: SqlStorage,
  params: Runner.Def & Partial<Runner.Val>,
): Runner.Val {
  const row = sql
    .exec<Runner.Row>(
      "INSERT INTO Runner (" +
        RUNNER_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        RUNNER_COLUMNS,
      params.accountId,
      params.id,
      params.name,
      params.kind,
      params.capacity,
      params.hash,
      params.agentId,
      params.createdBy,
      params.createdAt ?? Date.now(),
      params.lastUsedAt ?? null,
      params.revokedAt ?? null,
      params.revokedBy ?? null,
      params.keyFound?.at ?? null,
      params.keyFound?.where ?? null,
      params.keyFound?.note ?? null,
    )
    .one();
  return Runner.fromRow(row);
}

/** Size a live runner; undefined when there's no such live runner. */
function setRunnerCapacity(
  sql: SqlStorage,
  ref: Runner.Ref,
  capacity: number,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "UPDATE Runner SET capacity = ? WHERE accountId = ? AND id = ? AND revokedAt IS NULL RETURNING " +
        RUNNER_COLUMNS,
      capacity,
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/**
 * Remove a live runner, recording who did: its credential stops at once. Undefined when there's no
 * such live runner.
 */
function revokeRunner(
  sql: SqlStorage,
  ref: Runner.Ref,
  now: number,
  by: Runner.RevokedBy,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "UPDATE Runner SET revokedAt = ?, revokedBy = ? WHERE accountId = ? AND id = ? AND revokedAt IS NULL RETURNING " +
        RUNNER_COLUMNS,
      now,
      by,
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/**
 * Record that a live computer's credential was found, by its hash: the latest finding is the one kept.
 * Undefined when the hash names no live runner.
 */
function markKeyFound(
  sql: SqlStorage,
  hash: string,
  found: Runner.KeyFound,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "UPDATE Runner SET keyFoundAt = ?, keyFoundWhere = ?, keyFoundNote = ? WHERE hash = ? AND revokedAt IS NULL RETURNING " +
        RUNNER_COLUMNS,
      found.at,
      found.where,
      found.note,
      hash,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/** Record a use of the runner at `now`. */
function touchRunner(
  sql: SqlStorage,
  ref: Runner.Ref,
  now: number,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "UPDATE Runner SET lastUsedAt = ? WHERE accountId = ? AND id = ? RETURNING " +
        RUNNER_COLUMNS,
      now,
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/** The owner's computers not removed, each with how many of its agents have a live session on it. */
function selectRunnerLoads(sql: SqlStorage, accountId: number): Runner.Load[] {
  return sql
    .exec<Runner.Row & { live: number }>(
      "SELECT " +
        RUNNER_COLUMNS +
        ", (SELECT count(*) FROM RunnerPlacement p WHERE p.accountId = Runner.accountId " +
        "AND p.runnerId = Runner.id) AS live FROM Runner WHERE accountId = ? AND kind = 'local' AND revokedAt IS NULL " +
        "LIMIT ?",
      accountId,
      Runner.MAX_RUNNERS,
    )
    .toArray()
    .map((row) => ({ runner: Runner.fromRow(row), live: row.live }));
}

/** Say where an agent's live session runs (it has one at most): the session aspect's write. */
function placeSession(
  sql: SqlStorage,
  placement: Runner.Placement,
): Runner.Placement {
  return sql
    .exec<Runner.Placement>(
      "INSERT INTO RunnerPlacement (" +
        PLACEMENT_COLUMNS +
        ") VALUES (?, ?, ?, ?) ON CONFLICT (accountId, agentId) DO UPDATE SET " +
        "runnerId = excluded.runnerId, since = excluded.since RETURNING " +
        PLACEMENT_COLUMNS,
      placement.accountId,
      placement.agentId,
      placement.runnerId,
      placement.since,
    )
    .one();
}

/** The runner where the agent's live session runs, if it has one. */
function selectPlacement(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
): Runner.Placement | undefined {
  return sql
    .exec<Runner.Placement>(
      "SELECT " +
        PLACEMENT_COLUMNS +
        " FROM RunnerPlacement WHERE accountId = ? AND agentId = ?",
      accountId,
      agentId,
    )
    .toArray()[0];
}

/** The agent's session ended: it runs nowhere. */
function unplaceSession(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
): Runner.Placement | undefined {
  return sql
    .exec<Runner.Placement>(
      "DELETE FROM RunnerPlacement WHERE accountId = ? AND agentId = ? RETURNING " +
        PLACEMENT_COLUMNS,
      accountId,
      agentId,
    )
    .toArray()[0];
}

/** Who may start agents on a computer besides whoever registered it, oldest first. */
function selectAllowed(sql: SqlStorage, ref: Runner.Ref): Runner.Allowed[] {
  return sql
    .exec<Runner.Allowed>(
      "SELECT allowedId, addedBy, addedAt FROM RunnerAllowed WHERE accountId = ? AND runnerId = ? " +
        "ORDER BY addedAt, allowedId LIMIT ?",
      ref.accountId,
      ref.id,
      Runner.MAX_ALLOWED,
    )
    .toArray();
}

/** Whether `allowedId` is on the computer's list. */
function isAllowed(
  sql: SqlStorage,
  ref: Runner.Ref,
  allowedId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM RunnerAllowed WHERE accountId = ? AND runnerId = ? AND allowedId = ?",
        ref.accountId,
        ref.id,
        allowedId,
      )
      .toArray().length > 0
  );
}

/** The owner's computers that `allowedId` is on the list of. */
function selectAllowedRunners(
  sql: SqlStorage,
  accountId: number,
  allowedId: number,
): Set<string> {
  return new Set(
    sql
      .exec<{ runnerId: string }>(
        "SELECT runnerId FROM RunnerAllowed WHERE accountId = ? AND allowedId = ? LIMIT ?",
        accountId,
        allowedId,
        Runner.MAX_RUNNERS,
      )
      .toArray()
      .map((row) => row.runnerId),
  );
}

function countAllowed(sql: SqlStorage, ref: Runner.Ref): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM RunnerAllowed WHERE accountId = ? AND runnerId = ?",
      ref.accountId,
      ref.id,
    )
    .one().n;
}

/** A change to the list, and its record: false when it changed nothing. */
function changeAllowed(
  sql: SqlStorage,
  ref: Runner.Ref,
  change: Runner.AllowedChange,
): boolean {
  const changed =
    change.change === "added"
      ? sql.exec(
          "INSERT INTO RunnerAllowed (accountId, runnerId, allowedId, addedBy, addedAt) VALUES (?, ?, ?, ?, ?) " +
            "ON CONFLICT DO NOTHING",
          ref.accountId,
          ref.id,
          change.allowedId,
          change.changedBy,
          change.at,
        ).rowsWritten > 0
      : sql.exec(
          "DELETE FROM RunnerAllowed WHERE accountId = ? AND runnerId = ? AND allowedId = ?",
          ref.accountId,
          ref.id,
          change.allowedId,
        ).rowsWritten > 0;
  if (changed)
    sql.exec(
      "INSERT INTO RunnerAllowedChange (accountId, runnerId, allowedId, change, changedBy, through, at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
      ref.accountId,
      ref.id,
      change.allowedId,
      change.change,
      change.changedBy,
      change.through,
      change.at,
    );
  return changed;
}

export {
  selectAllowed,
  isAllowed,
  selectAllowedRunners,
  countAllowed,
  changeAllowed,
  runnerMigrations as migrations,
  selectRunner as select,
  selectRunnerByHash as selectByHash,
  selectRunnerByAgent as selectByAgent,
  listLiveRunners as listLive,
  listRemovedRunners as listRemoved,
  countLiveRunners as countLive,
  insertRunner as insert,
  setRunnerCapacity as setCapacity,
  revokeRunner as revoke,
  markKeyFound,
  touchRunner as touch,
  selectRunnerLoads as selectLoads,
  placeSession as place,
  selectPlacement,
  unplaceSession as unplace,
};
