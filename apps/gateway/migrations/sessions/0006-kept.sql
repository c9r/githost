-- Account aspect "sessions" v6: what the runner kept of a session's work when it ended (its ack's
-- `kept`, JSON): each repository's ended branch, or why its work wasn't kept.
ALTER TABLE sessions ADD COLUMN kept TEXT;
