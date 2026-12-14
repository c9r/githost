-- Account aspect "transcripts" v1 (src/runners/transcripts-sql.ts): a session's transcript, as
-- the runner appends it by offset. Its bytes are in R2, a part per append; here, how much there
-- is and whether it's closed, the parts, and the keys of parts whose session is gone, for the
-- retention pass to delete from R2.
CREATE TABLE transcripts (
  session TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL DEFAULT 0,
  parts INTEGER NOT NULL DEFAULT 0,
  final_at INTEGER
) WITHOUT ROWID;
CREATE TABLE transcript_parts (
  session TEXT NOT NULL,
  start INTEGER NOT NULL,
  length INTEGER NOT NULL,
  PRIMARY KEY (session, start)
) WITHOUT ROWID;
CREATE TABLE transcript_gone (key TEXT PRIMARY KEY) WITHOUT ROWID;
