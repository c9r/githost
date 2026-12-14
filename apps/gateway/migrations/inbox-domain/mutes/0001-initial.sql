-- Inbox Domain aspect "mutes" v1 (src/inbox/mutes/mutes-sql.ts): what this principal muted. A
-- muted subject (its thread key, `acme/atlas|Issue|12`) or repository (its full name, lowercased)
-- makes no slot, fires nothing and pushes nothing; its threads already in the Inbox stay. `label`
-- is how Settings lists it: the subject's title as it was when muted, or the repository's name.
CREATE TABLE mutes (
  accountId INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('thread', 'repo')),
  target TEXT NOT NULL,
  repo TEXT NOT NULL,
  label TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, kind, target)
);
-- Settings' list, newest first, a page at a time.
CREATE INDEX mutes_newest ON mutes (accountId, createdAt DESC, kind, target);
