-- An agent made by an agent reaches what the agent above it does (reach 0013), so its count is
-- marked when how it was made changes, when its grant does, and when it's shut out or let back in.
-- The writer marks those below an agent whose own grants changed (agent-reach-ops.ts).
-- Not INSERT OR IGNORE: the conflict rule of the statement that fires a trigger replaces the
-- trigger's own, so when an upsert updates, a mark already there would fail the write.
CREATE TRIGGER agent_reach_made_ai AFTER INSERT ON made_agents BEGIN
  INSERT INTO agent_reach_marks (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;
CREATE TRIGGER agent_reach_made_au AFTER UPDATE OF anchor_id ON made_agents BEGIN
  INSERT INTO agent_reach_marks (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;
CREATE TRIGGER agent_reach_made_ad AFTER DELETE ON made_agents BEGIN
  INSERT INTO agent_reach_marks (account_id) SELECT old.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = old.account_id);
END;
CREATE TRIGGER agent_reach_grant_au AFTER UPDATE OF limits ON agent_grants BEGIN
  INSERT INTO agent_reach_marks (account_id)
    SELECT account_id FROM made_agents WHERE account_id = new.account_id
    AND NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;
CREATE TRIGGER agent_reach_shut_out_ai AFTER INSERT ON shut_out BEGIN
  INSERT INTO agent_reach_marks (account_id)
    SELECT account_id FROM made_agents WHERE account_id = new.account_id
    AND NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;
CREATE TRIGGER agent_reach_shut_out_ad AFTER DELETE ON shut_out BEGIN
  INSERT INTO agent_reach_marks (account_id)
    SELECT account_id FROM made_agents WHERE account_id = old.account_id
    AND NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = old.account_id);
END;
