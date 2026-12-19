// The archived backfill (directory 0011): a repository archived before repo/facts carried `archived`
// is asked to send its facts again, so the review lists that span repositories leave it out. A page
// of the Tenant's repositories a message, by id past the cursor, each one call to its Repo (POST
// /facts/archived, which records facts only if it's archived); the cursor's row goes after the last
// page. A Tenant with no repositories when the migration ran has no row, and never queues it.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { HttpError } from "@githost/lib/http-error";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as RepoClient from "../../repo/repo-client.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import type * as Tenant from "../tenant.ts";

/**
 * Repositories one message asks: its subrequests. No more than the Tenant's alarm may make (routes.ts
 * ALARM_BUDGETS; alarms.test.ts), or the drain never runs it.
 */
const ASKED_AT_ONCE = 4;

/** The cursor: past this repository id; undefined when there's nothing left to ask. */
function cursor(sql: SqlStorage): number | undefined {
  return sql
    .exec<{
      readonly after: number;
    }>("SELECT after FROM archived_backfill WHERE id = 1")
    .toArray()[0]?.after;
}

/** At a wake: a backfill pending is queued, unless its message already waits from an earlier wake. */
function resume(context: Tenant.Context, now: number): void {
  if (cursor(context.sql) === undefined) return;
  if (QueueSql.advance(context.sql, { type: "directory/archived" }, now))
    return;
  QueueSql.enqueue(
    context.sql,
    { type: "directory/archived" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * One page: each repository past the cursor asked, then the cursor moved past them, or its row gone
 * after the last. A repository that's gone (404) has nothing to send. Another failed call throws,
 * and the drain tries the page again: the calls are idempotent.
 */
async function step(context: Tenant.Context): Promise<void> {
  const { sql } = context;
  const after = cursor(sql);
  if (after === undefined) return;
  const ids = sql
    .exec<{
      readonly repoId: number;
    }>(
      "SELECT repo_id AS repoId FROM repos WHERE repo_id > ? ORDER BY repo_id LIMIT ?",
      after,
      ASKED_AT_ONCE,
    )
    .toArray()
    .map((r) => r.repoId);
  if (ids.length > 0) {
    const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "archived-facts", anonymous: true },
      rid: crypto.randomUUID(),
    });
    const access = { RepoDomain: context.env.RepoDomain, token };
    await Promise.all(
      ids.map(async (repoId) => {
        try {
          await RepoClient.sendArchivedFacts(access, repoId);
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) return;
          throw error;
        }
      }),
    );
  }
  const last = ids.at(-1);
  context.storage.transactionSync(() => {
    if (ids.length < ASKED_AT_ONCE || last === undefined) {
      sql.exec("DELETE FROM archived_backfill WHERE id = 1");
      return;
    }
    sql.exec("UPDATE archived_backfill SET after = ? WHERE id = 1", last);
    QueueSql.enqueue(
      sql,
      { type: "directory/archived" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: Date.now() },
    );
  });
}

export { ASKED_AT_ONCE, resume, step };
