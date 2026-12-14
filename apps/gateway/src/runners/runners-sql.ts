// Runners, an aspect of the Account DO: DO SQL. The runners an account (a person or an org)
// registered, each with its credential's hash. Kept apart from `tokens`: a runner credential
// authenticates as no account, so the Account's verify() must never find it.
import type { Migration } from "../migrate";
import runners0001 from "../../migrations/runners/0001-runners.sql";
import type { RunnerKind, RunnerRow } from "./runners";

export const migrations: readonly Migration[] = [
  { aspect: "runners", version: 1, name: "runners", sql: runners0001 },
];

type Db = {
  id: string;
  name: string;
  kind: string;
  capacity: number;
  hash: string;
  created_at: number;
  created_by: string;
  last_used_at: number | null;
  revoked_at: number | null;
};

const rowOf = (r: Db): RunnerRow => ({
  id: r.id,
  name: r.name,
  kind: r.kind as RunnerKind,
  capacity: r.capacity,
  createdAt: r.created_at,
  createdBy: r.created_by,
  lastUsedAt: r.last_used_at,
  revokedAt: r.revoked_at,
});

/** Runners not removed, by name (at most MAX_RUNNERS). */
export function list(sql: SqlStorage): RunnerRow[] {
  return sql
    .exec<Db>(
      "SELECT * FROM runners WHERE revoked_at IS NULL ORDER BY name, id LIMIT 100",
    )
    .toArray()
    .map(rowOf);
}

export function count(sql: SqlStorage): number {
  return (
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM runners WHERE revoked_at IS NULL",
      )
      .toArray()[0]?.n ?? 0
  );
}

export function get(sql: SqlStorage, id: string): RunnerRow | undefined {
  const r = sql.exec<Db>("SELECT * FROM runners WHERE id = ?", id).toArray()[0];
  return r === undefined ? undefined : rowOf(r);
}

export function insert(
  sql: SqlStorage,
  r: Omit<RunnerRow, "lastUsedAt" | "revokedAt"> & { hash: string },
): void {
  sql.exec(
    "INSERT INTO runners (id, name, kind, capacity, hash, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
    r.id,
    r.name,
    r.kind,
    r.capacity,
    r.hash,
    r.createdAt,
    r.createdBy,
  );
}

/** Remove a runner: its credential stops at once. True if it was there. */
export function revoke(sql: SqlStorage, id: string, now: number): boolean {
  return (
    sql.exec(
      "UPDATE runners SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      now,
      id,
    ).rowsWritten > 0
  );
}

export function setCapacity(
  sql: SqlStorage,
  id: string,
  capacity: number,
): boolean {
  return (
    sql.exec(
      "UPDATE runners SET capacity = ? WHERE id = ? AND revoked_at IS NULL",
      capacity,
      id,
    ).rowsWritten > 0
  );
}

/** The live runner a credential's hash names, its last use touched at most once a minute. */
export function byHash(
  sql: SqlStorage,
  hash: string,
  now: number,
): RunnerRow | undefined {
  const r = sql
    .exec<Db>(
      "SELECT * FROM runners WHERE hash = ? AND revoked_at IS NULL",
      hash,
    )
    .toArray()[0];
  if (r === undefined) return undefined;
  if (r.last_used_at === null || now - r.last_used_at > 60_000)
    sql.exec("UPDATE runners SET last_used_at = ? WHERE id = ?", now, r.id);
  return rowOf(r);
}
