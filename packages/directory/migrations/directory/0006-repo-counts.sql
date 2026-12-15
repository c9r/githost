-- How many ready repositories each account owns: the count a site administrator's list shows
-- beside every account (its home's). Kept by triggers on repos, its only writer's table, one row's
-- change at a time, so a page of accounts reads its counts in the same bounded query, never one
-- count per account. A pending, deleting or deleted (restore window) repository isn't counted.
CREATE TABLE repo_counts (
  owner_id INTEGER PRIMARY KEY,
  n INTEGER NOT NULL
);
INSERT INTO repo_counts (owner_id, n)
  SELECT owner_id, COUNT(*) FROM repos WHERE state = 'ready' GROUP BY owner_id;

CREATE TRIGGER repo_counts_insert AFTER INSERT ON repos WHEN NEW.state = 'ready'
BEGIN
  INSERT INTO repo_counts (owner_id, n) VALUES (NEW.owner_id, 1)
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER repo_counts_delete AFTER DELETE ON repos WHEN OLD.state = 'ready'
BEGIN
  UPDATE repo_counts SET n = n - 1 WHERE owner_id = OLD.owner_id;
END;

-- A state change into or out of ready, or a transfer (owner_id) while ready: out of the old row's
-- count, into the new one's.
CREATE TRIGGER repo_counts_update AFTER UPDATE OF state, owner_id ON repos
  WHEN (OLD.state = 'ready') OR (NEW.state = 'ready')
BEGIN
  UPDATE repo_counts SET n = n - 1 WHERE owner_id = OLD.owner_id AND OLD.state = 'ready';
  INSERT INTO repo_counts (owner_id, n)
    SELECT NEW.owner_id, 1 WHERE NEW.state = 'ready'
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1;
END;
