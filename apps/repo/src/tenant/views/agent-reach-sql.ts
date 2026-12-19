// The home's agents' repository counts as kept (views 0016): their parts, moved by triggers on every
// row a count reads, and the mark the same write sets, for the directory to hear them again.
import type { SqlStorage } from "@cloudflare/workers-types";

/** Up to `limit` marked accounts, by id. */
function selectMarks(sql: SqlStorage, limit: number): number[] {
  return sql
    .exec<{ readonly id: number }>(
      "SELECT account_id AS id FROM agent_reach_counts WHERE marked = 1 ORDER BY account_id LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** Whether any account is marked. */
function anyMarks(sql: SqlStorage): boolean {
  return (
    sql
      .exec("SELECT 1 FROM agent_reach_counts WHERE marked = 1 LIMIT 1")
      .toArray().length > 0
  );
}

/** Forget the marks of `ids`. */
function clearMarks(sql: SqlStorage, ids: readonly number[]): void {
  if (ids.length === 0) return;
  sql.exec(
    "UPDATE agent_reach_counts SET marked = 0 WHERE account_id IN (SELECT value FROM json_each(?)) AND marked = 1",
    JSON.stringify(ids),
  );
}

/** Mark `ids` again (a write that failed). */
function markAgain(sql: SqlStorage, ids: readonly number[]): void {
  if (ids.length === 0) return;
  sql.exec(
    "UPDATE agent_reach_counts SET marked = 1 WHERE account_id IN (SELECT value FROM json_each(?))",
    JSON.stringify(ids),
  );
}

/** Whether a views/agent-reach write is on the queue. */
function selectQueued(sql: SqlStorage): boolean {
  return (
    sql
      .exec<{ readonly queued: number }>(
        "SELECT queued FROM agent_reach_state WHERE id = 1",
      )
      .toArray()[0]?.queued === 1
  );
}

function setQueued(sql: SqlStorage, queued: boolean): void {
  sql.exec(
    "UPDATE agent_reach_state SET queued = ? WHERE id = 1",
    queued ? 1 : 0,
  );
}

/** What an agent has been given here, as kept (views 0016): its count's parts. */
interface Given {
  readonly id: number;
  /** Its collaborator rows on listed repositories. */
  readonly own: number;
  /** Its shut_out rows on listed repositories with no collaborator row beside them. */
  readonly shut: number;
  /** Whether it has an "all of" row: then its count is the owner's repositories less `shut`. */
  readonly whole: boolean;
}

/** The kept parts of `ids`' counts, one row each; an agent with none has been given nothing. */
function selectGiven(
  sql: SqlStorage,
  ids: readonly number[],
): Map<number, Given> {
  const out = new Map<number, Given>();
  if (ids.length === 0) return out;
  for (const r of sql
    .exec<{ id: number; own: number; shut: number; whole: number }>(
      "SELECT account_id AS id, own, shut, whole FROM agent_reach_counts " +
        "WHERE account_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    )
    .toArray())
    out.set(r.id, { id: r.id, own: r.own, shut: r.shut, whole: r.whole === 1 });
  return out;
}

export type { Given };
export {
  anyMarks,
  clearMarks,
  markAgain as mark,
  selectGiven,
  selectMarks,
  selectQueued,
  setQueued,
};
