-- Inbox aspect "inbox" v8 (src/repo/record-feed.ts; docs/api/record.md "Decisions asked of you"):
-- the open decisions, in every repository, whose `for:` names this principal, fed by each
-- repository's record pass. Keyed by the repository's id, so a rename keeps them; the repository's
-- name and whether this principal may still read it are found when the list is read.
--
-- `v` is the newest change applied (a later one wins, an older redelivery is ignored). A removal
-- keeps its row with `open` 0 and no card for a week, so a change sent earlier and delivered later
-- can't bring it back. `asked_at` orders the list: when it was asked (the adding commit's time), or
-- when it last changed if the asker isn't known.
CREATE TABLE decisions (
  repo_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  v INTEGER NOT NULL,
  open INTEGER NOT NULL,
  asked_at INTEGER NOT NULL,
  card TEXT,
  PRIMARY KEY (repo_id, path)
);
CREATE INDEX decisions_asked ON decisions (open, asked_at, repo_id, path);
