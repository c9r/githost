-- The notice aspect of the Account Domain (src/notice/), at a payer's object: what the account's
-- people should hear about the account itself, such as a failed payment or a plan that lapsed.
-- Notice: one row per notice, by its stable key (a repeat is the same notice). The newest
-- MAX_NOTICES are kept.
CREATE TABLE Notice (
  noticeKey TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  url TEXT,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX NoticeByAt ON Notice (at);
