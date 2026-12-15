-- The issues aspect, version 7: how many pull requests are open, kept by triggers on issues, so the
-- Tenant's listing (repo/facts) reads one row and never counts them. Issues are never deleted, and a
-- row's is_pull never changes; only its state does.
CREATE TABLE open_pulls (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  count INTEGER NOT NULL
);
INSERT INTO open_pulls (one, count)
  SELECT 1, count(*) FROM issues WHERE is_pull = 1 AND state = 'open';
CREATE TRIGGER open_pulls_ai AFTER INSERT ON issues WHEN new.is_pull = 1 AND new.state = 'open' BEGIN
  UPDATE open_pulls SET count = count + 1 WHERE one = 1;
END;
CREATE TRIGGER open_pulls_au AFTER UPDATE OF state ON issues
  WHEN new.is_pull = 1 AND old.state <> new.state BEGIN
  UPDATE open_pulls SET count = count + (CASE WHEN new.state = 'open' THEN 1 ELSE -1 END) WHERE one = 1;
END;
