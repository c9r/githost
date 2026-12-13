-- The record's feed to people's Inboxes (src/repo/record-feed.ts; docs/api/record.md "Decisions
-- asked of you"). Each login a decision's `for:` names gets the decision in its own Inbox DO, so
-- GET /api/user/decisions is one Inbox read. Entries have a kind ("decision"), so the record can
-- feed other things to particular logins through the same rows, message and consumer.

-- What this repository has told each Inbox: one row per open decision and login its `for:` names,
-- with the card sent. The record pass compares the index with this to find what changed. Derived:
-- not exported; after a restore the next record pass sends every open decision again.
CREATE TABLE decision_for (
  path TEXT NOT NULL,
  login TEXT NOT NULL,
  card TEXT NOT NULL,
  PRIMARY KEY (path, login)
);
CREATE INDEX decision_for_login ON decision_for (login);

-- Entries not yet sent, one per (kind, login, path): a later one replaces an earlier one, so a
-- decision asked and answered between two sends is one removal. `v` orders entries for one path
-- and login at the Inbox (ms, strictly increasing per repository); `body` is the entry's JSON (a
-- decision's card), NULL for a removal. The alarm's record_feed pass sends them a page at a time
-- and deletes what it sent.
CREATE TABLE record_feed (
  kind TEXT NOT NULL,
  login TEXT NOT NULL,
  path TEXT NOT NULL,
  body TEXT,
  v INTEGER NOT NULL,
  PRIMARY KEY (kind, login, path)
);
