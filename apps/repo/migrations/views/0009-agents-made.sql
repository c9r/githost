-- An agent made by an agent reaches what the agent above it does (reach 0012), so its count is
-- marked when how it was made changes, when its grant does, and when it's shut out or let back in.
-- The writer marks those below an agent whose own grants changed (agent-reach-ops.ts).
CREATE TRIGGER agent_reach_made_ai AFTER INSERT ON made_agents BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (new.account_id);
END;
CREATE TRIGGER agent_reach_made_au AFTER UPDATE OF anchor_id ON made_agents BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (new.account_id);
END;
CREATE TRIGGER agent_reach_made_ad AFTER DELETE ON made_agents BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id) VALUES (old.account_id);
END;
CREATE TRIGGER agent_reach_grant_au AFTER UPDATE OF limits ON agent_grants BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id)
    SELECT account_id FROM made_agents WHERE account_id = new.account_id;
END;
CREATE TRIGGER agent_reach_shut_out_ai AFTER INSERT ON shut_out BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id)
    SELECT account_id FROM made_agents WHERE account_id = new.account_id;
END;
CREATE TRIGGER agent_reach_shut_out_ad AFTER DELETE ON shut_out BEGIN
  INSERT OR IGNORE INTO agent_reach_marks (account_id)
    SELECT account_id FROM made_agents WHERE account_id = old.account_id;
END;
