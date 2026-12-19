-- Each of the home's agents' repository count, kept (MECHANISMS.md §2): what an agent has been given
-- here, never what the person above it allows today, which each request applies. An agent reaches its
-- own collaborator rows, or, with an "all of" row (agent_all), every repository here but those it's
-- kept out of (shut_out) and has no row of its own on. So three counters, on listed repositories
-- (repos: one deleted, in its restore window, keeps its rows and counts for nothing):
--   own    its collaborator rows;
--   shut   its shut_out rows with no collaborator row beside them;
--   whole  whether it has an "all of" row.
-- Its count is whole ? (the owner's repositories − shut) : own, worked out where the owner's count is
-- kept (the directory's repo_counts), so a repository made here moves no agent's row. Each counter is
-- moved by the act that changes it, a row at a time: no recount reads an agent's rows. A withdrawal's
-- rows count until its cascade deletes them, a page at a time.
CREATE TABLE agent_reach_counts (
  account_id INTEGER PRIMARY KEY,
  own INTEGER NOT NULL DEFAULT 0,
  shut INTEGER NOT NULL DEFAULT 0,
  whole INTEGER NOT NULL DEFAULT 0 CHECK (whole IN (0, 1))
);
INSERT INTO agent_reach_counts (account_id, own, shut, whole)
SELECT i.id,
  (SELECT COUNT(*) FROM access a JOIN repos r ON r.repo_id = a.repo_id WHERE a.account_id = i.id),
  (SELECT COUNT(*) FROM shut_out s JOIN repos r ON r.repo_id = s.repo_id WHERE s.account_id = i.id
    AND NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = s.repo_id AND a.account_id = i.id)),
  EXISTS (SELECT 1 FROM agent_all al WHERE al.account_id = i.id)
FROM (SELECT account_id AS id FROM access WHERE account_id >= 1073741824
  UNION SELECT account_id FROM shut_out WHERE account_id >= 1073741824
  UNION SELECT account_id FROM agent_all) i;
-- Every agent's directory row is written again, with its parts.
INSERT OR IGNORE INTO agent_reach_marks (account_id) SELECT account_id FROM agent_reach_counts;
INSERT OR IGNORE INTO agent_reach_marks (account_id) SELECT account_id FROM accounts WHERE kind = 'Bot';

-- Teams, received grants and the agents above no longer give an agent anything here (access-set):
-- nothing they change moves a count.
DROP TRIGGER IF EXISTS agent_reach_members_ai;
DROP TRIGGER IF EXISTS agent_reach_members_ad;
DROP TRIGGER IF EXISTS agent_reach_team_grants_ai;
DROP TRIGGER IF EXISTS agent_reach_team_grants_ad;
DROP TRIGGER IF EXISTS agent_reach_received_ai;
DROP TRIGGER IF EXISTS agent_reach_received_ad;
DROP TRIGGER IF EXISTS agent_reach_made_ai;
DROP TRIGGER IF EXISTS agent_reach_made_au;
DROP TRIGGER IF EXISTS agent_reach_made_ad;
DROP TRIGGER IF EXISTS agent_reach_grant_au;
DROP TRIGGER IF EXISTS agent_reach_shut_out_ai;
DROP TRIGGER IF EXISTS agent_reach_shut_out_ad;
DROP TRIGGER IF EXISTS agent_reach_access_ai;
DROP TRIGGER IF EXISTS agent_reach_access_ad;

-- Each statement below conflicts with nothing: the conflict rule of the statement that fires a
-- trigger replaces the trigger's own, so an INSERT OR IGNORE here could become a REPLACE and zero a row.

CREATE TRIGGER agent_reach_access_ai AFTER INSERT ON access WHEN new.account_id >= 1073741824 BEGIN
  INSERT INTO agent_reach_counts (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_counts WHERE account_id = new.account_id);
  UPDATE agent_reach_counts SET
    own = own + 1,
    shut = shut - EXISTS (SELECT 1 FROM shut_out s WHERE s.repo_id = new.repo_id AND s.account_id = new.account_id)
  WHERE account_id = new.account_id AND EXISTS (SELECT 1 FROM repos WHERE repo_id = new.repo_id);
  INSERT INTO agent_reach_marks (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;
CREATE TRIGGER agent_reach_access_ad AFTER DELETE ON access WHEN old.account_id >= 1073741824 BEGIN
  UPDATE agent_reach_counts SET
    own = own - 1,
    shut = shut + EXISTS (SELECT 1 FROM shut_out s WHERE s.repo_id = old.repo_id AND s.account_id = old.account_id)
  WHERE account_id = old.account_id AND EXISTS (SELECT 1 FROM repos WHERE repo_id = old.repo_id);
  INSERT INTO agent_reach_marks (account_id) SELECT old.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = old.account_id);
END;

CREATE TRIGGER agent_reach_shut_out_ai AFTER INSERT ON shut_out WHEN new.account_id >= 1073741824 BEGIN
  INSERT INTO agent_reach_counts (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_counts WHERE account_id = new.account_id);
  UPDATE agent_reach_counts SET shut = shut + 1
  WHERE account_id = new.account_id AND EXISTS (SELECT 1 FROM repos WHERE repo_id = new.repo_id)
    AND NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = new.repo_id AND a.account_id = new.account_id);
  INSERT INTO agent_reach_marks (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;
CREATE TRIGGER agent_reach_shut_out_ad AFTER DELETE ON shut_out WHEN old.account_id >= 1073741824 BEGIN
  UPDATE agent_reach_counts SET shut = shut - 1
  WHERE account_id = old.account_id AND EXISTS (SELECT 1 FROM repos WHERE repo_id = old.repo_id)
    AND NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = old.repo_id AND a.account_id = old.account_id);
  INSERT INTO agent_reach_marks (account_id) SELECT old.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = old.account_id);
END;

CREATE TRIGGER agent_reach_all_ai AFTER INSERT ON agent_all BEGIN
  INSERT INTO agent_reach_counts (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_counts WHERE account_id = new.account_id);
  UPDATE agent_reach_counts SET whole = 1 WHERE account_id = new.account_id;
  INSERT INTO agent_reach_marks (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = new.account_id);
END;
CREATE TRIGGER agent_reach_all_ad AFTER DELETE ON agent_all BEGIN
  UPDATE agent_reach_counts SET whole = 0 WHERE account_id = old.account_id;
  INSERT INTO agent_reach_marks (account_id) SELECT old.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_marks WHERE account_id = old.account_id);
END;

-- A repository listed (made, or restored) or unlisted (deleted, or its window's end, which deletes
-- its rows first): its agents' rows count again, or stop. As many as hold a row on that one
-- repository, which its own delete already touches each of.
CREATE TRIGGER agent_reach_repos_ai AFTER INSERT ON repos BEGIN
  UPDATE agent_reach_counts SET own = own + 1
  WHERE account_id IN (SELECT account_id FROM access WHERE repo_id = new.repo_id AND account_id >= 1073741824);
  UPDATE agent_reach_counts SET shut = shut + 1
  WHERE account_id IN (SELECT s.account_id FROM shut_out s WHERE s.repo_id = new.repo_id
    AND s.account_id >= 1073741824
    AND NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = s.repo_id AND a.account_id = s.account_id));
  INSERT INTO agent_reach_marks (account_id)
    SELECT account_id FROM access WHERE repo_id = new.repo_id AND account_id >= 1073741824
      AND account_id NOT IN (SELECT account_id FROM agent_reach_marks)
    UNION SELECT account_id FROM shut_out WHERE repo_id = new.repo_id AND account_id >= 1073741824
      AND account_id NOT IN (SELECT account_id FROM agent_reach_marks);
END;
CREATE TRIGGER agent_reach_repos_ad AFTER DELETE ON repos BEGIN
  UPDATE agent_reach_counts SET own = own - 1
  WHERE account_id IN (SELECT account_id FROM access WHERE repo_id = old.repo_id AND account_id >= 1073741824);
  UPDATE agent_reach_counts SET shut = shut - 1
  WHERE account_id IN (SELECT s.account_id FROM shut_out s WHERE s.repo_id = old.repo_id
    AND s.account_id >= 1073741824
    AND NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = s.repo_id AND a.account_id = s.account_id));
  INSERT INTO agent_reach_marks (account_id)
    SELECT account_id FROM access WHERE repo_id = old.repo_id AND account_id >= 1073741824
      AND account_id NOT IN (SELECT account_id FROM agent_reach_marks)
    UNION SELECT account_id FROM shut_out WHERE repo_id = old.repo_id AND account_id >= 1073741824
      AND account_id NOT IN (SELECT account_id FROM agent_reach_marks);
END;
