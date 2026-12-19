-- RunnerQueue aspect "runner-left" v1, on the runner aspect's table: when a self-hosted runner's socket last closed with none left (ms), and
-- how: 'shutdown' (githostd said so as it closed) or 'failed' (the socket dropped, or went silent past the
-- watch). Written once per going offline, never while connected: whether it's online is whether its socket is
-- open (the Durable Object's own WebSockets), so connecting writes nothing. Null: never left.
ALTER TABLE runner ADD COLUMN left_at INTEGER;
ALTER TABLE runner ADD COLUMN left_how TEXT;
