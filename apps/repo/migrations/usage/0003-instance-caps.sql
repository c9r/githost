-- The most repositories the account may own on this instance, whatever its plan, one row: from
-- Account's stream (`account/caps`), when a site administrator raises it. No row: the default
-- (Usage.MAX_REPOSITORIES).
CREATE TABLE usage_caps (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  repositories INTEGER NOT NULL CHECK (repositories > 0)
);
