-- The transcript aspect, v2: small parts merged (src/transcript/transcript-ops.ts mergeParts),
-- after the gateway's transcripts/0002-merge.
--
-- runFrom: where the parts still to be merged begin (the run); before it, every part is settled:
-- SMALL or more, or a small one a large part cut off. Merging moves it on.
-- mergeDue: the run reached MERGE_AT parts at an append; the transcript/merge message clears it
-- when the run is below that again.
ALTER TABLE Transcript ADD COLUMN runFrom INTEGER NOT NULL DEFAULT 0;
ALTER TABLE Transcript ADD COLUMN mergeDue INTEGER NOT NULL DEFAULT 0;
CREATE INDEX TranscriptMergeDue ON Transcript (accountId, mergeDue);

-- The merge's wake mark: a row while the one transcript/merge message is queued. The message
-- deletes it first, so an append that finds a run due after a dropped message queues another.
CREATE TABLE TranscriptMerge (
  accountId INTEGER PRIMARY KEY,
  markedAt INTEGER NOT NULL
);
