// A commit's builds as one answer, for a watch on it (watches-once-ops.ts): still to come, going,
// finished, or none. Local SQL over two index ranges: the commit's own dispatches and runs.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";

interface CommitBuilds {
  /** Dispatches that may still start a build here: which ones isn't known yet. */
  readonly undecided: number;
  /** Builds queued or running. */
  readonly going: number;
  /** How the finished ones ended, counted. Of one workflow and event, the latest run counts. */
  readonly ended: ReadonlyMap<Ci.Conclusion, number>;
  /** Who began the latest of them, or whose push started none; null when no one did. */
  readonly by: Repo.Actor | null;
}

/**
 * A dispatch is undecided while it's pending, and while a runner that has it hasn't said what it
 * runs: a re-run not registered yet, or one whose workflow files couldn't be read here (`placed` 0).
 * Once they were read, its builds are in ci_runs already, as placeholders, or it has none. One whose
 * runner went silent has left ci_dispatch_watch: nothing more comes of it.
 */
const UNDECIDED =
  "(d.state = 'pending' OR (d.state = 'sent' AND (d.placed = 0 OR d.rerun_of IS NOT NULL) " +
  "AND EXISTS (SELECT 1 FROM ci_dispatch_watch w WHERE w.dispatch_id = d.dispatch_id) " +
  "AND NOT EXISTS (SELECT 1 FROM ci_registrations g WHERE g.dispatch_id = d.dispatch_id)))";

type LatestRow = {
  readonly runId: number;
  readonly status: Ci.Status;
  readonly conclusion: Ci.Conclusion | null;
  readonly actorId: number;
  readonly ownerId: number | null;
};

function selectCommitBuilds(sql: SqlStorage, oid: Repo.Oid): CommitBuilds {
  const { undecided } = sql
    .exec<{ undecided: number }>(
      "SELECT COALESCE(SUM" +
        UNDECIDED +
        ", 0) AS undecided FROM ci_dispatches d WHERE json_extract(d.body, '$.sha') = ?",
      oid,
    )
    .one();
  // With MAX, SQLite's other columns are that row's: each workflow and event's latest run.
  const runs = sql
    .exec<LatestRow>(
      "SELECT MAX(run_id) AS runId, status, conclusion, triggering_actor_id AS actorId, " +
        "triggering_actor_owner_id AS ownerId FROM ci_runs INDEXED BY ci_runs_head " +
        "WHERE head_oid = ? GROUP BY workflow_id, event ORDER BY runId DESC",
      oid,
    )
    .toArray();
  const ended = new Map<Ci.Conclusion, number>();
  let going = 0;
  for (const r of runs)
    if (r.status !== "completed" || r.conclusion === null) going += 1;
    else ended.set(r.conclusion, (ended.get(r.conclusion) ?? 0) + 1);
  const latest = runs[0];
  return {
    undecided,
    going,
    ended,
    by:
      latest === undefined
        ? selectPusher(sql, oid)
        : { accountId: latest.actorId, ownerId: latest.ownerId },
  };
}

/** Who asked for the commit's latest dispatch: whose push it was. */
function selectPusher(sql: SqlStorage, oid: Repo.Oid): Repo.Actor | null {
  const row = sql
    .exec<{ actorId: number | null; ownerId: number | null }>(
      "SELECT actor_id AS actorId, actor_owner_id AS ownerId FROM ci_dispatches " +
        "WHERE json_extract(body, '$.sha') = ? ORDER BY created_at DESC LIMIT 1",
      oid,
    )
    .toArray()[0];
  return row === undefined || row.actorId === null
    ? null
    : { accountId: row.actorId, ownerId: row.ownerId };
}

export type { CommitBuilds };
export { selectCommitBuilds };
