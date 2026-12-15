-- The transcript aspect of the Account Domain (src/transcript/). Ported from the gateway's
-- transcripts/0001 to 0003 and 0002-merge (src/runners/transcripts-sql.ts), keyed by account ids.
--
-- At an agent's own object: each session's transcript, as its runner appends it by offset. The
-- bytes are in R2, an object per append; here, how much there is, what's still kept and whether
-- it's closed, the parts and their keys, and the keys of parts that went, for the retention pass to
-- delete from R2 after a grace.
CREATE TABLE Transcript (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  -- Where it ends: every byte ever appended.
  bytes INTEGER NOT NULL,
  -- The first byte still kept: past MAX_BYTES the oldest parts go.
  keptFrom INTEGER NOT NULL,
  parts INTEGER NOT NULL,
  -- Closed by its runner's final append: it takes no more.
  finalAt INTEGER,
  -- Days it's kept after its session ends; null for TRANSCRIPT_DAYS.
  keepDays INTEGER,
  -- Where the parts still to be merged begin (the run; src/transcript/transcript-ops.ts
  -- mergeParts): before it, every part is settled, SMALL or more, or a small one a large part cut
  -- off. Merging moves it on.
  runFrom INTEGER NOT NULL DEFAULT 0,
  -- The run reached MERGE_AT parts at an append; the transcript/merge message clears it when the
  -- run is below that again.
  mergeDue INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (accountId, session)
) WITHOUT ROWID;
CREATE INDEX TranscriptMergeDue ON Transcript (accountId, mergeDue);

CREATE TABLE TranscriptPart (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  start INTEGER NOT NULL,
  length INTEGER NOT NULL,
  -- Its R2 object: unique per append, so two racing appends never write each other's bytes.
  objectKey TEXT NOT NULL,
  PRIMARY KEY (accountId, session, start)
) WITHOUT ROWID;

-- Keys of parts that went (dropped, or their session's transcript let go), deleted from R2 once
-- `after` passes, so a read that found them still reads them.
CREATE TABLE TranscriptGone (
  accountId INTEGER NOT NULL,
  objectKey TEXT NOT NULL,
  after INTEGER NOT NULL,
  PRIMARY KEY (accountId, objectKey)
) WITHOUT ROWID;
CREATE INDEX TranscriptGoneAfter ON TranscriptGone (accountId, after);

-- The retention pass's wake mark: when it's next due, and the generation its one queued message
-- carries (a sooner time takes a new one, and the later message finds itself stale).
CREATE TABLE TranscriptRetention (
  accountId INTEGER PRIMARY KEY,
  dueAt INTEGER NOT NULL,
  generation INTEGER NOT NULL
);

-- The merge's wake mark: a row while the one transcript/merge message is queued. The message
-- deletes it first, so an append that finds a run due after a dropped message queues another.
CREATE TABLE TranscriptMerge (
  accountId INTEGER PRIMARY KEY,
  markedAt INTEGER NOT NULL
);
