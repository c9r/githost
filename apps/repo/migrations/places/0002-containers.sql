-- The places aspect v2: agents' containers, a third kind, and a day's hours for a kind. A container
-- costs the operator's own account by the second, so it's counted apart from sessions, which mostly
-- run on people's own computers, and it has a limit on time as well as on how many at once.
-- SQLite can't change a CHECK, so the three tables are made again with what they held.

CREATE TABLE places_v2 (
  kind TEXT NOT NULL CHECK (kind IN ('job', 'session', 'container')),
  holder TEXT NOT NULL,
  name TEXT NOT NULL,
  until INTEGER NOT NULL,
  PRIMARY KEY (kind, holder, name)
) WITHOUT ROWID;
INSERT INTO places_v2 (kind, holder, name, until) SELECT kind, holder, name, until FROM places;
DROP TABLE places;
ALTER TABLE places_v2 RENAME TO places;
CREATE INDEX places_until ON places (kind, until);

CREATE TABLE place_waits_v2 (
  kind TEXT NOT NULL CHECK (kind IN ('job', 'session', 'container')),
  holder TEXT NOT NULL,
  wanted INTEGER NOT NULL,
  since INTEGER NOT NULL,
  asked_at INTEGER NOT NULL,
  told_at INTEGER,
  PRIMARY KEY (kind, holder)
) WITHOUT ROWID;
INSERT INTO place_waits_v2 (kind, holder, wanted, since, asked_at, told_at)
  SELECT kind, holder, wanted, since, asked_at, told_at FROM place_waits;
DROP TABLE place_waits;
ALTER TABLE place_waits_v2 RENAME TO place_waits;
CREATE INDEX place_waits_since ON place_waits (kind, since);

-- Where the operator set a number other than the default: how many at once, and hours a day (UTC).
-- Null in either is that one's default.
CREATE TABLE place_limits_v2 (
  kind TEXT PRIMARY KEY CHECK (kind IN ('job', 'session', 'container')),
  places INTEGER CHECK (places >= 0),
  hours INTEGER CHECK (hours >= 0)
) WITHOUT ROWID;
INSERT INTO place_limits_v2 (kind, places) SELECT kind, places FROM place_limits;
DROP TABLE place_limits;
ALTER TABLE place_limits_v2 RENAME TO place_limits;

-- The time places of a kind were held, by UTC day (ms since the epoch / 86,400,000): each renewal
-- adds the time since the one before, and a place given back or lapsed adds its last stretch. Days
-- before yesterday are dropped as they're written.
CREATE TABLE place_use (
  kind TEXT NOT NULL CHECK (kind IN ('job', 'session', 'container')),
  day INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  PRIMARY KEY (kind, day)
) WITHOUT ROWID;
