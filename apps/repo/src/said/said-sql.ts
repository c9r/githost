// The said aspect's table (migrations/said). Every read is one index range, a page at most.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/said/0001-said.sql";
import type { Removed } from "../tenant/status/status.ts";
import type * as Said from "./said.ts";

const migrations: readonly Migration[] = [
  { aspect: "said", version: 1, name: "said", sql: migration0001 },
];

type SaidRow = {
  readonly seq: number;
  readonly homeId: number;
  readonly statusId: number;
  readonly agentId: number;
  readonly at: number;
  readonly text: string;
  readonly number: number | null;
  readonly path: string | null;
  readonly assuming: string;
  readonly removedBy: number | null;
  readonly removedAt: number | null;
};

const COLUMNS =
  "seq, home_id AS homeId, status_id AS statusId, agent_id AS agentId, at, text, " +
  "issue_number AS number, issue_path AS path, assuming, removed_by AS removedBy, removed_at AS removedAt";

function fromRow(row: SaidRow): Said.Val {
  const assuming: unknown = JSON.parse(row.assuming);
  return {
    homeId: row.homeId,
    statusId: row.statusId,
    agentId: row.agentId,
    at: row.at,
    text: row.text,
    issue:
      row.number !== null
        ? { number: row.number }
        : row.path !== null
          ? { path: row.path }
          : null,
    assuming: Array.isArray(assuming)
      ? assuming.filter((a): a is string => typeof a === "string")
      : [],
    removed:
      row.removedBy === null || row.removedAt === null
        ? null
        : { by: row.removedBy, at: row.removedAt },
  };
}

/** Keep the copy, as the newest its agent said here; nothing where it's here already, or removed. */
function insert(sql: SqlStorage, agentId: number, def: Said.Def): void {
  if (select(sql, def) !== undefined) return;
  sql.exec(
    "UPDATE said SET newest = 0 WHERE agent_id = ? AND newest = 1",
    agentId,
  );
  sql.exec(
    "INSERT INTO said (home_id, status_id, agent_id, at, text, issue_number, issue_path, assuming) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    def.homeId,
    def.statusId,
    agentId,
    def.at,
    def.text,
    "number" in def.issue ? def.issue.number : null,
    "path" in def.issue ? def.issue.path : null,
    JSON.stringify(def.assuming),
  );
}

function select(sql: SqlStorage, ref: Said.Ref): Said.Val | undefined {
  const row = sql
    .exec<SaidRow>(
      "SELECT " + COLUMNS + " FROM said WHERE home_id = ? AND status_id = ?",
      ref.homeId,
      ref.statusId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/**
 * Empty the words, keeping the place; the first removal stands. One the repository hasn't been given
 * yet is recorded as removed, so a copy still on its way isn't kept when it arrives.
 */
function remove(
  sql: SqlStorage,
  ref: Said.Ref,
  agentId: number,
  removed: Removed,
): void {
  sql.exec(
    "INSERT INTO said (home_id, status_id, agent_id, at, text, assuming, newest, removed_by, removed_at) " +
      "VALUES (?, ?, ?, ?, '', '[]', 0, ?, ?) ON CONFLICT (home_id, status_id) DO UPDATE SET " +
      "text = '', assuming = '[]', removed_by = excluded.removed_by, removed_at = excluded.removed_at " +
      "WHERE removed_at IS NULL",
    ref.homeId,
    ref.statusId,
    agentId,
    removed.at,
    removed.by,
    removed.at,
  );
}

/** The index ranges an `of` reads, each a condition and what it binds. */
function rangesOf(
  of: Said.Of,
): readonly (readonly [string, readonly SqlStorageValue[]])[] {
  switch (of.kind) {
    case "issue":
      return [
        ...(of.number === undefined
          ? []
          : [["issue_number = ?", [of.number]] as const]),
        ...(of.path === undefined
          ? []
          : [["issue_path = ?", [of.path]] as const]),
      ];
    case "agent":
      return [["agent_id = ?", [of.agentId]]];
    case "newest":
      return [["newest = 1", []]];
    case "all":
      return [["TRUE", []]];
  }
}

/** Newest first, with one more than `limit` read of each range to know whether there's another page. */
function list(sql: SqlStorage, q: Said.Query): Said.List {
  const rows = rangesOf(q.of)
    .flatMap(([where, binds]) =>
      sql
        .exec<SaidRow>(
          "SELECT " +
            COLUMNS +
            " FROM said WHERE " +
            where +
            " AND seq < ? ORDER BY seq DESC LIMIT ?",
          ...binds,
          q.before ?? Number.MAX_SAFE_INTEGER,
          q.limit + 1,
        )
        .toArray(),
    )
    .toSorted((a, b) => b.seq - a.seq);
  const page = rows.slice(0, q.limit);
  return {
    statuses: page.map(fromRow),
    next: rows.length > q.limit ? (page.at(-1)?.seq ?? null) : null,
  };
}

export { insert, list, migrations, remove, select };
