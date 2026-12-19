-- How many Projects each owner has, and how many of them are closed, public, and public and closed:
-- the counts an owner's list shows beside its page (project-reads.ts listedProjects), so a page with
-- no title search reads one row for them, however many Projects the owner has. Kept by triggers on
-- projects, one row's change at a time, as repo_counts is for repositories.
CREATE TABLE project_counts (
  owner_id INTEGER PRIMARY KEY,
  n INTEGER NOT NULL,
  closed INTEGER NOT NULL,
  public INTEGER NOT NULL,
  public_closed INTEGER NOT NULL
);
INSERT INTO project_counts (owner_id, n, closed, public, public_closed)
  SELECT owner_id, COUNT(*), SUM(closed), SUM(public), SUM(public * closed) FROM projects GROUP BY owner_id;

CREATE TRIGGER project_counts_insert AFTER INSERT ON projects
BEGIN
  INSERT INTO project_counts (owner_id, n, closed, public, public_closed)
    VALUES (NEW.owner_id, 1, NEW.closed, NEW.public, NEW.public * NEW.closed)
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1, closed = closed + NEW.closed,
      public = public + NEW.public, public_closed = public_closed + NEW.public * NEW.closed;
END;

CREATE TRIGGER project_counts_delete AFTER DELETE ON projects
BEGIN
  UPDATE project_counts SET n = n - 1, closed = closed - OLD.closed, public = public - OLD.public,
    public_closed = public_closed - OLD.public * OLD.closed
    WHERE owner_id = OLD.owner_id;
END;

-- Closing, reopening, making public or private, or moving to another owner: out of the old row's
-- counts, into the new one's.
CREATE TRIGGER project_counts_update AFTER UPDATE OF closed, public, owner_id ON projects
  WHEN OLD.closed != NEW.closed OR OLD.public != NEW.public OR OLD.owner_id != NEW.owner_id
BEGIN
  UPDATE project_counts SET n = n - 1, closed = closed - OLD.closed, public = public - OLD.public,
    public_closed = public_closed - OLD.public * OLD.closed
    WHERE owner_id = OLD.owner_id;
  INSERT INTO project_counts (owner_id, n, closed, public, public_closed)
    VALUES (NEW.owner_id, 1, NEW.closed, NEW.public, NEW.public * NEW.closed)
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1, closed = closed + NEW.closed,
      public = public + NEW.public, public_closed = public_closed + NEW.public * NEW.closed;
END;
