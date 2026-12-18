-- Each agent's state for its owner's lists moves to its home Tenant's listing row (MECHANISMS.md §1;
-- repo's listing/0001-listing.sql), fed by the account stream: account/run, account/spend and the
-- stop on account/grant. What stays here is the tree's own (path, created) and the generation that
-- orders session/listed for RunnerPlacement. 0010's state columns and the indexes over them go.
DROP INDEX IF EXISTS OwnedAgentChanged;
DROP INDEX IF EXISTS OwnedAgentReady;
ALTER TABLE OwnedAgent DROP COLUMN runState;
ALTER TABLE OwnedAgent DROP COLUMN runSince;
ALTER TABLE OwnedAgent DROP COLUMN runSession;
ALTER TABLE OwnedAgent DROP COLUMN goal;
ALTER TABLE OwnedAgent DROP COLUMN stoppedAt;
ALTER TABLE OwnedAgent DROP COLUMN stoppedBy;
ALTER TABLE OwnedAgent DROP COLUMN stoppedRank;
ALTER TABLE OwnedAgent DROP COLUMN stoppedWhy;
ALTER TABLE OwnedAgent DROP COLUMN usageRequests;
ALTER TABLE OwnedAgent DROP COLUMN usageInput;
ALTER TABLE OwnedAgent DROP COLUMN usageOutput;
ALTER TABLE OwnedAgent DROP COLUMN usageCacheCreation;
ALTER TABLE OwnedAgent DROP COLUMN usageCacheRead;
ALTER TABLE OwnedAgent DROP COLUMN activity;
ALTER TABLE OwnedAgent DROP COLUMN activitySince;
ALTER TABLE OwnedAgent DROP COLUMN budget;
ALTER TABLE OwnedAgent DROP COLUMN budgetSpent;
ALTER TABLE OwnedAgent DROP COLUMN budgetAllotted;
ALTER TABLE OwnedAgent DROP COLUMN budgetUnpriced;
ALTER TABLE OwnedAgent DROP COLUMN budgetExhaustedAt;
ALTER TABLE OwnedAgent DROP COLUMN changedAt;
ALTER TABLE OwnedAgent DROP COLUMN ready;
