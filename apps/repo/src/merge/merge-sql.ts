// The merge aspect's tables (migrations/merge). Only this module writes them.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/merge/0001-merge.sql";
import type * as Pulls from "../pulls/pulls.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Merge from "./merge.ts";

const mergeMigrations: readonly Migration[] = [
  { aspect: "merge", version: 1, name: "merge", sql: migration0001 },
];

/** The aspect's versions table (@githost/lib/versions). */
const VERSIONS_TABLE = "merge_versions";

const METHODS: readonly Pulls.MergeMethod[] = ["merge", "squash", "rebase"];

// ---- checks ----

/** The stored check for pull `number`, whatever (head, tip) it was computed for. */
function selectCheck(sql: SqlStorage, number: number): Merge.Check | undefined {
  const row = sql
    .exec<{
      head: string;
      tip: string;
      methods: string;
      owners: string | null;
      at: number;
    }>(
      "SELECT head_oid AS head, tip_oid AS tip, methods, owners, at FROM merge_checks WHERE number = ?",
      number,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  // Written only by putCheck from typed values.
  const methods: Merge.Methods = JSON.parse(row.methods);
  const owners: Merge.Owners | null =
    row.owners === null ? null : JSON.parse(row.owners);
  return { head: row.head, tip: row.tip, methods, owners, at: row.at };
}

function putCheck(sql: SqlStorage, number: number, check: Merge.Check): void {
  sql.exec(
    "INSERT INTO merge_checks (number, head_oid, tip_oid, methods, owners, at) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (number) DO UPDATE SET head_oid = excluded.head_oid, tip_oid = excluded.tip_oid, " +
      "methods = excluded.methods, owners = excluded.owners, at = excluded.at",
    number,
    check.head,
    check.tip,
    JSON.stringify(check.methods),
    check.owners === null ? null : JSON.stringify(check.owners),
    check.at,
  );
}

// ---- auto-merge ----

function selectAutoMerge(
  sql: SqlStorage,
  number: number,
): Pulls.AutoMerge | null {
  const row = sql
    .exec<{
      method: string;
      commitTitle: string | null;
      commitMessage: string | null;
      byId: number;
      byOwnerId: number | null;
    }>(
      "SELECT method, commit_title AS commitTitle, commit_message AS commitMessage, " +
        "enabled_by_id AS byId, enabled_by_owner_id AS byOwnerId FROM auto_merge WHERE number = ?",
      number,
    )
    .toArray()[0];
  if (row === undefined) return null;
  return {
    enabledBy: { accountId: row.byId, ownerId: row.byOwnerId },
    method: METHODS.find((m) => m === row.method) ?? "merge",
    commitTitle: row.commitTitle,
    commitMessage: row.commitMessage,
  };
}

function putAutoMerge(
  sql: SqlStorage,
  number: number,
  auto: Pulls.AutoMerge,
  at: Repo.Millis,
): void {
  sql.exec(
    "INSERT INTO auto_merge (number, method, commit_title, commit_message, enabled_by_id, enabled_by_owner_id, enabled_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (number) DO UPDATE SET method = excluded.method, " +
      "commit_title = excluded.commit_title, commit_message = excluded.commit_message, " +
      "enabled_by_id = excluded.enabled_by_id, enabled_by_owner_id = excluded.enabled_by_owner_id, " +
      "enabled_at = excluded.enabled_at",
    number,
    auto.method,
    auto.commitTitle,
    auto.commitMessage,
    auto.enabledBy.accountId,
    auto.enabledBy.ownerId,
    at,
  );
}

/** Turn auto-merge off; whether it was on. */
function deleteAutoMerge(sql: SqlStorage, number: number): boolean {
  return (
    sql
      .exec("DELETE FROM auto_merge WHERE number = ? RETURNING number", number)
      .toArray().length > 0
  );
}

/** The open pulls with auto-merge on whose head is `oid`: a check finishing there reconsiders them. */
function selectAutoMergeAtHead(
  sql: SqlStorage,
  oid: Repo.Oid,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT a.number FROM auto_merge a JOIN pulls p ON p.number = a.number WHERE p.head_oid = ? " +
        "ORDER BY a.number LIMIT ?",
      oid,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

// ---- the coalescing marks ----

/** Mark a compute queued for `number`; whether it wasn't (the caller then enqueues merge/compute). */
function markCompute(sql: SqlStorage, number: number, at: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO merge_compute (number, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING number",
        number,
        at,
      )
      .toArray().length > 0
  );
}

function clearCompute(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM merge_compute WHERE number = ?", number);
}

/** Mark an auto-merge attempt queued for `number`; whether it wasn't. */
function markAttempt(sql: SqlStorage, number: number, at: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO merge_attempt (number, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING number",
        number,
        at,
      )
      .toArray().length > 0
  );
}

function clearAttempt(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM merge_attempt WHERE number = ?", number);
}

// ---- the retention sweep's mark ----

function armSweep(sql: SqlStorage, due: number): boolean {
  return (
    sql
      .exec(
        "UPDATE merge_sweep SET due = ? WHERE one = 1 AND due IS NULL RETURNING due",
        due,
      )
      .toArray().length > 0
  );
}

function setSweepDue(sql: SqlStorage, due: number | null): void {
  sql.exec("UPDATE merge_sweep SET due = ? WHERE one = 1", due);
}

function selectNextSweepDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>(
      "SELECT MIN(kept_until) AS due FROM merge_versions",
    )
    .one().due;
}

export {
  mergeMigrations as migrations,
  VERSIONS_TABLE,
  selectCheck,
  putCheck,
  selectAutoMerge,
  putAutoMerge,
  deleteAutoMerge,
  selectAutoMergeAtHead,
  markCompute,
  clearCompute,
  markAttempt,
  clearAttempt,
  armSweep,
  setSweepDue,
  selectNextSweepDue,
};
