-- Who is subscribed to each issue and pull request, and why: people and agents alike, as on GitHub
-- (issues-subscriptions.md). Opening it, being assigned or mentioned, commenting, naming it in a status
-- (said-ops.ts keep) or watching it subscribes an account; only the account's own unwatch
-- unsubscribes it (`subscribed` 0), which nothing after but watching again undoes. While the issue is
-- open, its subscribers hear its comments and changes of state (notify-record.ts), once each however
-- many reasons they have. `reason` is the first: author, comment, assign, mention, status or manual.
CREATE TABLE issue_subscriptions (
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  subscribed INTEGER NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (number, account_id)
) WITHOUT ROWID;

-- An account's own subscriptions here, for `watches` to list.
CREATE INDEX issue_subscriptions_account ON issue_subscriptions (account_id, number) WHERE subscribed = 1;

-- Those who took part before this: what they'd have been subscribed by.
INSERT OR IGNORE INTO issue_subscriptions (number, account_id, subscribed, reason, at)
  SELECT number, author_id, 1, 'author', created_at FROM issues;
INSERT OR IGNORE INTO issue_subscriptions (number, account_id, subscribed, reason, at)
  SELECT number, author_id, 1, 'comment', MIN(created_at) FROM issue_comments
  WHERE deleted_at IS NULL GROUP BY number, author_id;
INSERT OR IGNORE INTO issue_subscriptions (number, account_id, subscribed, reason, at)
  SELECT number, account_id, 1, 'assign', 0 FROM issue_assignees;
INSERT OR IGNORE INTO issue_subscriptions (number, account_id, subscribed, reason, at)
  SELECT number, account_id, 1, 'mention', 0 FROM issue_mentions;
