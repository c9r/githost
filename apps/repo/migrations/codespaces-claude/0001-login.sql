-- The codespaces-claude aspect, version 1: the lease on a login secret its holder refreshes
-- (REMOTE_CONTROL_CREDENTIALS_JSON, a person's user secret), beside the secret's own row in codespaces_secrets.
-- Program projects/keys/notebooks/codespace-secrets.md, "The login", and claude-login.md for the rules.
--
-- The secret's value and its version (the generation a holder is given) are the codespaces aspect's. This keeps
-- only who holds it and until when: one container start (its boot) of one agent, so two containers never rotate
-- each other's refresh token out.
CREATE TABLE codespaces_login (
  name TEXT PRIMARY KEY,
  -- The secret's version that expires_at was read from: another version's pair is newer whatever it says.
  version INTEGER NOT NULL,
  -- The kept pair's expiresAt (ms), for a write-back to be kept only when it's later; null: not known.
  expires_at INTEGER,
  holder TEXT,
  holder_agent INTEGER,
  lease_until INTEGER,
  updated_at INTEGER NOT NULL
);

-- Every container start given a version of the login: given once per (boot, version), never again. Forgotten after
-- 30 days with no call from that boot (every call bearing it touches it).
CREATE TABLE codespaces_login_boots (
  boot TEXT NOT NULL,
  version INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (boot, version)
) WITHOUT ROWID;

CREATE INDEX codespaces_login_boots_at ON codespaces_login_boots (at);
