// The said aspect's table (migrations/said). Every read is one index range, a page at most.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/said/0001-said.sql";
import migration0002 from "../../migrations/said/0002-assuming.sql";
import migration0003 from "../../migrations/said/0003-answered.sql";
import migration0004 from "../../migrations/said/0004-no-answered.sql";
import migration0005 from "../../migrations/said/0005-assuming-in-words.sql";
import namesMigration0001 from "../../migrations/said-names/0001-names.sql";
import visibilityMigration0001 from "../../migrations/said-visibility/0001-visibility.sql";
import firstMigration0001 from "../../migrations/said-first/0001-first.sql";
import type * as Repo from "../repo/repo.ts";
import type { Issue, Removed } from "../tenant/status/status.ts";
import type { Names } from "./said-names-ops.ts";
import type * as Said from "./said.ts";

const migrations: readonly Migration[] = [
  { aspect: "said", version: 1, name: "said", sql: migration0001 },
  { aspect: "said", version: 2, name: "assuming", sql: migration0002 },
  { aspect: "said", version: 3, name: "answered", sql: migration0003 },
  { aspect: "said", version: 4, name: "no-answered", sql: migration0004 },
  { aspect: "said", version: 5, name: "assuming-in-words", sql: migration0005 },
  { aspect: "said-names", version: 1, name: "names", sql: namesMigration0001 },
  {
    aspect: "said-visibility",
    version: 1,
    name: "visibility",
    sql: visibilityMigration0001,
  },
  { aspect: "said-first", version: 1, name: "first", sql: firstMigration0001 },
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
  readonly removedBy: number | null;
  readonly removedAt: number | null;
  readonly names: string | null;
  readonly visibility: string | null;
  readonly first: string | null;
};

/** A copy with what its words name, and who could read the repository then: undefined for one kept before either was. */
interface Kept {
  readonly seq: number;
  readonly said: Said.Val;
  readonly names: Names | undefined;
  readonly visibility: Repo.Visibility | undefined;
}

const VISIBILITIES: readonly Repo.Visibility[] = [
  "public",
  "internal",
  "private",
];

const COLUMNS =
  "seq, home_id AS homeId, status_id AS statusId, agent_id AS agentId, at, text, " +
  "issue_number AS number, issue_path AS path, removed_by AS removedBy, removed_at AS removedAt, names, visibility, first";

function fromRow(row: SaidRow): Said.Val {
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
    // This column's own writer, insert() below.
    first: row.first === null ? null : (JSON.parse(row.first) as Issue),
    removed:
      row.removedBy === null || row.removedAt === null
        ? null
        : { by: row.removedBy, at: row.removedAt },
  };
}

const keptOf = (row: SaidRow): Kept => ({
  seq: row.seq,
  said: fromRow(row),
  names:
    row.names === null
      ? undefined
      : row.names === ""
        ? "hidden"
        : // This column's own writer, insert() below.
          (JSON.parse(row.names) as number[]),
  visibility: VISIBILITIES.find((v) => v === row.visibility),
});

/** What an issue is in the table. */
const issueColumns = (issue: Said.Issue | null) =>
  [
    issue !== null && "number" in issue ? issue.number : null,
    issue !== null && "path" in issue ? issue.path : null,
  ] as const;

/** Keep the copy, as the newest its agent said here; nothing where it's here already, or removed. */
function insert(
  sql: SqlStorage,
  agentId: number,
  def: Said.Def,
  {
    names,
    visibility,
  }: { readonly names: Names; readonly visibility: Repo.Visibility },
): void {
  if (select(sql, def) !== undefined) return;
  sql.exec(
    "UPDATE said SET newest = 0 WHERE agent_id = ? AND newest = 1",
    agentId,
  );
  sql.exec(
    "INSERT INTO said (home_id, status_id, agent_id, at, text, issue_number, issue_path, names, visibility, first) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    def.homeId,
    def.statusId,
    agentId,
    def.at,
    def.text,
    ...issueColumns(def.issue),
    names === "hidden" ? "" : JSON.stringify(names),
    visibility,
    def.first === null ? null : JSON.stringify(def.first),
  );
}

function select(sql: SqlStorage, ref: Said.Ref): Kept | undefined {
  const row = sql
    .exec<SaidRow>(
      "SELECT " + COLUMNS + " FROM said WHERE home_id = ? AND status_id = ?",
      ref.homeId,
      ref.statusId,
    )
    .toArray()[0];
  return row === undefined ? undefined : keptOf(row);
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
    "INSERT INTO said (home_id, status_id, agent_id, at, text, newest, removed_by, removed_at) " +
      "VALUES (?, ?, ?, ?, '', 0, ?, ?) ON CONFLICT (home_id, status_id) DO UPDATE SET " +
      "text = '', removed_by = excluded.removed_by, removed_at = excluded.removed_at " +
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

/** Newest first, at most `limit`, each with its place. */
function list(sql: SqlStorage, q: Said.Query): readonly Kept[] {
  return rangesOf(q.of)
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
          q.limit,
        )
        .toArray(),
    )
    .toSorted((a, b) => b.seq - a.seq)
    .slice(0, q.limit)
    .map(keptOf);
}

/** Each agent's newest here said after `since`, newest first: one range of said_newest. */
function newestSince(
  sql: SqlStorage,
  since: number,
  limit: number,
): readonly Kept[] {
  return sql
    .exec<SaidRow>(
      "SELECT " +
        COLUMNS +
        " FROM said INDEXED BY said_newest WHERE newest = 1 ORDER BY seq DESC LIMIT ?",
      limit,
    )
    .toArray()
    .filter((row) => row.at > since)
    .map(keptOf);
}

/** What one agent said here before `before` and after `since`, newest first: one range of said_agent. */
function beforeOf(
  sql: SqlStorage,
  agentId: number,
  before: number,
  since: number,
  limit: number,
): readonly Kept[] {
  return sql
    .exec<SaidRow>(
      "SELECT " +
        COLUMNS +
        " FROM said INDEXED BY said_agent WHERE agent_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
      agentId,
      before,
      limit,
    )
    .toArray()
    .filter((row) => row.at > since)
    .map(keptOf);
}

export type { Kept };
export { beforeOf, insert, list, migrations, newestSince, remove, select };
