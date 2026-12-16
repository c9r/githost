// The project-items aspect's table (migrations/project-items): the Projects each issue or pull
// request here is an item of. Every statement reads or writes one issue's rows by key.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/project-items/0001-project-items.sql";

const projectItemsMigrations: readonly Migration[] = [
  {
    aspect: "project-items",
    version: 1,
    name: "project-items",
    sql: migration0001,
  },
];

/** One Project an issue is an item of. */
interface Membership {
  readonly projectId: number;
  readonly itemId: number;
}

/** The issue is item `itemId` of Project `projectId`: recorded, or its item id told again. */
function join(
  sql: SqlStorage,
  number: number,
  m: Membership,
  now: number,
): void {
  sql.exec(
    "INSERT INTO project_items (number, project_id, item_id, joined_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (number, project_id) DO UPDATE SET item_id = excluded.item_id",
    number,
    m.projectId,
    m.itemId,
    now,
  );
}

/** The item id the Project answered, on a membership still here (none is made). */
function rejoin(sql: SqlStorage, number: number, m: Membership): void {
  sql.exec(
    "UPDATE project_items SET item_id = ? WHERE number = ? AND project_id = ?",
    m.itemId,
    number,
    m.projectId,
  );
}

/** The issue is no longer an item of `projectId`. */
function leave(sql: SqlStorage, number: number, projectId: number): void {
  sql.exec(
    "DELETE FROM project_items WHERE number = ? AND project_id = ?",
    number,
    projectId,
  );
}

/**
 * The issue changed: each of its Projects not already waiting is marked waiting, and returned, so the
 * caller queues one message for each. One waiting already reads the change when it runs.
 */
function markChanged(sql: SqlStorage, number: number): number[] {
  return sql
    .exec<{ project_id: number }>(
      "UPDATE project_items SET pending = 1 WHERE number = ? AND pending = 0 RETURNING project_id",
      number,
    )
    .toArray()
    .map((r) => r.project_id);
}

/** A message for it runs: no longer waiting. False when the row is gone (the item left). */
function take(sql: SqlStorage, number: number, projectId: number): boolean {
  return (
    sql
      .exec(
        "UPDATE project_items SET pending = 0 WHERE number = ? AND project_id = ? RETURNING number",
        number,
        projectId,
      )
      .toArray().length > 0
  );
}

/** The Projects the issue is an item of, by Project id. */
function memberships(sql: SqlStorage, number: number): Membership[] {
  return sql
    .exec<{ project_id: number; item_id: number }>(
      "SELECT project_id, item_id FROM project_items WHERE number = ? ORDER BY project_id",
      number,
    )
    .toArray()
    .map((r) => ({ projectId: r.project_id, itemId: r.item_id }));
}

export type { Membership };
export {
  projectItemsMigrations as migrations,
  join,
  leave,
  markChanged,
  memberships,
  rejoin,
  take,
};
