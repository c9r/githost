-- People by login (GitHub's order for a repository's collaborators, as for an org's people): the
-- logins kept for members (0005) are kept for every account with a direct grant here too, so a
-- repository's people list reads one index in login order. `holds` counts what keeps a row: a
-- membership, and each direct grant; the triggers add a row with the first and drop it with the
-- last. member_logins_state stays the fill's mark, which now fills every row here.
CREATE TABLE logins (
  account_id INTEGER PRIMARY KEY,
  login_lc TEXT,
  refreshed_at INTEGER NOT NULL DEFAULT 0,
  holds INTEGER NOT NULL
);
INSERT INTO logins (account_id, login_lc, refreshed_at, holds)
  SELECT l.account_id, l.login_lc, l.refreshed_at,
    1 + (SELECT count(*) FROM access a WHERE a.account_id = l.account_id)
  FROM member_logins l;
INSERT INTO logins (account_id, holds)
  SELECT account_id, count(*) FROM access
  WHERE account_id NOT IN (SELECT account_id FROM members) GROUP BY account_id;
DROP TRIGGER member_logins_ai;
DROP TRIGGER member_logins_ad;
DROP TABLE member_logins;
-- Ordered as the lists read them: a login not filled yet sorts first, by id.
CREATE INDEX logins_login ON logins (ifnull(login_lc, ''), account_id);
CREATE INDEX logins_refreshed ON logins (refreshed_at, account_id);
CREATE TRIGGER logins_member_ai AFTER INSERT ON members BEGIN
  INSERT INTO logins (account_id, holds) VALUES (new.account_id, 1)
    ON CONFLICT (account_id) DO UPDATE SET holds = holds + 1;
END;
CREATE TRIGGER logins_member_ad AFTER DELETE ON members BEGIN
  UPDATE logins SET holds = holds - 1 WHERE account_id = old.account_id;
  DELETE FROM logins WHERE account_id = old.account_id AND holds <= 0;
END;
CREATE TRIGGER logins_access_ai AFTER INSERT ON access BEGIN
  INSERT INTO logins (account_id, holds) VALUES (new.account_id, 1)
    ON CONFLICT (account_id) DO UPDATE SET holds = holds + 1;
END;
CREATE TRIGGER logins_access_ad AFTER DELETE ON access BEGIN
  UPDATE logins SET holds = holds - 1 WHERE account_id = old.account_id;
  DELETE FROM logins WHERE account_id = old.account_id AND holds <= 0;
END;
