// The one way a write records an event: into the repository's own log (repo_events, webhooks' and
// the API's source, and the one outbox the fan-out reads for the payer's Tenant and each
// recipient's Inbox: replication-ops.ts). Call it inside the transaction of the write it records,
// after the write: everything it does is local and synchronous, and delivery is queued. What it
// costs the writer doesn't grow with who hears it: the log row and, at most, one fan-out message.
import { isAgentId } from "@githost/directory/read";
import * as CiDispatchOps from "../ci/ci-dispatch-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as CiDefaultOps from "../ci/ci-default-ops.ts";
import * as ProjectItemsOps from "../project-items/project-items-ops.ts";
import * as PushHooksOps from "../pushhooks/pushhooks-ops.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as WatchesOnceArm from "../watches/watches-once-arm.ts";
import * as WebhooksOps from "../webhooks/webhooks-ops.ts";
import * as EventsSql from "./events-sql.ts";
import type * as Events from "./events.ts";

/** Record `event`, done by `by`'s act: its seq in the repository's log. */
function recordEvent(
  context: ReplicationOps.Recording,
  event: Events.Def,
  now: number,
  by: Events.By,
): number {
  // The repository's row as the change left it (a rename, a transfer): the payer its stream goes to.
  const repo = RepoSql.select(context.sql);
  // A transfer's old payer, before the log names the new one.
  const before =
    event.type === "repo.transferred"
      ? EventsSql.lastPayer(context.sql)
      : undefined;
  // What it means to the payer's Tenant and to each recipient, as things stand in this transaction:
  // kept on its own row for the fan-out, so who hears it costs no row.
  const seq = EventsSql.nextSeq(context.sql);
  const sends =
    repo === undefined
      ? []
      : ReplicationOps.sendsOf(
          context,
          repo,
          { ...event, seq, at: now },
          before,
        );
  EventsSql.append(
    context.sql,
    event,
    now,
    repo === undefined
      ? undefined
      : { tenantId: repo.tenantId, epoch: repo.generation },
    seq,
    sends,
  );
  // The agents a comment mentions, each not heard yet until its Inbox says it was (program#379).
  if (
    event.type === "issues.comment_created" &&
    event.subject.kind === "issue-comment" &&
    event.mentions !== undefined
  )
    IssuesSql.insertMentioned(
      context.sql,
      event.subject,
      event.mentions.filter(isAgentId),
      seq,
    );
  if (repo === undefined) return seq;
  // The Tenant's copy and each recipient's notification: the fan-out reads them from the log.
  ReplicationOps.recorded(context);
  RetentionOps.written(context, now);
  // A wiki's log is its own, and sets off nothing: no workflow runs in a wiki (as on GitHub), and it
  // has no issues, hooks or webhooks of its own. What its edits tell is its parent's (wiki/wiki.ts).
  if (repo.wikiOf !== null) return seq;
  // Projects holding the issue as an item: each told it changed (project-items/facts), queued.
  ProjectItemsOps.recorded(context.sql, repo.repoId, event, now);
  // Saved work (a stopped agent's ended/ branch) is kept and shown, and sets off nothing: no
  // workflow, mod, webhook or notification. A stopped agent's last push must not run code with the
  // repository's secrets or reach anyone's endpoint. The one place for it, before the fan-out.
  if (ReplicationOps.savedWork(event)) return seq;
  // CI triggers on the event as recorded: a push to a branch or tag becomes a pending dispatch.
  CiDispatchOps.record(context, repo, { ...event, seq }, by, now);
  // And what the default branch's workflows listen for besides: schedules, issues and comments.
  CiDefaultOps.recorded(context, repo, { ...event, seq }, now, by);
  // Webhooks: a fan-out queued when an active hook subscribes to what it is on GitHub.
  WebhooksOps.recorded(context, seq, event, now);
  // register.ts's hooks: a reaction queued for each of GitHub's events it is that one reacts to.
  PushHooksOps.recorded(context.sql, seq, event, by, now);
  // Watches that answer once: whoever waits on what this finished is told (watches/done).
  WatchesOnceArm.eventRecorded(
    context.sql,
    event,
    WebhooksOps.githubEvents(event),
  );
  return seq;
}

const savedWork = ReplicationOps.savedWork;

export { recordEvent as event, savedWork };
