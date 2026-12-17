// The said aspect's table (migrations/said). Every read is one index range, a page at most.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/said/0001-said.sql";
import migration0002 from "../../migrations/said/0002-assuming.sql";
import migration0003 from "../../migrations/said/0003-answered.sql";
import migration0004 from "../../migrations/said/0004-no-answered.sql";
import type { Removed } from "../tenant/status/status.ts";
import type * as Said from "./said.ts";

const migrations: readonly Migration[] = [
  { aspect: "said", version: 1, name: "said", sql: migration0001 },
  { aspect: "said", version: 2, name: "assuming", sql: migration0002 },
  { aspect: "said", version: 3, name: "answered", sql: migration0003 },
  { aspect: "said", version: 4, name: "no-answered", sql: migration0004 },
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

/** What an issue is in the table. */
const issueColumns = (issue: Said.Issue | null) =>
  [
    issue !== null && "number" in issue ? issue.number : null,
    issue !== null && "path" in issue ? issue.path : null,
  ] as const;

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
    ...issueColumns(def.issue),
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

/** The last status before `s.seq` of the same agent, on the same issue, that was assuming something. */
const EARLIER =
  "SELECT MAX(e.seq) FROM said e INDEXED BY said_assuming WHERE e.agent_id = s.agent_id " +
  "AND e.issue_number IS s.issue_number AND e.issue_path IS s.issue_path " +
  "AND e.seq < s.seq AND e.assuming <> '[]'";

/** Each agent's newest, with what it was last assuming there when it no longer says: one seek each. */
function withEarlier(sql: SqlStorage, page: readonly SaidRow[]): Said.Val[] {
  const rows = sql
    .exec<SaidRow>(
      "SELECT " +
        COLUMNS +
        " FROM said WHERE seq IN (SELECT (" +
        EARLIER +
        ") FROM json_each(?) j JOIN said s ON s.seq = j.value " +
        "WHERE s.assuming = '[]' AND s.removed_at IS NULL)",
      JSON.stringify(page.map((r) => r.seq)),
    )
    .toArray();
  const earlier = new Map(rows.map((r) => [r.agentId, fromRow(r)]));
  return page.map((r) => {
    return { ...fromRow(r), earlier: earlier.get(r.agentId) ?? null };
  });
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
    statuses:
      q.of.kind === "newest" ? withEarlier(sql, page) : page.map(fromRow),
    next: rows.length > q.limit ? (page.at(-1)?.seq ?? null) : null,
  };
}

export { EARLIER, insert, list, migrations, remove, select };
