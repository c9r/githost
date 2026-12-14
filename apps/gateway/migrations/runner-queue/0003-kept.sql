-- RunnerQueue migration runner-queue v3: a session's end carries what its runner kept of its work
-- (an ack's `kept`, JSON), on its way to the agent's record.
ALTER TABLE outbox ADD COLUMN kept TEXT;
