// The runner-queue aspect's table: the one runner this queue is. Only this module writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/runner-queue/runner/0001-runner.sql";
import migration0002 from "../../migrations/runner-queue/runner/0002-agent.sql";
import migration0003 from "../../migrations/runner-queue/runner/0003-budgets.sql";
import migration0004 from "../../migrations/runner-queue/runner/0004-size.sql";
import migration0005 from "../../migrations/runner-queue/runner/0005-image.sql";
import migration0006 from "../../migrations/runner-queue/runner/0006-asked.sql";
import migration0007 from "../../migrations/runner-queue/runner/0007-ended.sql";
import migration0008 from "../../migrations/runner-queue/runner/0008-disk.sql";
import left0001 from "../../migrations/runner-queue/runner-left/0001-left.sql";
import conditions0001 from "../../migrations/runner-queue/runner-conditions/0001-conditions.sql";
import machine0001 from "../../migrations/runner-queue/runner-machine/0001-machine.sql";
import type { AgentImage } from "@githost/lib/agent-image";
import type { AgentSize } from "@githost/lib/agent-size";
import type { MachineState } from "@githost/lib/machine-state";
import type { Migration } from "@githost/lib/migrate";
import type * as RunnerQueue from "./runner-queue.ts";

const runnerMigrations: readonly Migration[] = [
  { aspect: "runner-queue", version: 1, name: "runner", sql: migration0001 },
  { aspect: "runner-queue", version: 2, name: "agent", sql: migration0002 },
  { aspect: "runner-queue", version: 3, name: "budgets", sql: migration0003 },
  { aspect: "runner-queue", version: 4, name: "size", sql: migration0004 },
  { aspect: "runner-queue", version: 5, name: "image", sql: migration0005 },
  { aspect: "runner-queue", version: 6, name: "asked", sql: migration0006 },
  { aspect: "runner-queue", version: 7, name: "ended", sql: migration0007 },
  { aspect: "runner-queue", version: 8, name: "disk", sql: migration0008 },
  // An aspect of its own, so no other branch's next number on `runner-queue` can be taken for it. It
  // changes only this table.
  { aspect: "runner-left", version: 1, name: "left", sql: left0001 },
  {
    aspect: "runner-conditions",
    version: 1,
    name: "conditions",
    sql: conditions0001,
  },
  { aspect: "runner-machine", version: 1, name: "machine", sql: machine0001 },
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
  readonly askedAt: number | null;
  readonly diskFree: number | null;
  readonly budgets: number | null;
  readonly size: AgentSize | null;
  readonly image: AgentImage | null;
  readonly leftAt: number | null;
  readonly leftHow: RunnerQueue.LeftHow | null;
  readonly conditions: string | null;
  readonly machineState: MachineState | null;
  readonly machineIdleMinutes: number | null;
};

const COLUMNS =
  "runner_id AS runnerId, owner_id AS ownerId, owner_type AS ownerType, name, kind, capacity, " +
  "agent_id AS agentId, " +
  "created_at AS createdAt, revoked_at AS revokedAt, seen_at AS seenAt, asked_at AS askedAt, disk_free AS diskFree, budgets, size, image, left_at AS leftAt, left_how AS leftHow, " +
  "machine_state AS machineState, machine_idle_minutes AS machineIdleMinutes, conditions";

const valOf = (row: RunnerRow | undefined): RunnerQueue.Val | undefined =>
  row === undefined
    ? undefined
    : {
        ...row,
        budgets: row.budgets === null ? null : row.budgets === 1,
        conditions: conditionsOf(row.conditions),
      };

/** The stored conditions; anything unreadable is none. */
function conditionsOf(text: string | null): readonly string[] {
  if (text === null) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed)
      ? parsed.filter((c): c is string => typeof c === "string")
      : [];
  } catch {
    return [];
  }
}

function selectRunner(sql: SqlStorage): RunnerQueue.Val | undefined {
  return valOf(
    sql
      .exec<RunnerRow>("SELECT " + COLUMNS + " FROM runner WHERE k = 1")
      .toArray()[0],
  );
}

/** The runner as registered; undefined when this queue holds one already. */
function insertRunner(
  sql: SqlStorage,
  def: RunnerQueue.Def & {
    readonly agentId?: number | undefined;
    readonly size?: AgentSize | undefined;
    readonly image?: AgentImage | undefined;
  },
  now: number,
): RunnerQueue.Val | undefined {
  const rows = sql
    .exec<RunnerRow>(
      "INSERT INTO runner (k, runner_id, owner_id, owner_type, name, kind, capacity, agent_id, size, image, created_at) " +
        "VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (k) DO NOTHING RETURNING " +
        COLUMNS,
      def.runnerId,
      def.ownerId,
      def.ownerType,
      def.name,
      def.kind,
      def.capacity,
      def.agentId ?? null,
      def.size ?? null,
      def.image ?? null,
      now,
    )
    .toArray();
  return valOf(rows[0]);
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
  const rows = sql
    .exec<RunnerRow>(
      "UPDATE runner SET capacity = ? WHERE k = 1 RETURNING " + COLUMNS,
      capacity,
    )
    .toArray();
  return valOf(rows[0]);
}

/** A container's size from its next start on, as a start chose it. */
function setSize(sql: SqlStorage, size: AgentSize): void {
  sql.exec("UPDATE runner SET size = ? WHERE k = 1", size);
}

/** A container's image from its next start on, as a start chose it. */
function setImage(sql: SqlStorage, image: AgentImage): void {
  sql.exec("UPDATE runner SET image = ? WHERE k = 1", image);
}

/** The runner reported in: when, its free disk, whether it can keep a budget, and what stands on it. */
function seen(
  sql: SqlStorage,
  now: number,
  diskFree: number | null,
  budgets: boolean,
  conditions: readonly string[],
): RunnerQueue.Val | undefined {
  const rows = sql
    .exec<RunnerRow>(
      "UPDATE runner SET seen_at = ?, disk_free = ?, budgets = ?, conditions = ? WHERE k = 1 RETURNING " +
        COLUMNS,
      now,
      diskFree,
      budgets ? 1 : 0,
      JSON.stringify(conditions),
    )
    .toArray();
  return valOf(rows[0]);
}

/** The runner asked for work (POST /jobs/take) at `now`. */
function asked(sql: SqlStorage, now: number): void {
  sql.exec("UPDATE runner SET asked_at = ? WHERE k = 1", now);
}

/**
 * The runner's socket closed with none left, at `now` and `how`: once per going offline. Its row in
 * memory follows, so the watch and the view read it without another read.
 */
function left(
  sql: SqlStorage,
  now: number,
  how: RunnerQueue.LeftHow,
): RunnerQueue.Val | undefined {
  const rows = sql
    .exec<RunnerRow>(
      "UPDATE runner SET left_at = ?, left_how = ? WHERE k = 1 RETURNING " +
        COLUMNS,
      now,
      how,
    )
    .toArray();
  return valOf(rows[0]);
}

/** The end of the container started at `start` is heard: false if it, or a later one's, was already. */
function endedFirst(sql: SqlStorage, start: number): boolean {
  return (
    sql
      .exec(
        "UPDATE runner SET ended_start = ? WHERE k = 1 AND (ended_start IS NULL OR ended_start < ?) RETURNING k",
        start,
        start,
      )
      .toArray().length > 0
  );
}

/** The mark its container's free disk was last told past (0008-disk.sql). */
function selectDiskTold(sql: SqlStorage): number {
  return (
    sql
      .exec<{ readonly told: number }>(
        "SELECT disk_told AS told FROM runner WHERE k = 1",
      )
      .toArray()[0]?.told ?? 0
  );
}

function setDiskTold(sql: SqlStorage, told: number): void {
  sql.exec("UPDATE runner SET disk_told = ? WHERE k = 1", told);
}

/** Its machine as its agent's Account has now been told. */
function setMachine(
  sql: SqlStorage,
  state: MachineState,
  idleMinutes: number | null,
): RunnerQueue.Val | undefined {
  return valOf(
    sql
      .exec<RunnerRow>(
        "UPDATE runner SET machine_state = ?, machine_idle_minutes = ? WHERE k = 1 RETURNING " +
          COLUMNS,
        state,
        idleMinutes,
      )
      .toArray()[0],
  );
}

export {
  runnerMigrations as migrations,
  asked,
  endedFirst,
  left,
  selectDiskTold,
  setDiskTold,
  insertRunner as insert,
  revokeRunner as revoke,
  seen,
  selectRunner as select,
  setCapacity,
  setSize,
  setImage,
  setMachine,
};
