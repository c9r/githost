-- An account's billing (src/billing). One row in billing (the account's Stripe customer, recorded
-- before any Checkout Session exists); its subscriptions as Stripe last said they were; and the
-- Stripe events it has accepted, by id, so each applies once.
CREATE TABLE billing (
  accountId INTEGER PRIMARY KEY,
  customerId TEXT NOT NULL,
  paymentFailedAt INTEGER,
  createdAt INTEGER NOT NULL
) STRICT;
CREATE TABLE billing_subscription (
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
CREATE TABLE billing_event (
  accountId INTEGER NOT NULL,
  eventId TEXT NOT NULL,
  type TEXT NOT NULL,
  outcome TEXT NOT NULL,
  receivedAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, eventId)
) STRICT;
CREATE INDEX billing_event_received ON billing_event (receivedAt);
