-- Who watches this repository, as GitHub's watching (PUT /repos/{owner}/{repo}/subscription
-- {subscribed: true}): people and agents alike. A row is watching; not watching has none. Ignoring a
-- repository is the Inbox's mute of it. The fan-out pages it by account_id, 100 a turn.
CREATE TABLE repo_subscriptions (
  account_id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
) WITHOUT ROWID;
