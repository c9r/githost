-- An agent made by an agent acts with its maker's role here and needs no grant of its own
-- (reach-sql.ts, linkRank). made_agents is how this Tenant knows one between its requests, for the
-- lists that name it or rank it: its chain as account/chain says at its home, and elsewhere as its
-- last request here said (seen_at; null at its home). `anchor_id` is the nearest agent above it
-- that a person made, whose grants reach it. `repos` is its grant's repositories as last seen here,
-- a JSON list (null: every one); at its home agent_grants says it.
CREATE TABLE made_agents (
  account_id INTEGER PRIMARY KEY,
  anchor_id INTEGER NOT NULL,
  chain TEXT NOT NULL,
  repos TEXT,
  seen_at INTEGER
);
CREATE INDEX made_agents_anchor ON made_agents (anchor_id);
CREATE INDEX made_agents_seen ON made_agents (seen_at) WHERE seen_at IS NOT NULL;
-- The people order holds one for as long as it's kept here, as it does a grantee (0006, 0009).
CREATE TRIGGER logins_made_ai AFTER INSERT ON made_agents BEGIN
  INSERT INTO logins (account_id, holds) VALUES (new.account_id, 1)
    ON CONFLICT (account_id) DO UPDATE SET holds = holds + 1;
END;
CREATE TRIGGER logins_made_ad AFTER DELETE ON made_agents BEGIN
  UPDATE logins SET holds = holds - 1 WHERE account_id = old.account_id;
  DELETE FROM logins WHERE account_id = old.account_id AND holds <= 0;
END;
-- How a repository's administrator keeps one out without touching its maker: DELETE /reach/access
-- writes it for any agent, and a grant takes it back. It counts only for an agent another agent
-- made; anyone else with no grant is out already.
CREATE TABLE shut_out (
  repo_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  PRIMARY KEY (repo_id, account_id)
);
CREATE INDEX shut_out_account ON shut_out (account_id, repo_id);
