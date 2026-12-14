-- Inbox Domain aspect "inbox" v1 (src/inbox/inbox-sql.ts): the entity row, one per object,
-- written by construction (POST /). Its existence is what lets every other route through.
CREATE TABLE inbox (
  accountId INTEGER PRIMARY KEY,
  login TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);
