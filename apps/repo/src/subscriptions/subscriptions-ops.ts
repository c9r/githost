// The subscriptions aspect's ops: the caller's watching of this repository, and its watchers. The
// Inbox's copy (GET /user/subscriptions) follows on the watcher's outbox stream, in the change's
// transaction, so it can't drift. Telling watchers of events is notify's.
import type * as Issues from "../issues/issues.ts";
import * as Notify from "../notify/notify.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Subscriptions from "./subscriptions.ts";
import * as SubscriptionsSql from "./subscriptions-sql.ts";

const valOf = (at: number | undefined): Subscriptions.Val => ({
  subscribed: at !== undefined,
  at: at ?? null,
});

/** `GET /subscription`: whether the caller watches, and since when. */
function readSubscription(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
): Subscriptions.Val {
  return valOf(
    SubscriptionsSql.selectAt(access.context.sql, acting.actor.accountId),
  );
}

/**
 * `PUT /subscription`: the caller watches. One already watching keeps when they began; their Inbox is
 * told again all the same, so asking again mends a copy that's missing (a restored repository's).
 */
function subscribe(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  now: number,
): Subscriptions.Val {
  const { context } = access;
  const { accountId } = acting.actor;
  return context.storage.transactionSync(() => {
    const had = SubscriptionsSql.selectAt(context.sql, accountId);
    if (had === undefined) SubscriptionsSql.insert(context.sql, accountId, now);
    const since = had ?? now;
    ReplicationOps.inboxOutbox(context, context.entity, now).put(
      Notify.inboxDest(accountId),
      {
        type: "inbox/subscription-put",
        at: since,
        repoId: context.entity.repoId,
      },
    );
    return valOf(since);
  });
}

/** `DELETE /subscription`: the caller stops watching; nothing when they weren't. */
function unsubscribe(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  now: number,
): void {
  const { context } = access;
  const { accountId } = acting.actor;
  context.storage.transactionSync(() => {
    if (!SubscriptionsSql.delete(context.sql, accountId)) return;
    ReplicationOps.inboxOutbox(context, context.entity, now).put(
      Notify.inboxDest(accountId),
      {
        type: "inbox/subscription-delete",
        at: now,
        repoId: context.entity.repoId,
      },
    );
  });
}

/** `GET /subscribers`: its watchers by account id, a page at a time. */
function listSubscribers(
  access: Repo.ContextAccess,
  q: { readonly after: number; readonly limit: number; readonly skip: number },
): Subscriptions.Page {
  const subscribers = SubscriptionsSql.page(
    access.context.sql,
    q.after,
    q.limit,
    q.skip,
  );
  const last = subscribers.at(-1);
  return {
    subscribers,
    next:
      subscribers.length === q.limit && last !== undefined
        ? last.accountId
        : null,
  };
}

export {
  listSubscribers as list,
  readSubscription as read,
  subscribe,
  unsubscribe,
};
