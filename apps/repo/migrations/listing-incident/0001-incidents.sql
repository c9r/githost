-- What stopped agents that nobody chose, counted by cause (MECHANISMS.md "Home", read 1).
--
-- Each agent's row keeps what stopped it, as its own Account said (account/run's stopped): the cause,
-- the one thing that would put it right ('account:<id>' or 'runner:<id>'), since when, and until when.
-- An agent someone also stopped or revoked keeps it, and isn't counted while that stands.
ALTER TABLE agent_listing ADD COLUMN incident_cause TEXT;
ALTER TABLE agent_listing ADD COLUMN incident_about TEXT;
ALTER TABLE agent_listing ADD COLUMN incident_since INTEGER;
ALTER TABLE agent_listing ADD COLUMN incident_until INTEGER;
CREATE INDEX agent_listing_incident ON agent_listing (incident_cause, incident_about, account_id)
  WHERE incident_cause IS NOT NULL AND stopped_at IS NULL AND revoked_at IS NULL;

-- One row per incident: the agents stopped by one cause about one thing, moved by one as an agent
-- goes in or out, in the same transaction as its row; gone at none.
CREATE TABLE agent_incident (
  cause TEXT NOT NULL,
  about TEXT NOT NULL,
  -- When the first of them stopped, and the latest time any of them heard it ends.
  since INTEGER NOT NULL,
  until INTEGER,
  agents INTEGER NOT NULL CHECK (agents > 0),
  PRIMARY KEY (cause, about)
) STRICT, WITHOUT ROWID;
CREATE INDEX agent_incident_most ON agent_incident (agents DESC, since);

-- How many incidents there are, and how many agents they stopped.
CREATE TABLE agent_incident_total (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  incidents INTEGER NOT NULL DEFAULT 0 CHECK (incidents >= 0),
  agents INTEGER NOT NULL DEFAULT 0 CHECK (agents >= 0)
) STRICT;
INSERT INTO agent_incident_total (id) VALUES (1);
