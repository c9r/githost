// The notify aspect's actor messages: notify/team-page, the next page of the teams an event mentions
// (notify-teams.ts), one Tenant call a page, so telling a team of any size never grows a request; and
// notify/participant-page, the next page of an item's earlier commenters, read from DO SQL.
import * as Queue from "@githost/lib/queue";
import * as EventsSql from "../events/events-sql.ts";
import * as Words from "../events/words.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as NotifyRecord from "./notify-record.ts";

/** The waits after failures at one page double from the first to the last: hours of them in all. */
const RETRY_MS = 5_000;
const RETRY_CAP_MS = 3_600_000;
const MAX_TRIES = 20;

type NotifyMessage =
  | NotifyRecord.TeamPageMessage
  | NotifyRecord.ParticipantPageMessage
  | NotifyRecord.NamedPageMessage;

/** notify/named-page: tell one page of a named issue's subscribers what its naming text says now. */
function receiveNamedPage(
  context: Repo.Context,
  message: NotifyRecord.NamedPageMessage,
): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const repo = RepoSql.select(sql);
    if (repo === undefined) return;
    const now = Date.now();
    NotifyRecord.recordNamedPage(
      { sql, entity: repo },
      message,
      ReplicationOps.inboxOutbox(context, repo, now),
      now,
    );
  });
}

/** notify/participant-page: tell one page of an event's earlier commenters, and queue the next. */
function receiveParticipantPage(
  context: Repo.Context,
  message: NotifyRecord.ParticipantPageMessage,
): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const [event] = EventsSql.selectAfter(sql, message.seq - 1, 1);
    if (event === undefined || event.seq !== message.seq) return;
    const repo = RepoSql.select(sql);
    if (repo === undefined) return;
    ReplicationOps.batched(context, Date.now(), (outbox) => {
      NotifyRecord.recordParticipantPage(
        { sql, entity: repo },
        event,
        outbox,
        message.after,
        message.words === true,
      );
    });
  });
}

/**
 * notify/team-page: tell one page of the teams, then queue the next, in one transaction. A failed
 * call queues the same page again, later; only a page the Tenant has refused MAX_TRIES times ends.
 */
async function receiveTeamPage(
  context: Repo.Context,
  message: NotifyRecord.TeamPageMessage,
): Promise<void> {
  const { sql } = context;
  const { type: _, ...at } = message;
  const [event] = EventsSql.selectAfter(sql, message.seq - 1, 1);
  if (event === undefined || event.seq !== message.seq) return;
  // Whose mention it was: an edit by someone else still reaches whom the author's text named.
  const by =
    message.words === true
      ? Words.written(sql, event)?.author.accountId
      : event.actor?.accountId;
  if (by === undefined) return;
  let page;
  try {
    page = await context.ports.tenant.expandTeams(
      message.orgId,
      message.slugs,
      by,
      message.after,
    );
  } catch (error) {
    const tries = message.tries + 1;
    console.error(
      tries < MAX_TRIES
        ? "notify/team-page failed; retrying:"
        : "notify/team-page failed for good; members after " +
            String(message.after) +
            " aren't told:",
      context.entity.repoId,
      message.seq,
      error instanceof Error ? error.message : String(error),
    );
    if (tries < MAX_TRIES)
      NotifyRecord.enqueueTeamPage(
        sql,
        { ...at, tries },
        Date.now() + Math.min(RETRY_MS * 2 ** message.tries, RETRY_CAP_MS),
      );
    return;
  }
  const { members, next } = page;
  context.storage.transactionSync(() => {
    const repo = RepoSql.select(sql);
    if (repo === undefined) return;
    ReplicationOps.batched(context, Date.now(), (outbox) => {
      if (message.words === true)
        NotifyRecord.rewriteTeamPage(
          { sql, entity: repo },
          event,
          outbox,
          members,
          message.slugs,
        );
      else
        NotifyRecord.recordTeamPage(
          { sql, entity: repo },
          event,
          outbox,
          members,
        );
    });
    if (next !== null)
      NotifyRecord.enqueueTeamPage(sql, { ...at, after: next, tries: 0 });
  });
}

async function receiveNotifyMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: NotifyMessage,
): Promise<void> {
  switch (message.type) {
    case "notify/team-page":
      return receiveTeamPage(access.context, message);
    case "notify/participant-page":
      receiveParticipantPage(access.context, message);
      return;
    case "notify/named-page":
      receiveNamedPage(access.context, message);
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

const notifyPolicies: Queue.Policies<NotifyMessage> = {
  "notify/team-page": {
    kind: "must-not-be-lost",
    why: "A page of a mentioned team's members, queued so a team's size never grows the write that names it. Lost, everyone past the pages told so far never hears. It retries itself, later each time.",
    cost: 1,
  },
  "notify/participant-page": {
    kind: "must-not-be-lost",
    why: "A page of an item's earlier commenters, queued so a thread's length never grows the write that tells them. Lost, everyone past the pages told so far never hears. It reads DO SQL only and calls nothing, so it has nothing to retry.",
    cost: 0,
  },
  "notify/named-page": {
    kind: "must-not-be-lost",
    why: "A page of a named issue's subscribers, told what the text that named it says now, queued so neither the issues one text names nor their subscribers grow its edit. Lost, those past the pages told so far keep the words as they were. It reads DO SQL only and calls nothing.",
    cost: 0,
    // A page of 25: the issue, which text named it (one index row), the subscribers, the source's
    // text, and a stream row and a delivery mark for each told; then the next page queued. Measured
    // at 134 R / 77 W (notify.test.ts "costs a page's turn at most its declared rows").
    rows: { read: 160, written: 100 },
  },
};

export type { NotifyMessage as Message };
export { receiveNotifyMessage as receive, notifyPolicies as policies };
