// The home's agents' repository counts, copied to the directory (agent_reach, repo's table) for the site
// administrators' list of agents, as main's account_reach was. Triggers mark an agent when a row
// its count reads changes (views 0008); a request or a drain that leaves marks queues one
// views/agent-reach, which counts a page of them and writes the home's own agents' counts in one
// batch (the directory 1). A failed write puts its marks back and tries again a minute on.
import { reads } from "@githost/directory/d1";
import { setAgentReach } from "@githost/directory/repos";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as MadeOps from "../reach/made-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as AgentReachSql from "./agent-reach-sql.ts";

/** Marked agents one write counts (one bound id each in the accounts read, under DO SQL's 100). */
const REACH_PAGE = 50;
/** How long a mark waits for others before its write: a burst of grants goes in one batch. */
const COALESCE_MS = 2_000;
/** A failed write's next try. */
const RETRY_MS = 60_000;
/** Counts for a display yield to the Tenant's other queued work. */
const REACH_PRIORITY = Queue.PRIORITY_BACKGROUND + 1;

/** Queue views/agent-reach for `at` when there are marks and none is queued. */
function queueAt(context: Tenant.Context, at: number): void {
  const { sql } = context;
  if (AgentReachSql.selectQueued(sql) || !AgentReachSql.anyMarks(sql)) return;
  AgentReachSql.setQueued(sql, true);
  QueueSql.enqueue(
    sql,
    { type: "views/agent-reach" },
    { priority: REACH_PRIORITY, scheduled: at },
  );
}

/** After a request or a drain: what its grant changes marked gets its write. */
function queueIfMarked(context: Tenant.Context, now: number): void {
  queueAt(context, now + COALESCE_MS);
}

/**
 * views/agent-reach: count a page of the marked agents and write the home's own (an agent of
 * another owner, granted here, is its home's to count) to the directory. Never throws: a failed
 * write marks them again for a try a minute on. Marks taken before the write's await, so a grant
 * changed during it marks its agent afresh.
 */
async function write(context: Tenant.Context, now: number): Promise<void> {
  const { sql } = context;
  AgentReachSql.setQueued(sql, false);
  const ids = AgentReachSql.selectMarks(sql, REACH_PAGE);
  AgentReachSql.clearMarks(sql, ids);
  // Once: an agent that others are made below is never one an agent made.
  AgentReachSql.markBelow(sql, ids);
  const owner = context.entity.tenantId;
  const counts = DirectorySql.selectAccounts(sql, ids)
    .filter((a) => a.kind === "Bot" && a.ownerId === owner)
    .map((a) => {
      const made = MadeOps.of(context, a.accountId);
      return {
        id: a.accountId,
        repos: AgentReachSql.countReach(
          sql,
          a.accountId,
          made?.anchorId ?? a.accountId,
          made?.repos ?? null,
        ),
      };
    });
  try {
    await setAgentReach(
      {
        reads: reads(context.env.directory),
        expected: DIRECTORY_MIGRATIONS.length,
      },
      owner,
      counts,
    );
  } catch (error) {
    console.error("views/agent-reach: the directory write failed", error);
    AgentReachSql.mark(
      sql,
      counts.map((c) => c.id),
    );
    queueAt(context, now + RETRY_MS);
    return;
  }
  queueIfMarked(context, now);
}

export { queueIfMarked, write };
