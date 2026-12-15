-- At an organization's Account: a member who left, while the tokens they made for its agents are
-- revoked a page at a time (rev-authority A2b). `after` is the last agent reached (by id); the row
-- goes when every agent is. `at` is the newest leaving heard: an older message changes nothing.
CREATE TABLE MemberLeft (
  memberId INTEGER PRIMARY KEY NOT NULL,
  at INTEGER NOT NULL,
  after INTEGER NOT NULL DEFAULT 0
) STRICT;
