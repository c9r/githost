-- Account aspect "account" v13: an org notice to more owners than one turn sends, paged across
-- alarm turns (src/accounts/account.ts noticeWork; NOTICE_RECIPIENTS a turn): the notice and
-- the last owner told.
CREATE TABLE IF NOT EXISTS notice_pages (
  event TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  after TEXT NOT NULL
);
