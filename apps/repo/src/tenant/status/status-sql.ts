// The status aspect's table (migrations/status): rows are added and read, and change only by being
// removed, which empties their words.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/status/0001-status.sql";
import migration0002 from "../../../migrations/status/0002-removed.sql";
import migration0003 from "../../../migrations/status/0003-assuming.sql";
import type * as Status from "./status.ts";

const statusMigrations: readonly Migration[] = [
  { aspect: "status", version: 1, name: "status", sql: migration0001 },
  { aspect: "status", version: 2, name: "removed", sql: migration0002 },
  { aspect: "status", version: 3, name: "assuming", sql: migration0003 },
];

type StatusRow = {
  readonly id: number;
  readonly at: number;
  readonly agentId: number;
  readonly session: string | null;
  readonly text: string;
  readonly issueRepoId: number | null;
  readonly issueRepo: string | null;
  readonly issueNumber: number | null;
  readonly issuePath: string | null;
  readonly assuming: string;
  readonly removedBy: number | null;
  readonly removedAt: number | null;
};

const COLUMNS =
  "seq AS id, at, agent_id AS agentId, session, text, issue_repo_id AS issueRepoId, issue_repo AS issueRepo, " +
  "issue_number AS issueNumber, issue_path AS issuePath, assuming, removed_by AS removedBy, removed_at AS removedAt";

function issueOf(row: StatusRow): Status.Issue | null {
  if (row.issueRepoId === null || row.issueRepo === null) return null;
  const repository = { repoId: row.issueRepoId, repo: row.issueRepo };
  if (row.issueNumber !== null)
    return { ...repository, number: row.issueNumber };
  return row.issuePath === null ? null : { ...repository, path: row.issuePath };
}

function fromRow(row: StatusRow): Status.Val {
  const assuming: unknown = JSON.parse(row.assuming);
  return {
    id: row.id,
    at: row.at,
    agentId: row.agentId,
    session: row.session,
    text: row.text,
    issue: issueOf(row),
    assuming: Array.isArray(assuming)
      ? assuming.filter((a): a is string => typeof a === "string")
      : [],
    removed:
      row.removedBy === null || row.removedAt === null
        ? null
        : { by: row.removedBy, at: row.removedAt },
  };
}

/** Who speaks, and when: what githost adds to the agent's own words. */
interface StatusSaid extends Status.Def {
  readonly at: number;
  readonly agentId: number;
  readonly creatorId: number | null;
  readonly session: string | null;
}

function insertStatus(sql: SqlStorage, said: StatusSaid): Status.Val {
  const { issue } = said;
  return fromRow(
    sql
      .exec<StatusRow>(
        "INSERT INTO status (at, agent_id, creator_id, session, text, issue_repo_id, issue_repo, " +
          "issue_number, issue_path, assuming) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
          COLUMNS,
        said.at,
        said.agentId,
        said.creatorId,
        said.session,
        said.text,
        issue?.repoId ?? null,
        issue?.repo ?? null,
        issue !== null && "number" in issue ? issue.number : null,
        issue !== null && "path" in issue ? issue.path : null,
        JSON.stringify(said.assuming),
      )
      .one(),
  );
}

function selectStatus(sql: SqlStorage, id: number): Status.Val | undefined {
  const row = sql
    .exec<StatusRow>("SELECT " + COLUMNS + " FROM status WHERE seq = ?", id)
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** Empty one's words, keeping its place; the first removal stands. */
function removeStatus(
  sql: SqlStorage,
  id: number,
  removed: Status.Removed,
): void {
  sql.exec(
    "UPDATE status SET text = '', assuming = '[]', removed_by = ?, removed_at = ? " +
      "WHERE seq = ? AND removed_at IS NULL",
    removed.by,
    removed.at,
    id,
  );
}

/** Statuses newest first, older than `before`: each `of` reads one index range. */
function listStatuses(
  sql: SqlStorage,
  of: Status.Of,
  before: number | null,
  limit: number,
): Status.Val[] {
  const whose =
    of.kind === "agent"
      ? "agent_id = ? AND "
      : of.kind === "creator"
        ? "creator_id = ? AND "
        : "";
  return sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE " +
        whose +
        "seq < ? ORDER BY seq DESC LIMIT ?",
      ...(of.kind === "all" ? [] : [of.accountId]),
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** The newest status of each of `agentIds` that has one: one index seek each (the caller bounds them). */
function selectLatest(
  sql: SqlStorage,
  agentIds: readonly number[],
): Map<number, Status.Val> {
  const rows = sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE seq IN (SELECT (SELECT MAX(s.seq) FROM status s WHERE s.agent_id = a.value) " +
        "FROM json_each(?) a)",
      JSON.stringify(agentIds),
    )
    .toArray();
  return new Map(rows.map((row) => [row.agentId, fromRow(row)]));
}

/** The last status before `s.seq` of the same agent, on the same issue, that was assuming something. */
const EARLIER =
  "SELECT MAX(e.seq) FROM status e INDEXED BY status_assuming WHERE e.agent_id = s.agent_id " +
  "AND e.issue_repo_id = s.issue_repo_id AND e.issue_number IS s.issue_number " +
  "AND e.issue_path IS s.issue_path AND e.seq < s.seq AND e.assuming <> '[]'";

/**
 * For each of `ids` (statuses, the caller bounds them) that named an issue and no longer says what it
 * was assuming, its agent's last one there that did: one index seek each.
 */
function selectEarlier(
  sql: SqlStorage,
  ids: readonly number[],
): Map<number, Status.Val> {
  const rows = sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE seq IN (SELECT (" +
        EARLIER +
        ") FROM json_each(?) j JOIN status s ON s.seq = j.value " +
        "WHERE s.issue_repo_id IS NOT NULL AND s.assuming = '[]' AND s.removed_at IS NULL)",
      JSON.stringify(ids),
    )
    .toArray();
  return new Map(rows.map((row) => [row.agentId, fromRow(row)]));
}

export {
  EARLIER,
  statusMigrations as migrations,
  insertStatus as insert,
  listStatuses as list,
  removeStatus as remove,
  selectEarlier,
  selectLatest,
  selectStatus as select,
};
