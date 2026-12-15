-- The Users list (GET /reach/users): everyone the Tenant's people order holds, by login. 0006 keeps
-- a row for each member and each direct grantee; here the Tenant's own person and agents hold one
-- too, from the directory's accounts (an organization's own row isn't a person, and holds none).
-- The directory migrates before reach, so its accounts table is there. The login is the
-- directory's own copy, so these rows need no fill; a rename follows it.
INSERT INTO logins (account_id, login_lc, holds)
  SELECT account_id, lower(login), 1 FROM accounts WHERE kind <> 'Organization'
  ON CONFLICT (account_id) DO UPDATE SET holds = holds + 1, login_lc = excluded.login_lc;
CREATE TRIGGER logins_account_ai AFTER INSERT ON accounts WHEN new.kind <> 'Organization' BEGIN
  INSERT INTO logins (account_id, login_lc, holds) VALUES (new.account_id, lower(new.login), 1)
    ON CONFLICT (account_id) DO UPDATE SET holds = holds + 1, login_lc = excluded.login_lc;
END;
CREATE TRIGGER logins_account_au AFTER UPDATE OF login ON accounts
  WHEN new.kind <> 'Organization' BEGIN
  UPDATE logins SET login_lc = lower(new.login) WHERE account_id = new.account_id;
END;
CREATE TRIGGER logins_account_ad AFTER DELETE ON accounts WHEN old.kind <> 'Organization' BEGIN
  UPDATE logins SET holds = holds - 1 WHERE account_id = old.account_id;
  DELETE FROM logins WHERE account_id = old.account_id AND holds <= 0;
END;
-- One account's direct grants, highest role first: a row's repositories above its standing read
-- this index's first rows rather than sorting all of the account's grants.
CREATE INDEX access_by_rank ON access (
  account_id,
  (CASE role WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3
    WHEN 'maintain' THEN 4 WHEN 'admin' THEN 5 ELSE 0 END) DESC,
  repo_id
);
