-- The decision feed (decisions-feed.ts): what the holder's Inbox was last told of each decision, so
-- a change tells only what moved, and a decision decided, withdrawn or handed on leaves the Inbox of
-- whoever held it. `holder` null: nobody holds it now (told withdrawn); `v` the last version sent,
-- so a later one is always past it.
CREATE TABLE decisions_feed_told (
  id INTEGER PRIMARY KEY,
  holder INTEGER,
  card TEXT,
  v INTEGER NOT NULL
);
