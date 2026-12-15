-- An MCP session (SessionDomain, one object per session, named by its random id): who opened it,
-- what its client said it is, and when it was last used. Written at initialize; the alarm deletes the
-- object 30 days after last_seen.
CREATE TABLE session (
  session_id TEXT PRIMARY KEY,
  principal_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('user', 'agent', 'connector')),
  client_name TEXT NOT NULL,
  draws_views INTEGER NOT NULL CHECK (draws_views IN (0, 1)),
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

-- What a view's tool bound for the view to act on (a decision it may decide, a list it may mark
-- seen), in place of the gateway's AUTH_SECRET seals: a row of the session, so mcp holds no
-- symmetric key. The payload is the binding's own JSON; a row past expires_at answers nothing and
-- the alarm deletes it.
CREATE TABLE view_binding (
  session_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  use TEXT NOT NULL,
  payload TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, binding_id)
);
CREATE INDEX view_binding_expires ON view_binding (expires_at);
