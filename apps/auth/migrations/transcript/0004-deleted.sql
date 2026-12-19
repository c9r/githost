-- A transcript deleted for good by a person who may (transcript-ops.ts deleteTranscript): when, and
-- by whom. Its parts and whole go at the next retention pass, as a pruned session's do, but its row
-- stays while its session is kept, so its reads are a 404 and a later append is refused `deleted`,
-- never taken as the start of a new one.
ALTER TABLE Transcript ADD COLUMN deletedAt INTEGER;
ALTER TABLE Transcript ADD COLUMN deletedBy INTEGER;
