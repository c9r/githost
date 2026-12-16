// The issue-types aspect's table (migrations/issue-types/), and the only code that reads or writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/issue-types/0001-issue-types.sql";
import type { Migration } from "@githost/lib/migrate";
import * as IssueTypes from "./issue-types.ts";

const migrations: readonly Migration[] = [
  {
    aspect: "issue-types",
    version: 1,
    name: "issue-types",
    sql: migration0001,
  },
];

type Row = {
  readonly typeId: number;
  readonly name: string;
  readonly description: string | null;
  readonly color: string | null;
  readonly isEnabled: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const COLUMNS =
  "type_id AS typeId, name, description, color, is_enabled AS isEnabled, created_at AS createdAt, updated_at AS updatedAt";

function fromRow(r: Row): IssueTypes.Val {
  return {
    typeId: r.typeId,
    name: r.name,
    description: r.description,
    color: IssueTypes.COLORS.find((c) => c === r.color) ?? null,
    isEnabled: r.isEnabled !== 0,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** Every issue type, oldest first: at most MAX_ISSUE_TYPES. */
function selectAll(sql: SqlStorage): IssueTypes.Val[] {
  return sql
    .exec<Row>("SELECT " + COLUMNS + " FROM issue_types ORDER BY type_id")
    .toArray()
    .map(fromRow);
}

function selectOne(
  sql: SqlStorage,
  typeId: number,
): IssueTypes.Val | undefined {
  const r = sql
    .exec<Row>(
      "SELECT " + COLUMNS + " FROM issue_types WHERE type_id = ?",
      typeId,
    )
    .toArray()[0];
  return r === undefined ? undefined : fromRow(r);
}

/** The type named `name` (any case), other than `except`. */
function selectNamed(
  sql: SqlStorage,
  name: string,
  except: number | null,
): IssueTypes.Val | undefined {
  const r = sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM issue_types WHERE name = ? AND type_id IS NOT ?",
      name,
      except,
    )
    .toArray()[0];
  return r === undefined ? undefined : fromRow(r);
}

function count(sql: SqlStorage): number {
  return (
    sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM issue_types")
      .toArray()[0]?.n ?? 0
  );
}

function insert(sql: SqlStorage, save: IssueTypes.Save, now: number): number {
  const r = sql
    .exec<{ typeId: number }>(
      "INSERT INTO issue_types (name, description, color, is_enabled, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?) RETURNING type_id AS typeId",
      save.name,
      save.description,
      save.color,
      save.isEnabled ? 1 : 0,
      now,
      now,
    )
    .toArray()[0];
  if (r === undefined)
    throw new Error("issue_types: the insert answered no id");
  return r.typeId;
}

function update(
  sql: SqlStorage,
  typeId: number,
  save: IssueTypes.Save,
  now: number,
): void {
  sql
    .exec(
      "UPDATE issue_types SET name = ?, description = ?, color = ?, is_enabled = ?, " +
        "updated_at = MAX(updated_at, ?) WHERE type_id = ? RETURNING type_id",
      save.name,
      save.description,
      save.color,
      save.isEnabled ? 1 : 0,
      now,
      typeId,
    )
    .toArray();
}

function remove(sql: SqlStorage, typeId: number): void {
  sql
    .exec("DELETE FROM issue_types WHERE type_id = ? RETURNING type_id", typeId)
    .toArray();
}

export {
  migrations,
  selectAll,
  selectOne,
  selectNamed,
  count,
  insert,
  update,
  remove,
};
