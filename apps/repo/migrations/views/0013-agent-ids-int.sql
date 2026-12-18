-- Owned agents' ids now start at 2^30, under GraphQL's Int (packages/directory AGENT_IDS): the
-- triggers that mark an agent's reach for the directory's count are made again to see the new range.
-- Agents made before keep their ids at 2^40 and above, which still pass.
DROP TRIGGER IF EXISTS agent_reach_access_ai;
DROP TRIGGER IF EXISTS agent_reach_access_ad;
DROP TRIGGER IF EXISTS agent_reach_members_ai;
DROP TRIGGER IF EXISTS agent_reach_members_ad;
DROP TRIGGER IF EXISTS agent_reach_team_grants_ai;
DROP TRIGGER IF EXISTS agent_reach_team_grants_ad;
DROP TRIGGER IF EXISTS agent_reach_received_ai;
DROP TRIGGER IF EXISTS agent_reach_received_ad;
CREATE TRIGGER agent_reach_access_ai AFTER INSERT ON access WHEN new.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (new.account_id);
END;
CREATE TRIGGER agent_reach_access_ad AFTER DELETE ON access WHEN old.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (old.account_id);
END;
CREATE TRIGGER agent_reach_members_ai AFTER INSERT ON team_members WHEN new.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (new.account_id);
END;
CREATE TRIGGER agent_reach_members_ad AFTER DELETE ON team_members WHEN old.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (old.account_id);
END;
CREATE TRIGGER agent_reach_team_grants_ai AFTER INSERT ON team_grants BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id)
    SELECT account_id FROM team_members WHERE team_id = new.team_id AND account_id >= 1073741824;
END;
CREATE TRIGGER agent_reach_team_grants_ad AFTER DELETE ON team_grants BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id)
    SELECT account_id FROM team_members WHERE team_id = old.team_id AND account_id >= 1073741824;
END;
CREATE TRIGGER agent_reach_received_ai AFTER INSERT ON received_grants WHEN new.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (new.account_id);
END;
CREATE TRIGGER agent_reach_received_ad AFTER DELETE ON received_grants WHEN old.account_id >= 1073741824 BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (old.account_id);
END;
