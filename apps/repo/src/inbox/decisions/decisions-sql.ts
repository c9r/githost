// The decisions aspect's table: open decisions held by the principal (a review, a merge, a run's
// approval), fed by each repository's decisions feed (decisions-feed.ts) and applied by version. Only this module writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/decisions/0001-decisions.sql";
import migration0002 from "../../../migrations/decisions/0002-held-only.sql";
import type { Migration } from "@githost/lib/migrate";
import { isObject } from "../../tenant/tenant-parse.ts";
import { parseText } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";

const decisionsMigrations: readonly Migration[] = [
  { aspect: "decisions", version: 1, name: "decisions", sql: migration0001 },
  { aspect: "decisions", version: 2, name: "held-only", sql: migration0002 },
];

/** How long a closed decision is remembered: far past any queue's retries. */
const MARKER_MS = 7 * 86_400_000;

type DecisionRow = {
  readonly repoId: number;
  readonly path: string;
  readonly v: number;
  readonly open: number;
  readonly askedAt: number;
  readonly card: string;
};

const COLUMNS = "repo_id AS repoId, path, v, open, asked_at AS askedAt, card";

function decisionOf(r: DecisionRow): Inbox.DecisionEntry {
  const card = parseText(r.card);
  return {
    repoId: r.repoId,
    path: r.path,
    v: r.v,
    open: r.open !== 0,
    askedAt: r.askedAt,
    card: isObject(card) ? card : {},
  };
}

/** Apply each entry unless a newer one is here; forget closed ones a week old. */
function feedDecisions(
  sql: SqlStorage,
  entries: readonly Inbox.DecisionEntry[],
  now: number,
): void {
  for (const e of entries)
    sql
      .exec(
        "INSERT INTO decisions (repo_id, path, v, open, asked_at, card, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (repo_id, path) DO UPDATE SET v = excluded.v, open = excluded.open, " +
          "asked_at = excluded.asked_at, card = excluded.card, closed_at = excluded.closed_at " +
          "WHERE excluded.v > decisions.v RETURNING path",
        e.repoId,
        e.path,
        e.v,
        e.open ? 1 : 0,
        e.askedAt,
        JSON.stringify(e.card),
        e.open ? null : now,
      )
      .toArray();
  sql
    .exec(
      "DELETE FROM decisions WHERE open = 0 AND closed_at < ? RETURNING path",
      now - MARKER_MS,
    )
    .toArray();
}

/** Open decisions, oldest asked first, in `repoIds` (empty: all): a page at `offset`, and the total. */
function listDecisions(
  sql: SqlStorage,
  repoIds: readonly number[],
  offset: number,
  limit: number,
): Inbox.DecisionsAnswer {
  const where =
    "open = 1 AND (? = 0 OR repo_id IN (SELECT value FROM json_each(?)))";
  const ids = JSON.stringify(repoIds);
  const decisions = sql
    .exec<DecisionRow>(
      "SELECT " +
        COLUMNS +
        " FROM decisions WHERE " +
        where +
        " ORDER BY asked_at, repo_id, path LIMIT ? OFFSET ?",
      repoIds.length,
      ids,
      limit,
      offset,
    )
    .toArray()
    .map(decisionOf);
  const total = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM decisions WHERE " + where,
      repoIds.length,
      ids,
    )
    .one().n;
  return { decisions, total };
}

/** The repositories holding open decisions: at most `limit`, and whether there are more. */
function decisionRepos(
  sql: SqlStorage,
  limit: number,
): Inbox.DecisionReposAnswer {
  const ids = sql
    .exec<{ repoId: number }>(
      "SELECT DISTINCT repo_id AS repoId FROM decisions WHERE open = 1 ORDER BY repo_id LIMIT ?",
      limit + 1,
    )
    .toArray()
    .map((r) => r.repoId);
  return { repoIds: ids.slice(0, limit), more: ids.length > limit };
}

export {
  decisionRepos as repos,
  decisionsMigrations as migrations,
  feedDecisions as feed,
  listDecisions as list,
};
