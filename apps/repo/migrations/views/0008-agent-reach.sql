-- The home's agents whose repository count may have changed, for the directory's copy (agents.repos,
-- the site administrators' list): marked by triggers on every row the count reads (a grant here,
-- directly or through a team, and one received from another Tenant), so no write path can forget,
-- and cleared by views/agent-reach once the count is written. Only agents' ids (2^40 and above) are
-- marked; the writer drops any that isn't this home's own. `queued` says a write is on the queue.
CREATE TABLE agent_reach_marks (account_id INTEGER PRIMARY KEY);
CREATE TABLE agent_reach_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  queued INTEGER NOT NULL DEFAULT 0
);
INSERT INTO agent_reach_state (id, queued) VALUES (1, 0);
INSERT OR IGNORE INTO agent_reach_marks (account_id)
  SELECT account_id FROM accounts WHERE kind = 'Bot';
CREATE TRIGGER agent_reach_access_ai AFTER INSERT ON access WHEN new.account_id >= 1099511627776 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (new.account_id);
END;
CREATE TRIGGER agent_reach_access_ad AFTER DELETE ON access WHEN old.account_id >= 1099511627776 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (old.account_id);
END;
CREATE TRIGGER agent_reach_members_ai AFTER INSERT ON team_members WHEN new.account_id >= 1099511627776 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (new.account_id);
END;
CREATE TRIGGER agent_reach_members_ad AFTER DELETE ON team_members WHEN old.account_id >= 1099511627776 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (old.account_id);
END;
CREATE TRIGGER agent_reach_team_grants_ai AFTER INSERT ON team_grants BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id)
    SELECT account_id FROM team_members WHERE team_id = new.team_id AND account_id >= 1099511627776;
END;
CREATE TRIGGER agent_reach_team_grants_ad AFTER DELETE ON team_grants BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id)
    SELECT account_id FROM team_members WHERE team_id = old.team_id AND account_id >= 1099511627776;
END;
CREATE TRIGGER agent_reach_received_ai AFTER INSERT ON received_grants WHEN new.account_id >= 1099511627776 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (new.account_id);
END;
CREATE TRIGGER agent_reach_received_ad AFTER DELETE ON received_grants WHEN old.account_id >= 1099511627776 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (old.account_id);
END;
