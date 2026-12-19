-- Lines that people and agents outside the agent's own asked for (slots' keys). `pending`: who, since
-- the line last settled (ids; 0 when one of its own is among them). `outside`, once settled: 1, only
-- others asked, and its budget isn't asked about yet; 2, asked. No row: it waits for nothing.
CREATE TABLE asks (
  key TEXT PRIMARY KEY,
  pending TEXT NOT NULL DEFAULT '[]',
  outside INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX asks_outside ON asks (outside) WHERE outside > 0;
