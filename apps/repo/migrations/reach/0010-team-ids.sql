-- Reach, version 10: the last team id handed out, which only grows, so a team deleted and made
-- again never takes the old one's id (main's nextTeamId). Reviews and code owners keep team ids,
-- so a reused id would let the old team's approvals count for the new one.
CREATE TABLE team_ids (
  k INTEGER PRIMARY KEY CHECK (k = 0),
  last INTEGER NOT NULL
);
INSERT INTO team_ids (k, last) SELECT 0, COALESCE(MAX(team_id), 0) FROM teams;
