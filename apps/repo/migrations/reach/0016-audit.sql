-- The audit log's entries for what this Tenant decides (@githost/lib/audit): written by these
-- triggers, so no change to who has access can be made without one. A change made with no act in
-- force (AuditSql.act) fails.

CREATE TRIGGER audit_access_ai AFTER INSERT ON access BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', new.account_id, 'repository', new.repo_id, NULL,
    json_object('role', new.role, 'refs', json(new.refs), 'paths', json(new.paths)));
END;
CREATE TRIGGER audit_access_au AFTER UPDATE ON access
WHEN old.role IS NOT new.role OR old.refs IS NOT new.refs OR old.paths IS NOT new.paths BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', new.account_id, 'repository', new.repo_id,
    json_object('role', old.role, 'refs', json(old.refs), 'paths', json(old.paths)),
    json_object('role', new.role, 'refs', json(new.refs), 'paths', json(new.paths)));
END;
CREATE TRIGGER audit_access_ad AFTER DELETE ON access BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', old.account_id, 'repository', old.repo_id,
    json_object('role', old.role, 'refs', json(old.refs), 'paths', json(old.paths)), NULL);
END;

-- An agent kept out of a repository that its maker's role would let it into.
CREATE TRIGGER audit_shut_out_ai AFTER INSERT ON shut_out BEGIN
  INSERT INTO audit_entry VALUES ('shut-out', 'account', new.account_id, 'repository', new.repo_id,
    NULL, json_object('shutOut', json('true')));
END;
CREATE TRIGGER audit_shut_out_ad AFTER DELETE ON shut_out BEGIN
  INSERT INTO audit_entry VALUES ('shut-out', 'account', old.account_id, 'repository', old.repo_id,
    json_object('shutOut', json('true')), NULL);
END;

CREATE TRIGGER audit_team_grants_ai AFTER INSERT ON team_grants BEGIN
  INSERT INTO audit_entry VALUES ('role', 'team', new.team_id, 'repository', new.repo_id, NULL,
    json_object('role', new.role));
END;
CREATE TRIGGER audit_team_grants_au AFTER UPDATE ON team_grants WHEN old.role IS NOT new.role BEGIN
  INSERT INTO audit_entry VALUES ('role', 'team', new.team_id, 'repository', new.repo_id,
    json_object('role', old.role), json_object('role', new.role));
END;
CREATE TRIGGER audit_team_grants_ad AFTER DELETE ON team_grants BEGIN
  INSERT INTO audit_entry VALUES ('role', 'team', old.team_id, 'repository', old.repo_id,
    json_object('role', old.role), NULL);
END;

CREATE TRIGGER audit_members_ai AFTER INSERT ON members BEGIN
  INSERT INTO audit_entry VALUES ('member', 'account', new.account_id, 'organization',
    (SELECT tenant_id FROM tenant), NULL, json_object('role', new.role));
END;
CREATE TRIGGER audit_members_au AFTER UPDATE ON members WHEN old.role IS NOT new.role BEGIN
  INSERT INTO audit_entry VALUES ('member', 'account', new.account_id, 'organization',
    (SELECT tenant_id FROM tenant), json_object('role', old.role), json_object('role', new.role));
END;
CREATE TRIGGER audit_members_ad AFTER DELETE ON members BEGIN
  INSERT INTO audit_entry VALUES ('member', 'account', old.account_id, 'organization',
    (SELECT tenant_id FROM tenant), json_object('role', old.role), NULL);
END;

-- What every member may do in each repository.
CREATE TRIGGER audit_base_ai AFTER INSERT ON base WHEN new.role IS NOT NULL BEGIN
  INSERT INTO audit_entry SELECT 'base-role', 'everyone', tenant_id, 'organization', tenant_id, NULL,
    json_object('role', new.role) FROM tenant;
END;
CREATE TRIGGER audit_base_au AFTER UPDATE ON base WHEN old.role IS NOT new.role BEGIN
  INSERT INTO audit_entry SELECT 'base-role', 'everyone', tenant_id, 'organization', tenant_id,
    CASE WHEN old.role IS NULL THEN NULL ELSE json_object('role', old.role) END,
    CASE WHEN new.role IS NULL THEN NULL ELSE json_object('role', new.role) END FROM tenant;
END;

CREATE TRIGGER audit_team_members_ai AFTER INSERT ON team_members BEGIN
  INSERT INTO audit_entry VALUES ('team-member', 'account', new.account_id, 'team', new.team_id, NULL,
    json_object('member', json('true')));
END;
CREATE TRIGGER audit_team_members_ad AFTER DELETE ON team_members BEGIN
  INSERT INTO audit_entry VALUES ('team-member', 'account', old.account_id, 'team', old.team_id,
    json_object('member', json('true')), NULL);
END;

-- An invitation, and its end. Accepting one gives the role or the membership in the same act.
CREATE TRIGGER audit_invitations_ai AFTER INSERT ON invitations BEGIN
  INSERT INTO audit_entry VALUES ('invitation', 'account', new.invitee_id,
    CASE new.kind WHEN 'org' THEN 'organization' ELSE 'repository' END,
    CASE new.kind WHEN 'org' THEN (SELECT tenant_id FROM tenant) ELSE new.repo_id END, NULL,
    json_object('role', new.role, 'refs', json(new.refs), 'paths', json(new.paths),
      'expiresAt', new.expires_at));
END;
CREATE TRIGGER audit_invitations_ad AFTER DELETE ON invitations BEGIN
  INSERT INTO audit_entry VALUES ('invitation', 'account', old.invitee_id,
    CASE old.kind WHEN 'org' THEN 'organization' ELSE 'repository' END,
    CASE old.kind WHEN 'org' THEN (SELECT tenant_id FROM tenant) ELSE old.repo_id END,
    json_object('role', old.role, 'refs', json(old.refs), 'paths', json(old.paths),
      'expiresAt', old.expires_at), NULL);
END;

-- Names, as the rows here hear of them.
CREATE TRIGGER audit_names_accounts_ai AFTER INSERT ON accounts BEGIN
  INSERT INTO audit_name VALUES ('account', new.account_id, new.login, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER audit_names_accounts_au AFTER UPDATE OF login ON accounts BEGIN
  INSERT INTO audit_name VALUES ('account', new.account_id, new.login, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER audit_names_repos_ai AFTER INSERT ON repos BEGIN
  INSERT INTO audit_name VALUES ('repository', new.repo_id, new.name, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER audit_names_repos_au AFTER UPDATE OF name ON repos BEGIN
  INSERT INTO audit_name VALUES ('repository', new.repo_id, new.name, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER audit_names_teams_ai AFTER INSERT ON teams BEGIN
  INSERT INTO audit_name VALUES ('team', new.team_id, new.slug, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
CREATE TRIGGER audit_names_teams_au AFTER UPDATE OF slug ON teams BEGIN
  INSERT INTO audit_name VALUES ('team', new.team_id, new.slug, CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

-- What stands already, said once, by nobody. A new Tenant has nothing yet.
INSERT INTO audit_act (id, head) VALUES (1, json_object('v', 1, 'act', lower(hex(randomblob(16))),
  'at', CAST(unixepoch('subsec') * 1000 AS INTEGER), 'by', NULL, 'admin', json('false'),
  'through', NULL, 'from', json_object('act', NULL, 'why', 'already-there')));
INSERT INTO audit_entry SELECT 'role', 'account', account_id, 'repository', repo_id, NULL,
  json_object('role', role, 'refs', json(refs), 'paths', json(paths)) FROM access;
INSERT INTO audit_entry SELECT 'shut-out', 'account', account_id, 'repository', repo_id, NULL,
  json_object('shutOut', json('true')) FROM shut_out;
INSERT INTO audit_entry SELECT 'role', 'team', team_id, 'repository', repo_id, NULL,
  json_object('role', role) FROM team_grants;
INSERT INTO audit_entry SELECT 'member', 'account', account_id, 'organization', tenant_id, NULL,
  json_object('role', m.role) FROM members m, tenant;
INSERT INTO audit_entry SELECT 'base-role', 'everyone', tenant_id, 'organization', tenant_id, NULL,
  json_object('role', b.role) FROM base b, tenant WHERE b.role IS NOT NULL;
INSERT INTO audit_entry SELECT 'team-member', 'account', account_id, 'team', team_id, NULL,
  json_object('member', json('true')) FROM team_members;
INSERT INTO audit_entry SELECT 'invitation', 'account', i.invitee_id,
  CASE i.kind WHEN 'org' THEN 'organization' ELSE 'repository' END,
  CASE i.kind WHEN 'org' THEN t.tenant_id ELSE i.repo_id END, NULL,
  json_object('role', i.role, 'refs', json(i.refs), 'paths', json(i.paths), 'expiresAt', i.expires_at)
  FROM invitations i, tenant t;
DELETE FROM audit_act;
INSERT INTO audit_name SELECT 'account', account_id, login, CAST(unixepoch('subsec') * 1000 AS INTEGER) FROM accounts;
INSERT INTO audit_name SELECT 'repository', repo_id, name, CAST(unixepoch('subsec') * 1000 AS INTEGER) FROM repos;
INSERT INTO audit_name SELECT 'team', team_id, slug, CAST(unixepoch('subsec') * 1000 AS INTEGER) FROM teams;
