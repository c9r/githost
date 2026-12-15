-- Owned agents' names, for display (program design/directory.md, "Agents' names"): derived, never
-- authority. The owner's Account object holds its agents and decides their names; auth copies each
-- here in the same flow, at create, rename and retire, so a front names a page of ids in one batch
-- instead of one call per owner. Retired agents keep their row: history still names them. No
-- uniqueness here: the owner's object decides it, and a copy must never refuse what it accepted.
CREATE TABLE agents (
  id INTEGER PRIMARY KEY CHECK (id >= 1099511627776),
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,
  retired_at INTEGER
);
CREATE INDEX agents_owner_name ON agents (owner_id, name_lc);
