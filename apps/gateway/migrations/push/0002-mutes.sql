-- Inbox aspect "push" v2 (src/events/mutes.ts): what this principal muted. A muted subject (its
-- thread key, `acme/atlas|Issue|12`) or repository (`acme/atlas`) makes no slot, fires nothing
-- and pushes nothing; its threads already in the Inbox stay. `label` is how Settings lists it:
-- the subject's title as it was when muted, or the repository's name.
CREATE TABLE mutes (
  kind TEXT NOT NULL CHECK (kind IN ('thread', 'repo')),
  target TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kind, target)
);
CREATE INDEX mutes_repo ON mutes(repo_name);
