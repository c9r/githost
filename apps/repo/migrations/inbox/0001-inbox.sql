-- The inbox aspect: the entity, one row. An Inbox is one principal's, `i<accountId>`, made by
-- Account's create (POST /) and gone with Account's deletion (DELETE /, deleteAll).
CREATE TABLE inbox (
  account_id INTEGER PRIMARY KEY,
  created_at INTEGER NOT NULL
);
