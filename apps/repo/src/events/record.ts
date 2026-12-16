// The one way a write records an event: into the repository's own log (repo_events, webhooks' and
// the API's source), and through each recorder that keeps a stream downstream: replication to the
// payer's Tenant, and notify's notifications to each recipient's Inbox. Call it inside the
// transaction of the write it records, after the write: everything it does is local and
// synchronous, and delivery is queued.
import * as CiDispatchOps from "../ci/ci-dispatch-ops.ts";
import * as CiDefaultOps from "../ci/ci-default-ops.ts";
import * as NotifyRecord from "../notify/notify-record.ts";
import * as PushHooksOps from "../pushhooks/pushhooks-ops.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type { Role } from "../repo/actions.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as WatchesOnceArm from "../watches/watches-once-arm.ts";
import * as WebhooksOps from "../webhooks/webhooks-ops.ts";
import * as EventsSql from "./events-sql.ts";
import type * as Events from "./events.ts";

/**
 * Record `event`: its seq in the repository's log. `role`: its actor's here as they did it, when the
 * caller has it, for register.ts's hooks (which hear only writers unless they say otherwise).
 */
function recordEvent(
  context: ReplicationOps.Recording,
  event: Events.Def,
  now: number,
  role: Role | null = null,
): number {
  const seq = EventsSql.append(context.sql, event, now);
  // The repository's row as the change left it (a rename, a transfer): what the recorders report.
  const repo = RepoSql.select(context.sql);
  if (repo === undefined) return seq;
  ReplicationOps.record(context, repo, event, now);
  NotifyRecord.record(
    { sql: context.sql, entity: repo },
    { ...event, seq, at: now },
    ReplicationOps.inboxOutbox(context, repo, now),
  );
  // CI triggers on the event as recorded: a push to a branch or tag becomes a pending dispatch.
  CiDispatchOps.record(context, repo.repoId, { ...event, seq }, now);
  // And what the default branch's workflows listen for besides: schedules, issues and comments.
  CiDefaultOps.recorded(context, repo, { ...event, seq }, now);
  // Webhooks: a fan-out queued when an active hook subscribes to what it is on GitHub.
  WebhooksOps.recorded(context, seq, event, now);
  // register.ts's `issues` hooks: a reaction queued when one reacts to it.
  PushHooksOps.recorded(context.sql, seq, event, role, now);
  // Watches that answer once: whoever waits on what this finished is told (watches/done).
  WatchesOnceArm.eventRecorded(
    context.sql,
    event,
    WebhooksOps.githubEvents(event),
  );
  return seq;
}

export { recordEvent as event };
