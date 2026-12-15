// The one way a write records an event: into the repository's own log (repo_events, webhooks' and
// the API's source), and through each recorder that keeps a stream downstream (replication to the
// payer's Tenant; notify's to Inboxes joins here). Call it inside the transaction of the write it
// records, after the write: everything it does is local and synchronous, and delivery is queued.
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as EventsSql from "./events-sql.ts";
import type * as Events from "./events.ts";

/** Record `event`: its seq in the repository's log. */
function recordEvent(
  context: ReplicationOps.Recording,
  event: Events.Def,
  now: number,
): number {
  const seq = EventsSql.append(context.sql, event, now);
  ReplicationOps.record(context, event, now);
  return seq;
}

export { recordEvent as event };
