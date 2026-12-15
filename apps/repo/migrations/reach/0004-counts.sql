-- The org's totals its lists answer (owners, members, teams), kept by triggers on the rows they
-- count, so a page's total is one read of a row and never a COUNT(*) over the table. The rows are
-- seeded here, so the triggers only ever update them.
CREATE TABLE reach_counts (
  name TEXT PRIMARY KEY CHECK (name IN ('owner', 'member', 'teams')),
  n INTEGER NOT NULL
);
INSERT INTO reach_counts (name, n) VALUES
  ('owner', (SELECT count(*) FROM members WHERE role = 'owner')),
  ('member', (SELECT count(*) FROM members WHERE role = 'member')),
  ('teams', (SELECT count(*) FROM teams));
CREATE TRIGGER members_count_ai AFTER INSERT ON members BEGIN
  UPDATE reach_counts SET n = n + 1 WHERE name = new.role;
END;
CREATE TRIGGER members_count_ad AFTER DELETE ON members BEGIN
  UPDATE reach_counts SET n = n - 1 WHERE name = old.role;
END;
CREATE TRIGGER members_count_au AFTER UPDATE OF role ON members WHEN old.role <> new.role BEGIN
  UPDATE reach_counts SET n = n - 1 WHERE name = old.role;
  UPDATE reach_counts SET n = n + 1 WHERE name = new.role;
END;
CREATE TRIGGER teams_count_ai AFTER INSERT ON teams BEGIN
  UPDATE reach_counts SET n = n + 1 WHERE name = 'teams';
END;
CREATE TRIGGER teams_count_ad AFTER DELETE ON teams BEGIN
  UPDATE reach_counts SET n = n - 1 WHERE name = 'teams';
END;
