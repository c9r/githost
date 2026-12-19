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
  /** Whether it has an "all of" row: then its count here is the owner's repositories less `shut`. */
  readonly whole: boolean;
  /** Its rows at other owners' Tenants (received_grants), added to what it has here. */
  readonly received: number;
}

/** The kept parts of `ids`' counts, one row each; an agent with none has been given nothing. */
function selectGiven(
  sql: SqlStorage,
  ids: readonly number[],
): Map<number, Given> {
  const out = new Map<number, Given>();
  if (ids.length === 0) return out;
  for (const r of sql
    .exec<{
      id: number;
      own: number;
      shut: number;
      whole: number;
      received: number;
    }>(
      "SELECT account_id AS id, own, shut, whole, received FROM agent_reach_counts " +
        "WHERE account_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    )
    .toArray())
    out.set(r.id, {
      id: r.id,
      own: r.own,
      shut: r.shut,
      whole: r.whole === 1,
      received: r.received,
    });
  return out;
}

/**
 * A repository whose agents' counters are still moving (views 0016's agent_reach_repos): listed or
 * not, and the agents with ids in (done, upto] still to move.
 */
interface Moving {
  readonly repoId: number;
  readonly listed: boolean;
  readonly done: number;
  readonly upto: number;
}

/** The first repository still moving, by its partial index. */
function selectMoving(sql: SqlStorage): Moving | undefined {
  const r = sql
    .exec<{ repoId: number; listed: number; done: number; upto: number }>(
      "SELECT repo_id AS repoId, listed, done, upto FROM agent_reach_repos WHERE done < upto " +
        "ORDER BY repo_id LIMIT 1",
    )
    .toArray()[0];
  return r === undefined
    ? undefined
    : { repoId: r.repoId, listed: r.listed === 1, done: r.done, upto: r.upto };
}

/**
 * Move up to `limit` of `m`'s agents, the next by id holding a row on it: each one's counters to
 * whether the repository is listed, and its mark set; then the cursor past them, or through when
 * they were the last. An unlisted repository moved through, with no agent's row left on it, goes.
 * In the caller's transaction. How many agents moved.
 */
function moveAgents(sql: SqlStorage, m: Moving, limit: number): number {
  const ids = sql
    .exec<{ id: number }>(
      "SELECT account_id AS id FROM (" +
        "SELECT account_id FROM access WHERE repo_id = ?1 AND account_id > ?2 AND account_id <= ?3 AND account_id >= ?4 " +
        "UNION SELECT account_id FROM shut_out WHERE repo_id = ?1 AND account_id > ?2 AND account_id <= ?3 AND account_id >= ?4" +
        ") ORDER BY account_id LIMIT ?5",
      m.repoId,
      m.done,
      m.upto,
      AGENT_IDS,
      limit,
    )
    .toArray()
    .map((r) => r.id);
  const delta = m.listed ? 1 : -1;
  const page = JSON.stringify(ids);
  if (ids.length > 0) {
    sql.exec(
      "INSERT OR IGNORE INTO agent_reach_counts (account_id) SELECT value FROM json_each(?)",
      page,
    );
    sql.exec(
      "UPDATE agent_reach_counts SET own = own + ?1, marked = 1 WHERE account_id IN (" +
        "SELECT a.account_id FROM access a WHERE a.repo_id = ?2 AND a.account_id IN (SELECT value FROM json_each(?3)))",
      delta,
      m.repoId,
      page,
    );
    sql.exec(
      "UPDATE agent_reach_counts SET shut = shut + ?1, marked = 1 WHERE account_id IN (" +
        "SELECT s.account_id FROM shut_out s WHERE s.repo_id = ?2 AND s.account_id IN (SELECT value FROM json_each(?3)) " +
        "AND NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = s.repo_id AND a.account_id = s.account_id))",
      delta,
      m.repoId,
      page,
    );
  }
  const done = ids.length < limit ? m.upto : (ids.at(-1) ?? m.upto);
  sql.exec(
    "UPDATE agent_reach_repos SET done = ? WHERE repo_id = ?",
    done,
    m.repoId,
  );
  if (done >= m.upto && !m.listed)
    sql.exec(
      "DELETE FROM agent_reach_repos WHERE repo_id = ?1 " +
        "AND NOT EXISTS (SELECT 1 FROM access WHERE repo_id = ?1 AND account_id >= ?2) " +
        "AND NOT EXISTS (SELECT 1 FROM shut_out WHERE repo_id = ?1 AND account_id >= ?2)",
      m.repoId,
      AGENT_IDS,
    );
  return ids.length;
}

/** Agents' ids start here (accounts are below). */
const AGENT_IDS = 1_073_741_824;

export type { Given, Moving };
export {
  anyMarks,
  clearMarks,
  markAgain as mark,
  moveAgents,
  selectGiven,
  selectMarks,
  selectMoving,
  selectQueued,
  setQueued,
};
