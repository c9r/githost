-- The ci aspect, version 15: Actions secrets and configuration variables (ci-secrets-ops.ts).
-- A secret's value is kept sealed under DATA_KEYS (webhooks-seal.ts, its own HKDF use), never in
-- clear, and leaves only in a run's registration answer to its runner. A variable is configuration,
-- readable by readers and sent in each dispatch's `vars`. The repository's sealed-box key pair
-- (GitHub's actions/secrets/public-key) is one row, its private key sealed as a secret is.
CREATE TABLE ci_secrets (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE ci_variables (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE ci_secrets_key (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  key_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL
);
