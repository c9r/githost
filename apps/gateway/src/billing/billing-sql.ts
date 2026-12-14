// Billing's DO SQL (backend-sql): the account's customer, its subscriptions, its accepted events.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type { Migration } from "../migrate";
import migration0001 from "../../migrations/billing/0001-initial.sql";
import type * as Billing from "./billing";
import { ENTITLED_STATUSES } from "./billing";

const billingMigrations: readonly Migration[] = [
  { aspect: "billing", version: 1, name: "initial", sql: migration0001 },
];

type R<T> = T & Record<string, SqlStorageValue>;

const BILLING_COLUMNS = "accountId, customerId, paymentFailedAt, createdAt";
const SUBSCRIPTION_COLUMNS =
  "accountId, subscriptionId, status, priceId, cancelAtPeriodEnd, currentPeriodEnd, created, updatedAt";
const EVENT_COLUMNS = "accountId, eventId, type, outcome, receivedAt";
const ENTITLED_IN =
  "status IN (" + ENTITLED_STATUSES.map(() => "?").join(", ") + ")";

// ---- billing (one row) ----

function selectBilling(
  sql: SqlStorage,
  accountId: number,
): Billing.Val | undefined {
  return sql
    .exec<R<Billing.Val>>(
      "SELECT " + BILLING_COLUMNS + " FROM billing WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

/** Record the customer unless one is recorded already; either way, the recorded row. */
function insertBilling(
  sql: SqlStorage,
  params: { accountId: number; customerId: string; createdAt?: number },
): Billing.Val {
  const inserted = sql
    .exec<R<Billing.Val>>(
      "INSERT INTO billing (accountId, customerId, createdAt) VALUES (?, ?, ?) ON CONFLICT (accountId) DO NOTHING RETURNING " +
        BILLING_COLUMNS,
      params.accountId,
      params.customerId,
      params.createdAt ?? Date.now(),
    )
    .toArray()[0];
  return inserted ?? selectBilling(sql, params.accountId)!;
}

function updateBilling(
  sql: SqlStorage,
  params: { accountId: number; paymentFailedAt?: number | null },
): Billing.Val | undefined {
  if (params.paymentFailedAt === undefined)
    return selectBilling(sql, params.accountId);
  return sql
    .exec<R<Billing.Val>>(
      "UPDATE billing SET paymentFailedAt = ? WHERE accountId = ? RETURNING " +
        BILLING_COLUMNS,
      params.paymentFailedAt,
      params.accountId,
    )
    .toArray()[0];
}

// ---- subscriptions ----

function upsertSubscription(
  sql: SqlStorage,
  s: Billing.SubscriptionVal,
): Billing.SubscriptionVal {
  return sql
    .exec<R<Billing.SubscriptionVal>>(
      "INSERT INTO billing_subscription (" +
        SUBSCRIPTION_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId, subscriptionId) DO UPDATE SET status = excluded.status, priceId = excluded.priceId, " +
        "cancelAtPeriodEnd = excluded.cancelAtPeriodEnd, currentPeriodEnd = excluded.currentPeriodEnd, created = excluded.created, updatedAt = excluded.updatedAt " +
        "RETURNING " +
        SUBSCRIPTION_COLUMNS,
      s.accountId,
      s.subscriptionId,
      s.status,
      s.priceId,
      s.cancelAtPeriodEnd,
      s.currentPeriodEnd,
      s.created,
      s.updatedAt,
    )
    .one();
}

/** The newest subscription that entitles the account to its plan, if any. */
function selectEntitledSubscription(
  sql: SqlStorage,
  accountId: number,
): Billing.SubscriptionVal | undefined {
  return sql
    .exec<R<Billing.SubscriptionVal>>(
      "SELECT " +
        SUBSCRIPTION_COLUMNS +
        " FROM billing_subscription WHERE accountId = ? AND " +
        ENTITLED_IN +
        " ORDER BY created DESC, subscriptionId DESC LIMIT 1",
      accountId,
      ...ENTITLED_STATUSES,
    )
    .toArray()[0];
}

/** Entitled subscriptions, newest first, at most `limit` (account deletion cancels them). */
function selectEntitledSubscriptions(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): Billing.SubscriptionVal[] {
  return sql
    .exec<R<Billing.SubscriptionVal>>(
      "SELECT " +
        SUBSCRIPTION_COLUMNS +
        " FROM billing_subscription WHERE accountId = ? AND " +
        ENTITLED_IN +
        " ORDER BY created DESC, subscriptionId DESC LIMIT ?",
      accountId,
      ...ENTITLED_STATUSES,
      limit,
    )
    .toArray();
}

/** The subscription to show: the entitled one, else the most recent of any status. */
function selectShownSubscription(
  sql: SqlStorage,
  accountId: number,
): Billing.SubscriptionVal | undefined {
  return sql
    .exec<R<Billing.SubscriptionVal>>(
      "SELECT " +
        SUBSCRIPTION_COLUMNS +
        " FROM billing_subscription WHERE accountId = ? ORDER BY (" +
        ENTITLED_IN +
        ") DESC, created DESC, subscriptionId DESC LIMIT 1",
      accountId,
      ...ENTITLED_STATUSES,
    )
    .toArray()[0];
}

// ---- events ----

function selectEvent(
  sql: SqlStorage,
  accountId: number,
  eventId: string,
): Billing.EventVal | undefined {
  return sql
    .exec<R<Billing.EventVal>>(
      "SELECT " +
        EVENT_COLUMNS +
        " FROM billing_event WHERE accountId = ? AND eventId = ?",
      accountId,
      eventId,
    )
    .toArray()[0];
}

function insertEvent(
  sql: SqlStorage,
  e: Omit<Billing.EventVal, "receivedAt"> & { receivedAt?: number },
): Billing.EventVal {
  return sql
    .exec<R<Billing.EventVal>>(
      "INSERT INTO billing_event (" +
        EVENT_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?) RETURNING " +
        EVENT_COLUMNS,
      e.accountId,
      e.eventId,
      e.type,
      e.outcome,
      e.receivedAt ?? Date.now(),
    )
    .one();
}

function updateEvent(
  sql: SqlStorage,
  accountId: number,
  eventId: string,
  outcome: string,
): Billing.EventVal | undefined {
  return sql
    .exec<R<Billing.EventVal>>(
      "UPDATE billing_event SET outcome = ? WHERE accountId = ? AND eventId = ? RETURNING " +
        EVENT_COLUMNS,
      outcome,
      accountId,
      eventId,
    )
    .toArray()[0];
}

/** Forget events received before `before`, at most 100 at a time (bounded per call). */
function pruneEvents(
  sql: SqlStorage,
  accountId: number,
  before: number,
): number {
  return sql
    .exec(
      "DELETE FROM billing_event WHERE accountId = ? AND eventId IN (SELECT eventId FROM billing_event WHERE accountId = ? AND receivedAt < ? ORDER BY receivedAt LIMIT 100) RETURNING eventId",
      accountId,
      accountId,
      before,
    )
    .toArray().length;
}

export {
  billingMigrations as migrations,
  selectBilling as select,
  insertBilling as insert,
  updateBilling as update,
  upsertSubscription,
  selectEntitledSubscription as selectEntitled,
  selectEntitledSubscriptions as selectEntitledAll,
  selectShownSubscription as selectShown,
  selectEvent,
  insertEvent,
  updateEvent,
  pruneEvents,
};
