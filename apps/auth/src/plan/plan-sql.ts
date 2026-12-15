// The plan aspect's DO SQL (migrations/plan/0001-initial.sql): the one PlanAssignment row of a
// payer's object, keyed by its id.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/plan/0001-initial.sql";
import type * as Plan from "./plan.ts";

/** The plan aspect's migrations, spread into the Domain's list. Append only. */
const planMigrations: readonly Migration[] = [
  { aspect: "plan", version: 1, name: "initial", sql: migration0001 },
];

const ASSIGNMENT_COLUMNS = "accountId, plan, source, reason, changedAt";

/** The plan set for `accountId`; undefined: the configured default. */
function selectAssignment(
  sql: SqlStorage,
  accountId: number,
): Plan.Assignment | undefined {
  return sql
    .exec<Plan.Assignment>(
      "SELECT " +
        ASSIGNMENT_COLUMNS +
        " FROM PlanAssignment WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

/** Set the plan. */
function upsertAssignment(
  sql: SqlStorage,
  assignment: Plan.Assignment,
): Plan.Assignment {
  return sql
    .exec<Plan.Assignment>(
      "INSERT INTO PlanAssignment (" +
        ASSIGNMENT_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET " +
        "plan = excluded.plan, source = excluded.source, reason = excluded.reason, " +
        "changedAt = excluded.changedAt RETURNING " +
        ASSIGNMENT_COLUMNS,
      assignment.accountId,
      assignment.plan,
      assignment.source,
      assignment.reason,
      assignment.changedAt,
    )
    .one();
}

export { planMigrations as migrations, selectAssignment, upsertAssignment };
