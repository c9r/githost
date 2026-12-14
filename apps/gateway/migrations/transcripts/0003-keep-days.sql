-- Account aspect "transcripts" v3: how long a transcript is kept after its session ends, in days
-- (NULL: TRANSCRIPT_DAYS, 90), then deleted by the "transcripts-age" retention pass.
ALTER TABLE transcripts ADD COLUMN keep_days INTEGER;
