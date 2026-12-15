-- One-time sign-in links (src/signin/): an administrator issues one for an existing person's
-- account (POST /service/signin/links); whoever follows it and continues with a provider has that
-- identity linked to the account and is signed in, whatever the join policy. Only the code's hash
-- is kept, and at most one link per account: issuing again replaces it, so the table holds at most
-- one row per person.
CREATE TABLE links (
  hash TEXT PRIMARY KEY NOT NULL,
  account_id INTEGER NOT NULL UNIQUE,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
