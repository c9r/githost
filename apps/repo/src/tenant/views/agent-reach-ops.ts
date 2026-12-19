// The home's agents' repository counts, copied to the directory (agent_reach, repo's table) for the site
// administrators' list of agents: what each has been given. Triggers keep each agent's count as
// its parts and mark it when they move (views 0016); a request or a drain that leaves marks queues
// one views/agent-reach, which reads a page of them, one row each, and writes the home's own agents'
// in one batch (the directory 1). A repository listed or unlisted moves its agents' counters a page
// at a time first (views 0016's agent_reach_repos), so no one act moves more than a page. A
// failed write puts its marks back and tries again a minute on.
import { reads } from "@githost/directory/d1";
import { setAgentReach } from "@githost/directory/repos";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as AgentReachSql from "./agent-reach-sql.ts";

/** Marked agents one write reads (one row each of accounts and of their counts). */
const REACH_PAGE = 50;
/** How long a mark waits for others before its write: a burst of grants goes in one batch. */
const COALESCE_MS = 2_000;
/** A failed write's next try. */
const RETRY_MS = 60_000;
/** Counts for a display yield to the Tenant's other queued work. */
const REACH_PRIORITY = Queue.PRIORITY_IDLE;

/** Queue views/agent-reach for `at` when there are marks and none is queued. */
function queueAt(context: Tenant.Context, at: number): void {
  const { sql } = context;
  if (AgentReachSql.selectQueued(sql)) return;
  if (
    !AgentReachSql.anyMarks(sql) &&
    AgentReachSql.selectMoving(sql) === undefined
  )
    return;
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
 * views/agent-reach: read a page of the marked agents' kept counts and write the home's own (an agent
 * of another owner, given rows here, is its home's to count) to the directory. Never throws: a failed
 * write marks them again for a try a minute on. Marks taken before the write's await, so a grant
 * changed during it marks its agent afresh.
 */
async function write(context: Tenant.Context, now: number): Promise<void> {
  const { sql } = context;
  AgentReachSql.setQueued(sql, false);
  // A repository listed or unlisted: a page of the agents holding rows on it move first, so what's
  // written below has them.
  const moving = AgentReachSql.selectMoving(sql);
  if (moving !== undefined)
    context.storage.transactionSync(() =>
      AgentReachSql.moveAgents(sql, moving, REACH_PAGE),
    );
  const ids = AgentReachSql.selectMarks(sql, REACH_PAGE);
  AgentReachSql.clearMarks(sql, ids);
  const owner = context.entity.tenantId;
  const given = AgentReachSql.selectGiven(sql, ids);
  const counts = DirectorySql.selectAccounts(sql, ids)
    .filter((a) => a.kind === "Bot" && a.ownerId === owner)
    .map((a) => {
      const g = given.get(a.accountId);
      return {
        id: a.accountId,
        repos: g?.own ?? 0,
        shut: g?.shut ?? 0,
        whole: g?.whole ?? false,
        received: g?.received ?? 0,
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

export { REACH_PAGE, queueIfMarked, write };
