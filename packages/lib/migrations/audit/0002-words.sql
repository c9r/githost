-- An entry's words (audit.ts AuditWords): what a goal asks, a brief, a reason. Free text never goes in
-- the log, so it's kept beside it, by the entry, where it can be removed alone. Here only until every
-- copy of the entry has reached its Tenant, which keeps them (the timeline's act_words).
CREATE TABLE audit_words (
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('brief', 'goal', 'why')),
  text TEXT NOT NULL,
  PRIMARY KEY (seq, kind)
);
