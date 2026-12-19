-- Reach, version 22: a team member's role on the team, GitHub's `member` or `maintainer`. A
-- maintainer of a team adds and removes its members, sets their roles and renames it (reach-ops.ts,
-- TenantAuth.requireTeamManager); deleting it and its repository grants stay the owners'. Every row
-- already here is a member, as it was.
ALTER TABLE team_members ADD COLUMN role TEXT NOT NULL DEFAULT 'member'
  CHECK (role IN ('member', 'maintainer'));

-- The audit log says a maintainer's joining and leaving as such (0016's entries, with `role` added
-- for a maintainer only, so a member's read as before), and a role changed in place.
DROP TRIGGER audit_team_members_ai;
CREATE TRIGGER audit_team_members_ai AFTER INSERT ON team_members BEGIN
  INSERT INTO audit_entry VALUES ('team-member', 'account', new.account_id, 'team', new.team_id, NULL,
    CASE new.role WHEN 'member' THEN json_object('member', json('true'))
      ELSE json_object('member', json('true'), 'role', new.role) END);
END;
DROP TRIGGER audit_team_members_ad;
CREATE TRIGGER audit_team_members_ad AFTER DELETE ON team_members BEGIN
  INSERT INTO audit_entry VALUES ('team-member', 'account', old.account_id, 'team', old.team_id,
    CASE old.role WHEN 'member' THEN json_object('member', json('true'))
      ELSE json_object('member', json('true'), 'role', old.role) END, NULL);
END;
CREATE TRIGGER audit_team_members_au AFTER UPDATE ON team_members WHEN old.role IS NOT new.role BEGIN
  INSERT INTO audit_entry VALUES ('team-member', 'account', new.account_id, 'team', new.team_id,
    json_object('member', json('true'), 'role', old.role),
    json_object('member', json('true'), 'role', new.role));
END;
