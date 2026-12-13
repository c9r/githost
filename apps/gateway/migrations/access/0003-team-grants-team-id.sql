-- Team grants by team id: authorization reads only the grants of the caller's own teams (and its
-- chain's), by id (repo/access.ts teamGrants), never the whole table.
CREATE INDEX IF NOT EXISTS team_grants_team_id ON team_grants(team_id);
