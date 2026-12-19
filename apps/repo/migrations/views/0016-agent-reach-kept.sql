-- Each of the home's agents' repository count, kept (MECHANISMS.md §2): what an agent has been given,
-- never what the person above it allows today, which each request applies. Here an agent reaches its
-- own collaborator rows, or, with an "all of" row (agent_all), every repository here but those it's
-- kept out of (shut_out) and has no row of its own on; elsewhere, the rows other owners' Tenants gave
-- it, which this home keeps for its lists (received_grants). So four counters on one row:
--   own       its collaborator rows on repositories counted here;
--   shut      its shut_out rows on repositories counted here, with no collaborator row beside them;
--   whole     whether it has an "all of" row;
--   received  its rows at other owners' Tenants.
-- Its count is (whole ? the owner's repositories − shut : own) + received, worked out where the
-- owner's count is kept (the directory's repo_counts), so a repository made moves no agent's row.
-- Each counter is moved by the act that changes it, one row: no recount reads an agent's rows. A
-- withdrawal's rows count until its cascade deletes them, a page at a time.
CREATE TABLE agent_reach_counts (
  account_id INTEGER PRIMARY KEY,
  own INTEGER NOT NULL DEFAULT 0,
  shut INTEGER NOT NULL DEFAULT 0,
  whole INTEGER NOT NULL DEFAULT 0 CHECK (whole IN (0, 1)),
  received INTEGER NOT NULL DEFAULT 0,
  -- The directory's copy should hear it again: set by the write that moves a counter, and cleared by
  -- views/agent-reach once written (agent_reach_marks' place).
  marked INTEGER NOT NULL DEFAULT 0 CHECK (marked IN (0, 1))
);
CREATE INDEX agent_reach_counts_marked ON agent_reach_counts (account_id) WHERE marked = 1;

-- Whether each repository's rows count (`listed`: in repos; one deleted, in its restore window,
-- keeps its rows and counts for nothing), and, while that's changing, which agents' counters are still
-- to move: those with ids in (done, upto], a page at a time by views/agent-reach, as §2's cascades go.
-- So listing or unlisting one is one row written, however many agents hold rows on it. An agent's row
-- on it counts by `listed`, or, for an agent still to move, by what `listed` was. Moved through
-- (done = upto), a range is spent. A repository with no row here counts for nothing.
CREATE TABLE agent_reach_repos (
  repo_id INTEGER PRIMARY KEY,
  listed INTEGER NOT NULL CHECK (listed IN (0, 1)),
  start INTEGER NOT NULL,
  done INTEGER NOT NULL,
  upto INTEGER NOT NULL
);
CREATE INDEX agent_reach_repos_moving ON agent_reach_repos (repo_id) WHERE done < upto;
INSERT INTO agent_reach_repos (repo_id, listed, start, done, upto) SELECT repo_id, 1, 0, 0, 0 FROM repos;

INSERT INTO agent_reach_counts (account_id, own, shut, whole, received, marked)
SELECT i.id,
  (SELECT COUNT(*) FROM access a JOIN repos r ON r.repo_id = a.repo_id WHERE a.account_id = i.id),
  (SELECT COUNT(*) FROM shut_out s JOIN repos r ON r.repo_id = s.repo_id WHERE s.account_id = i.id
    AND NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = s.repo_id AND a.account_id = i.id)),
  EXISTS (SELECT 1 FROM agent_all al WHERE al.account_id = i.id),
  (SELECT COUNT(*) FROM received_grants g WHERE g.account_id = i.id),
  -- Every agent's directory row is written again, with its parts.
  1
-- In two compounds of three: Durable Objects' SQLite takes at most five terms in one.
FROM (SELECT id FROM (SELECT account_id AS id FROM access WHERE account_id >= 1073741824
    UNION SELECT account_id FROM shut_out WHERE account_id >= 1073741824
    UNION SELECT account_id FROM agent_all)
  UNION SELECT id FROM (SELECT account_id AS id FROM received_grants WHERE account_id >= 1073741824
    UNION SELECT account_id FROM accounts WHERE kind = 'Bot'
    UNION SELECT account_id FROM agent_reach_marks)) i;

-- Teams and the agents above no longer give an agent anything here (access-set): nothing they change
-- moves a count. The old marks go with their table.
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
DROP TABLE agent_reach_marks;

-- Each statement below conflicts with nothing: the conflict rule of the statement that fires a
-- trigger replaces the trigger's own, so an INSERT OR IGNORE here could fail the write, or become a
-- REPLACE and zero a row. Whether a row on a repository counts for its agent is one point read of
-- agent_reach_repos: `listed`, unless the agent is still to move, when it's the other way.

CREATE TRIGGER agent_reach_access_ai AFTER INSERT ON access WHEN new.account_id >= 1073741824 BEGIN
  INSERT INTO agent_reach_counts (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_counts WHERE account_id = new.account_id);
  UPDATE agent_reach_counts SET
    marked = 1,
    own = own + 1,
    shut = shut - EXISTS (SELECT 1 FROM shut_out s WHERE s.repo_id = new.repo_id AND s.account_id = new.account_id)
  WHERE account_id = new.account_id AND (SELECT CASE WHEN new.account_id > p.done AND new.account_id <= p.upto
      THEN 1 - p.listed ELSE p.listed END FROM agent_reach_repos p WHERE p.repo_id = new.repo_id) = 1;
END;
CREATE TRIGGER agent_reach_access_ad AFTER DELETE ON access WHEN old.account_id >= 1073741824 BEGIN
  UPDATE agent_reach_counts SET
    marked = 1,
    own = own - 1,
    shut = shut + EXISTS (SELECT 1 FROM shut_out s WHERE s.repo_id = old.repo_id AND s.account_id = old.account_id)
  WHERE account_id = old.account_id AND (SELECT CASE WHEN old.account_id > p.done AND old.account_id <= p.upto
      THEN 1 - p.listed ELSE p.listed END FROM agent_reach_repos p WHERE p.repo_id = old.repo_id) = 1;
END;

CREATE TRIGGER agent_reach_shut_out_ai AFTER INSERT ON shut_out WHEN new.account_id >= 1073741824 BEGIN
  INSERT INTO agent_reach_counts (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_counts WHERE account_id = new.account_id);
  UPDATE agent_reach_counts SET shut = shut + 1, marked = 1
  WHERE account_id = new.account_id
    AND NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = new.repo_id AND a.account_id = new.account_id)
    AND (SELECT CASE WHEN new.account_id > p.done AND new.account_id <= p.upto
      THEN 1 - p.listed ELSE p.listed END FROM agent_reach_repos p WHERE p.repo_id = new.repo_id) = 1;
END;
CREATE TRIGGER agent_reach_shut_out_ad AFTER DELETE ON shut_out WHEN old.account_id >= 1073741824 BEGIN
  UPDATE agent_reach_counts SET shut = shut - 1, marked = 1
  WHERE account_id = old.account_id
    AND NOT EXISTS (SELECT 1 FROM access a WHERE a.repo_id = old.repo_id AND a.account_id = old.account_id)
    AND (SELECT CASE WHEN old.account_id > p.done AND old.account_id <= p.upto
      THEN 1 - p.listed ELSE p.listed END FROM agent_reach_repos p WHERE p.repo_id = old.repo_id) = 1;
END;

CREATE TRIGGER agent_reach_all_ai AFTER INSERT ON agent_all BEGIN
  INSERT INTO agent_reach_counts (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_counts WHERE account_id = new.account_id);
  UPDATE agent_reach_counts SET whole = 1, marked = 1 WHERE account_id = new.account_id;
END;
CREATE TRIGGER agent_reach_all_ad AFTER DELETE ON agent_all BEGIN
  UPDATE agent_reach_counts SET whole = 0, marked = 1 WHERE account_id = old.account_id;
END;

CREATE TRIGGER agent_reach_received_ai AFTER INSERT ON received_grants WHEN new.account_id >= 1073741824 BEGIN
  INSERT INTO agent_reach_counts (account_id) SELECT new.account_id
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_counts WHERE account_id = new.account_id);
  UPDATE agent_reach_counts SET received = received + 1, marked = 1 WHERE account_id = new.account_id;
END;
CREATE TRIGGER agent_reach_received_ad AFTER DELETE ON received_grants WHEN old.account_id >= 1073741824 BEGIN
  UPDATE agent_reach_counts SET received = received - 1, marked = 1 WHERE account_id = old.account_id;
END;

-- A repository listed (made, or restored) or unlisted (deleted, or its window's end, which deletes its
-- rows first): one row says so, and the agents holding rows on it move a page at a time. One moved
-- through moves every agent (0, max]; one still moving turns back only the part it has moved, (start,
-- done], so a repository deleted and restored at once moves nobody. A new one, or one without agents'
-- rows on it, has nothing to move.
CREATE TRIGGER agent_reach_repos_ai AFTER INSERT ON repos BEGIN
  INSERT INTO agent_reach_repos (repo_id, listed, start, done, upto) SELECT new.repo_id, 0, 0, 0, 0
    WHERE NOT EXISTS (SELECT 1 FROM agent_reach_repos WHERE repo_id = new.repo_id);
  UPDATE agent_reach_repos SET
    listed = 1,
    start = CASE WHEN done >= upto THEN 0 ELSE start END,
    done = CASE WHEN done >= upto THEN 0 ELSE start END,
    upto = CASE WHEN done < upto THEN done
      WHEN EXISTS (SELECT 1 FROM access WHERE repo_id = new.repo_id AND account_id >= 1073741824)
        OR EXISTS (SELECT 1 FROM shut_out WHERE repo_id = new.repo_id AND account_id >= 1073741824)
      THEN 9007199254740991 ELSE 0 END
  WHERE repo_id = new.repo_id AND listed = 0;
END;
CREATE TRIGGER agent_reach_repos_ad AFTER DELETE ON repos BEGIN
  UPDATE agent_reach_repos SET
    listed = 0,
    start = CASE WHEN done >= upto THEN 0 ELSE start END,
    done = CASE WHEN done >= upto THEN 0 ELSE start END,
    upto = CASE WHEN done < upto THEN done
      WHEN EXISTS (SELECT 1 FROM access WHERE repo_id = old.repo_id AND account_id >= 1073741824)
        OR EXISTS (SELECT 1 FROM shut_out WHERE repo_id = old.repo_id AND account_id >= 1073741824)
      THEN 9007199254740991 ELSE 0 END
  WHERE repo_id = old.repo_id AND listed = 1;
END;
