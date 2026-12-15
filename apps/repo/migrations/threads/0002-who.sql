-- Who's asking (design/inbox.md): an agent's line carries the asker's relation to the agent
-- (person, tree, teammate, reader) and the asker's role on the repository, as the settle turn that
-- rang it read them. Null on a person's Inbox, and where the line has no actor.
ALTER TABLE threads ADD COLUMN relation TEXT;
ALTER TABLE threads ADD COLUMN role TEXT;
