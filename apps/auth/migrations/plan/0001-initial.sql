-- The plan aspect of the Account Domain (src/plan/), at a payer's object (a person or an
-- organization; an agent's plan is its owner's). Ported from gateway's plans tables: the usage
-- counters went to the payer's Tenant, which admits against the limits Account sends it.
--
-- PlanAssignment: the plan set for this account, by billing or an administrator. No row: the
-- configured default (PLANS.default). A row naming a plan PLANS no longer has reads as the default.
CREATE TABLE PlanAssignment (
  accountId INTEGER PRIMARY KEY NOT NULL,
  plan TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('stripe', 'admin')),
  reason TEXT,
  changedAt INTEGER NOT NULL
) STRICT;
