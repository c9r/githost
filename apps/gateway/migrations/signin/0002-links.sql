-- One-time sign-in links (src/signin/): an administrator issues one for an existing person's
-- account; whoever follows it and signs in with a provider has that identity linked to the account.
-- Only the code's hash is kept. At most one per account: issuing again replaces it.
CREATE TABLE SignInLink (
  hash TEXT PRIMARY KEY,
  login TEXT NOT NULL,
  loginLc TEXT NOT NULL UNIQUE,
  createdBy TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL
);
