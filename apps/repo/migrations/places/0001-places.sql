-- The places aspect's tables (one object is one Tenant, the payer). Only the places aspect writes them.

-- What runs for this payer now, one row each: a CI job (its holder is its repository) or an agent's
-- session. A lease: one nobody renews runs out, so what died without giving its place back costs the
-- payer that place for a while and never for good.
CREATE TABLE places (
  kind TEXT NOT NULL CHECK (kind IN ('job', 'session')),
  holder TEXT NOT NULL,
  name TEXT NOT NULL,
  until INTEGER NOT NULL,
  PRIMARY KEY (kind, holder, name)
) WITHOUT ROWID;
CREATE INDEX places_until ON places (kind, until);

-- Who waits for a place, one row a holder: how many it wants, since when, when it last asked, and
-- when it was told to ask again (null since its last ask).
CREATE TABLE place_waits (
  kind TEXT NOT NULL CHECK (kind IN ('job', 'session')),
  holder TEXT NOT NULL,
  wanted INTEGER NOT NULL,
  since INTEGER NOT NULL,
  asked_at INTEGER NOT NULL,
  told_at INTEGER,
  PRIMARY KEY (kind, holder)
) WITHOUT ROWID;
CREATE INDEX place_waits_since ON place_waits (kind, since);

-- How many of a kind may run at once, where the operator set another number than the default.
CREATE TABLE place_limits (
  kind TEXT PRIMARY KEY CHECK (kind IN ('job', 'session')),
  places INTEGER NOT NULL CHECK (places >= 0)
) WITHOUT ROWID;
