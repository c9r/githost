-- Plans (src/plans/plans-ci.ts): CI minutes a Repo DO has recorded and not yet handed to its
-- owner's Account DO. Empty unless PLANS is configured, and emptied as they are sent.
CREATE TABLE IF NOT EXISTS plans_ci_charges (
  key TEXT NOT NULL PRIMARY KEY,
  minutes INTEGER NOT NULL,
  at INTEGER NOT NULL
) STRICT;
