-- The record's decision feed (record-feed.ts): each open decision file, as a card in the Inbox of
-- every account it waits on. What each account was last told is kept per path, so a pass tells only
-- what changed, and a decision decided, deleted or no longer naming someone is withdrawn from them.

-- What each account's Inbox holds of a decision: its card as last sent (JSON).
CREATE TABLE record_feed_told (
  path TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  card TEXT NOT NULL,
  PRIMARY KEY (path, account_id)
);

-- Decision paths a pass changed, waiting for the feed's next step to compare and tell.
CREATE TABLE record_feed_pending (
  path TEXT PRIMARY KEY
);
