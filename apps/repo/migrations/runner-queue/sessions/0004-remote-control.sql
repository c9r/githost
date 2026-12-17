-- RunnerQueue aspect "sessions" v4 (src/runner-queue/sessions/sessions-ops.ts moveSession): the
-- session's Remote Control link (https://claude.ai/code/…) as its runner last said it; null while
-- it has none. A report that says the same link again tells nobody.
ALTER TABLE sessions ADD COLUMN remote_control_url TEXT;
