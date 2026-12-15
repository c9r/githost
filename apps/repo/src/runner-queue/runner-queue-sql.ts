// The runner-queue aspect's table: the one runner this queue is. Only this module writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/runner-queue/runner/0001-runner.sql";
import migration0002 from "../../migrations/runner-queue/runner/0002-agent.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as RunnerQueue from "./runner-queue.ts";

const runnerMigrations: readonly Migration[] = [
  { aspect: "runner-queue", version: 1, name: "runner", sql: migration0001 },
  { aspect: "runner-queue", version: 2, name: "agent", sql: migration0002 },
];

type RunnerRow = {
  readonly runnerId: string;
  readonly ownerId: number;
  readonly ownerType: "User" | "Organization";
  readonly name: string;
  readonly kind: RunnerQueue.RunnerKind;
  readonly capacity: number;
  readonly agentId: number | null;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly seenAt: number | null;
  readonly diskFree: number | null;
};

const COLUMNS =
  "runner_id AS runnerId, owner_id AS ownerId, owner_type AS ownerType, name, kind, capacity, " +
  "agent_id AS agentId, " +
  "created_at AS createdAt, revoked_at AS revokedAt, seen_at AS seenAt, disk_free AS diskFree";

function selectRunner(sql: SqlStorage): RunnerQueue.Val | undefined {
  return sql
    .exec<RunnerRow>("SELECT " + COLUMNS + " FROM runner WHERE k = 1")
    .toArray()[0];
}

/** The runner as registered; undefined when this queue holds one already. */
function insertRunner(
  sql: SqlStorage,
  def: RunnerQueue.Def & { readonly agentId?: number | undefined },
  now: number,
): RunnerQueue.Val | undefined {
  return sql
    .exec<RunnerRow>(
      "INSERT INTO runner (k, runner_id, owner_id, owner_type, name, kind, capacity, agent_id, created_at) " +
        "VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (k) DO NOTHING RETURNING " +
        COLUMNS,
      def.runnerId,
      def.ownerId,
      def.ownerType,
      def.name,
      def.kind,
      def.capacity,
      def.agentId ?? null,
      now,
    )
    .toArray()[0];
}

/** Revoke: the first time only, so revokedAt says when. */
function revokeRunner(
  sql: SqlStorage,
  now: number,
): RunnerQueue.Val | undefined {
  sql
    .exec<RunnerRow>(
      "UPDATE runner SET revoked_at = ? WHERE k = 1 AND revoked_at IS NULL RETURNING " +
        COLUMNS,
      now,
    )
    .toArray();
  return selectRunner(sql);
}

function setCapacity(
  sql: SqlStorage,
  capacity: number,
): RunnerQueue.Val | undefined {
  return sql
    .exec<RunnerRow>(
      "UPDATE runner SET capacity = ? WHERE k = 1 RETURNING " + COLUMNS,
      capacity,
    )
    .toArray()[0];
}

/** The runner reported in: when, and its free disk. */
function seen(
  sql: SqlStorage,
  now: number,
  diskFree: number | null,
): RunnerQueue.Val | undefined {
  return sql
    .exec<RunnerRow>(
      "UPDATE runner SET seen_at = ?, disk_free = ? WHERE k = 1 RETURNING " +
        COLUMNS,
      now,
      diskFree,
    )
    .toArray()[0];
}

export {
  runnerMigrations as migrations,
  insertRunner as insert,
  revokeRunner as revoke,
  seen,
  selectRunner as select,
  setCapacity,
};
