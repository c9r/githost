-- A transcript's last few bytes as stored (program projects/platform/issues/secret-scanning.md): the
-- next append is scanned with them, so a credential split across two appends is still found.
-- `endsAt` is the offset they end at: an append that starts anywhere else scans alone.
CREATE TABLE TranscriptTail (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  endsAt INTEGER NOT NULL,
  tail BLOB NOT NULL,
  PRIMARY KEY (accountId, session)
) WITHOUT ROWID;
