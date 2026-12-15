// The billing aspect's DO SQL (migrations/billing/0001-initial.sql): the payer's customer, its
// subscriptions and its accepted events. Every statement is keyed by the payer's id; pruning
// deletes a bounded page.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/billing/0001-initial.sql";
import * as Billing from "./billing.ts";

/** The billing aspect's migrations, spread into the Domain's list. Append only. */
const billingMigrations: readonly Migration[] = [
  { aspect: "billing", version: 1, name: "initial", sql: migration0001 },
];

const BILLING_COLUMNS = "accountId, customerId, paymentFailedAt, createdAt";
const SUBSCRIPTION_COLUMNS =
  "accountId, subscriptionId, status, priceId, cancelAtPeriodEnd, currentPeriodEnd, created, updatedAt";
const EVENT_COLUMNS = "accountId, eventId, type, outcome, receivedAt";
const ENTITLED_IN =
  "status IN (" + Billing.ENTITLED_STATUSES.map(() => "?").join(", ") + ")";

/** Most events one prune deletes. */
const PRUNE_PAGE = 100;

function selectBilling(
  sql: SqlStorage,
  accountId: number,
): Billing.Val | undefined {
  return sql
    .exec<Billing.Val>(
      "SELECT " + BILLING_COLUMNS + " FROM Billing WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

/** Record the customer; a concurrent first checkout's row, recorded first, is kept. */
function insertBilling(
  sql: SqlStorage,
  accountId: number,
  customerId: string,
  now: number,
): Billing.Val {
  sql
    .exec<Billing.Val>(
      "INSERT INTO Billing (" +
        BILLING_COLUMNS +
        ") VALUES (?, ?, NULL, ?) ON CONFLICT (accountId) DO NOTHING RETURNING " +
        BILLING_COLUMNS,
      accountId,
      customerId,
      now,
    )
    .toArray();
  const row = selectBilling(sql, accountId);
  if (row === undefined)
    throw new Error("billing: the row just written is gone");
  return row;
}

function updatePaymentFailed(
  sql: SqlStorage,
  accountId: number,
  at: number | null,
): void {
  sql
    .exec(
      "UPDATE Billing SET paymentFailedAt = ? WHERE accountId = ? RETURNING accountId",
      at,
      accountId,
    )
    .toArray();
}

function upsertSubscription(
  sql: SqlStorage,
  sub: Billing.SubscriptionVal,
): Billing.SubscriptionVal {
  return sql
    .exec<Billing.SubscriptionVal>(
      "INSERT INTO BillingSubscription (" +
        SUBSCRIPTION_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (accountId, subscriptionId) DO UPDATE SET " +
        "status = excluded.status, priceId = excluded.priceId, " +
        "cancelAtPeriodEnd = excluded.cancelAtPeriodEnd, currentPeriodEnd = excluded.currentPeriodEnd, " +
        "created = excluded.created, updatedAt = excluded.updatedAt RETURNING " +
        SUBSCRIPTION_COLUMNS,
      sub.accountId,
      sub.subscriptionId,
      sub.status,
      sub.priceId,
      sub.cancelAtPeriodEnd,
      sub.currentPeriodEnd,
      sub.created,
      sub.updatedAt,
    )
    .one();
}

/** The newest entitled subscription. */
function selectEntitled(
  sql: SqlStorage,
  accountId: number,
): Billing.SubscriptionVal | undefined {
  return sql
    .exec<Billing.SubscriptionVal>(
      "SELECT " +
        SUBSCRIPTION_COLUMNS +
        " FROM BillingSubscription WHERE accountId = ? AND " +
        ENTITLED_IN +
        " ORDER BY created DESC, subscriptionId DESC LIMIT 1",
      accountId,
      ...Billing.ENTITLED_STATUSES,
    )
    .toArray()[0];
}

/** The subscription to show: the entitled one, else the most recent of any status. */
function selectShown(
  sql: SqlStorage,
  accountId: number,
): Billing.SubscriptionVal | undefined {
  return sql
    .exec<Billing.SubscriptionVal>(
      "SELECT " +
        SUBSCRIPTION_COLUMNS +
        " FROM BillingSubscription WHERE accountId = ? ORDER BY (" +
        ENTITLED_IN +
        ") DESC, created DESC, subscriptionId DESC LIMIT 1",
      accountId,
      ...Billing.ENTITLED_STATUSES,
    )
    .toArray()[0];
}

function selectEvent(
  sql: SqlStorage,
  accountId: number,
  eventId: string,
): Billing.EventVal | undefined {
  return sql
    .exec<Billing.EventVal>(
      "SELECT " +
        EVENT_COLUMNS +
        " FROM BillingEvent WHERE accountId = ? AND eventId = ?",
      accountId,
      eventId,
    )
    .toArray()[0];
}

function insertEvent(
  sql: SqlStorage,
  event: Billing.EventVal,
): Billing.EventVal {
  return sql
    .exec<Billing.EventVal>(
      "INSERT INTO BillingEvent (" +
        EVENT_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?) RETURNING " +
        EVENT_COLUMNS,
      event.accountId,
      event.eventId,
      event.type,
      event.outcome,
      event.receivedAt,
    )
    .one();
}

function updateEvent(
  sql: SqlStorage,
  accountId: number,
  eventId: string,
  outcome: string,
): void {
  sql
    .exec(
      "UPDATE BillingEvent SET outcome = ? WHERE accountId = ? AND eventId = ? RETURNING eventId",
      outcome,
      accountId,
      eventId,
    )
    .toArray();
}

/** Delete a page of events received before `before`. */
function pruneEvents(sql: SqlStorage, accountId: number, before: number): void {
  sql
    .exec(
      "DELETE FROM BillingEvent WHERE accountId = ? AND eventId IN (SELECT eventId FROM BillingEvent " +
        "WHERE accountId = ? AND receivedAt < ? ORDER BY receivedAt LIMIT ?) RETURNING eventId",
      accountId,
      accountId,
      before,
      PRUNE_PAGE,
    )
    .toArray();
}

export {
  billingMigrations as migrations,
  insertBilling,
  insertEvent,
  pruneEvents,
  selectBilling,
  selectEntitled,
  selectEvent,
  selectShown,
  updateEvent,
  updatePaymentFailed,
  upsertSubscription,
};
