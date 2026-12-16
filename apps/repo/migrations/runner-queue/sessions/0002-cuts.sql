-- RunnerQueue aspect "sessions" v2 (src/runner-queue/boot/cut-ops.ts): how many times in a row the
-- session's container stopped in the middle of its work. Zero once it goes to sleep by itself.
ALTER TABLE sessions ADD COLUMN cuts INTEGER NOT NULL DEFAULT 0;
