-- Who did what's done here, and what they could do then: one row an identity and its access, which
-- every push, pull request, review, run, queue entry and closing points at. Written by githost at the
-- moment of the act, from what it knows itself; never changed, never deleted.
CREATE TABLE acts (
  id INTEGER PRIMARY KEY,
  account_id INTEGER,
  -- An agent's owner; null for a person.
  owner_id INTEGER,
  -- As it was then.
  login TEXT,
  -- JSON: the accounts an agent answered to, its maker first, up to a person. [] for a person.
  chain TEXT NOT NULL,
  -- Its role here; null: none.
  role TEXT,
  -- Whose role that was, when not its own: the agent above it that was given one.
  role_from INTEGER,
  role_from_login TEXT,
  -- JSON (acts.ts Credential): the kind, the token or app, and how far it narrowed what they could do.
  credential TEXT NOT NULL,
  -- The agent's session, from its seal.
  session TEXT,
  -- The CI job that did it.
  run_id INTEGER,
  job_id INTEGER,
  -- The register.ts hook that did it.
  hook TEXT,
  -- The act that set this one off: what started the run, or what the hook heard.
  cause INTEGER REFERENCES acts (id)
);
-- The same act is one row: found by these, then by every column (acts-sql.ts put).
CREATE INDEX acts_by_account ON acts (account_id, session, job_id, cause);

-- Nobody githost can name.
INSERT INTO acts (id, chain, credential) VALUES (0, '[]', '{"kind":"none","id":null,"scopes":{},"refs":[],"paths":[]}');
