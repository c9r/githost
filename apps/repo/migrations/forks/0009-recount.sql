-- The counts migration 8 started from every public fork row, deleted forks too, since a parent was never
-- told of a fork's deletion before then. `recounted` 0 asks for the one recount (forks/recount): each row
-- checked against the directory, a page a step, the deleted marked gone. And a reader's own forks, by
-- owner or maker, are found from these indexes: the private ones the list shows them, counted with the public.
ALTER TABLE fork_count ADD COLUMN recounted INTEGER NOT NULL DEFAULT 0;
CREATE INDEX forks_owner ON forks (owner_id);
CREATE INDEX forks_made_by ON forks (made_by);
