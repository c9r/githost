-- Members by login (GitHub's order for an org's people). A member's account facts come home to its
-- own Tenant only, so the org keeps its members' logins itself, lowered, from the directory. A row
-- exists for every member (the triggers add and drop it with the membership). login_lc is NULL
-- until the first fill, which reach/logins does in bounded steps, and refreshed_at drives the daily
-- sweep that picks up renames.
CREATE TABLE member_logins (
  account_id INTEGER PRIMARY KEY,
  login_lc TEXT,
  refreshed_at INTEGER NOT NULL DEFAULT 0
);
-- Ordered as the list reads them: a member not filled yet sorts first, by id.
CREATE INDEX member_logins_login ON member_logins (ifnull(login_lc, ''), account_id);
CREATE INDEX member_logins_refreshed ON member_logins (refreshed_at, account_id);
INSERT INTO member_logins (account_id) SELECT account_id FROM members;
CREATE TRIGGER member_logins_ai AFTER INSERT ON members BEGIN
  INSERT INTO member_logins (account_id) VALUES (new.account_id) ON CONFLICT (account_id) DO NOTHING;
END;
CREATE TRIGGER member_logins_ad AFTER DELETE ON members BEGIN
  DELETE FROM member_logins WHERE account_id = old.account_id;
END;
-- The sweep's mark: when the next reach/logins step is due (NULL: none queued).
CREATE TABLE member_logins_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due_at INTEGER
);
INSERT INTO member_logins_state (id, due_at) VALUES (1, NULL);
