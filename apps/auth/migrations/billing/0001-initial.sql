-- The billing aspect of the Account Domain (src/billing/), at a payer's object: the Stripe customer
-- it recorded before its first Checkout Session, its subscriptions as Stripe last said they were,
-- and the Stripe events it accepted. Ported from gateway's billing tables.
--
-- Billing: one row once the account has a Stripe customer.
CREATE TABLE Billing (
  accountId INTEGER PRIMARY KEY NOT NULL,
  customerId TEXT NOT NULL,
  paymentFailedAt INTEGER,
  createdAt INTEGER NOT NULL
) STRICT;
-- BillingSubscription: each subscription, re-read from Stripe on every event about it.
CREATE TABLE BillingSubscription (
  accountId INTEGER NOT NULL,
  subscriptionId TEXT NOT NULL,
  status TEXT NOT NULL,
  priceId TEXT,
  cancelAtPeriodEnd INTEGER NOT NULL,
  currentPeriodEnd INTEGER,
  created INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, subscriptionId)
) STRICT;
CREATE INDEX BillingSubscriptionByCreated ON BillingSubscription (accountId, created);
-- BillingEvent: each event accepted, by Stripe's id, so a repeat is a duplicate. Kept 30 days.
CREATE TABLE BillingEvent (
  accountId INTEGER NOT NULL,
  eventId TEXT NOT NULL,
  type TEXT NOT NULL,
  -- queued, applied, refused: …
  outcome TEXT NOT NULL,
  receivedAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, eventId)
) STRICT;
CREATE INDEX BillingEventByReceived ON BillingEvent (accountId, receivedAt);
