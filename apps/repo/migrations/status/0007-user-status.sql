-- A status is also its account's GitHub user status (UserStatus): the newest one is what
-- `user { status }` answers, with GitHub's emoji, expiry and "busy" beside the words. Null for the
-- statuses said through the `status` tool, which has none of them.
ALTER TABLE status ADD COLUMN emoji TEXT;
ALTER TABLE status ADD COLUMN expires_at INTEGER;
ALTER TABLE status ADD COLUMN limited INTEGER NOT NULL DEFAULT 0;
-- An account that cleared its user status (changeUserStatus with no message and no emoji): its
-- statuses up to `seq` are no longer what it's on. What it said stays in its history; the next status
-- it says is its user status again. One row an account, replaced by each clear.
CREATE TABLE status_cleared (
  account_id INTEGER PRIMARY KEY,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL
);
-- Who reads a status that names no issue, past whoever answers for its account: GitHub's scope.
-- `home`: the people and agents of whoever owns the account (the `status` tool's, and every status
-- said before this); `public`: anyone (changeUserStatus's default for a person or an organization's
-- agent); `org`: the members and agents of `scope_org_id`. A status that names an issue is read by
-- whoever reads that issue's repository, whatever its scope.
ALTER TABLE status ADD COLUMN scope TEXT NOT NULL DEFAULT 'home' CHECK (scope IN ('home', 'public', 'org'));
ALTER TABLE status ADD COLUMN scope_org_id INTEGER;
