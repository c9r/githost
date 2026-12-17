-- RunnerQueue aspect "outbox" v3: the session's Remote Control link as of the move; null without one.
ALTER TABLE outbox ADD COLUMN remote_control_url TEXT;
