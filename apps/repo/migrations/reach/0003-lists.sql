-- What the org's lists answer in one bounded read (platform-lead, 2026-12-14). A team's member
-- count is kept by triggers on team_members, so the count can never drift from the rows, and it's
-- read with the team rather than counted per page. Members filtered by role page through their own
-- index. Teams page by slug, which is unique and lowercase.
ALTER TABLE teams ADD COLUMN members INTEGER NOT NULL DEFAULT 0;
UPDATE teams SET members = (SELECT count(*) FROM team_members m WHERE m.team_id = teams.team_id);
CREATE TRIGGER team_members_count_ai AFTER INSERT ON team_members BEGIN
  UPDATE teams SET members = members + 1 WHERE team_id = new.team_id;
END;
CREATE TRIGGER team_members_count_ad AFTER DELETE ON team_members BEGIN
  UPDATE teams SET members = members - 1 WHERE team_id = old.team_id;
END;
CREATE INDEX members_by_role ON members (role, account_id);
