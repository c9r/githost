-- The repository's open and closed counts, issues and pull requests apart, kept by these triggers:
-- whatever adds, closes, reopens or deletes an issue changes them in the same statement, so an issue
-- list's tabs count nothing when unfiltered (issues-sql.ts countStates). Filled once here: work
-- bounded by this object's own rows.
CREATE TABLE issue_state_counts (
  is_pull INTEGER PRIMARY KEY,
  open INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 0
);
INSERT INTO issue_state_counts (is_pull, open, closed) VALUES (0, 0, 0), (1, 0, 0);
UPDATE issue_state_counts SET
  open = (SELECT COUNT(*) FROM issues i WHERE i.is_pull = issue_state_counts.is_pull AND i.state = 'open'),
  closed = (SELECT COUNT(*) FROM issues i WHERE i.is_pull = issue_state_counts.is_pull AND i.state = 'closed');

CREATE TRIGGER issue_state_counts_ai AFTER INSERT ON issues BEGIN
  UPDATE issue_state_counts SET open = open + (new.state = 'open'), closed = closed + (new.state = 'closed')
  WHERE is_pull = (new.is_pull != 0);
END;
CREATE TRIGGER issue_state_counts_ad AFTER DELETE ON issues BEGIN
  UPDATE issue_state_counts SET open = open - (old.state = 'open'), closed = closed - (old.state = 'closed')
  WHERE is_pull = (old.is_pull != 0);
END;
CREATE TRIGGER issue_state_counts_au AFTER UPDATE OF state, is_pull ON issues
  WHEN old.state IS NOT new.state OR (old.is_pull != 0) IS NOT (new.is_pull != 0) BEGIN
  UPDATE issue_state_counts SET open = open - (old.state = 'open'), closed = closed - (old.state = 'closed')
  WHERE is_pull = (old.is_pull != 0);
  UPDATE issue_state_counts SET open = open + (new.state = 'open'), closed = closed + (new.state = 'closed')
  WHERE is_pull = (new.is_pull != 0);
END;
