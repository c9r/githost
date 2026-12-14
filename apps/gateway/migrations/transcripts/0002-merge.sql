-- Account aspect "transcripts" v2: small parts merged on the server, and the newest bytes kept.
-- run: the small parts at the transcript's end, in a row (merged when it reaches MERGE_AT);
-- kept_from: the first byte still kept (past MAX_BYTES the oldest parts go);
-- merged: a part that is several appends folded into one object (its own key);
-- after: a gone key is deleted from R2 only then, so a read that listed it still finds it.
ALTER TABLE transcripts ADD COLUMN run INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transcripts ADD COLUMN kept_from INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transcript_parts ADD COLUMN merged INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transcript_gone ADD COLUMN after INTEGER NOT NULL DEFAULT 0;
