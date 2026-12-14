-- Account aspect "sessions" v10: a stopped agent started again resumes its last session's
-- conversation (V8a). The new session names the one it resumes; once its runner answers, whether
-- it did (1), or started fresh in the same folder (0) and why.
ALTER TABLE sessions ADD COLUMN resumes TEXT;
ALTER TABLE sessions ADD COLUMN resumed INTEGER;
ALTER TABLE sessions ADD COLUMN fresh_why TEXT;
