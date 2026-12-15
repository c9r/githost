-- Reach, version 11: when each invitation was made, by what it invites to (a repository's id, or 0
-- for the org), for the day's limit (main's INVITATIONS_PER_DAY). A row older than a day is pruned
-- as the next one is written, so the table holds at most a day's invitations for each.
CREATE TABLE invitations_made (
  scope INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX invitations_made_by_scope ON invitations_made (scope, at);
