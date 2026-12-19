-- The goal each agent has (account/goal): what it is, where it stands, who set it, when it last said
-- it's done and when that was last called. goal_said is JSON, read whole and never searched: the
-- claim's evidence, and the last call's verdict, caller, reason and evidence, each held to a length
-- where the fact is read (under 6 KB in all). Null: never told of one. goal_set_by is an account's id.
ALTER TABLE agent_listing ADD COLUMN goal_state TEXT;
ALTER TABLE agent_listing ADD COLUMN goal_sentence TEXT;
ALTER TABLE agent_listing ADD COLUMN goal_set_by INTEGER;
ALTER TABLE agent_listing ADD COLUMN goal_set_at INTEGER;
ALTER TABLE agent_listing ADD COLUMN claimed_at INTEGER;
ALTER TABLE agent_listing ADD COLUMN called_at INTEGER;
ALTER TABLE agent_listing ADD COLUMN goal_said TEXT;
-- The newest calls, and the claims waiting on whoever set the goal.
CREATE INDEX agent_listing_called ON agent_listing (called_at, account_id) 
  WHERE called_at IS NOT NULL AND revoked_at IS NULL;
CREATE INDEX agent_listing_claimed ON agent_listing (goal_set_by, claimed_at) 
  WHERE goal_state = 'says_done' AND revoked_at IS NULL;
