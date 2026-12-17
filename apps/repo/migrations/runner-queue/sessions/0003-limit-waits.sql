-- RunnerQueue aspect "sessions" v3 (src/runner-queue/sessions/sessions-ops.ts sessionState): how many
-- times in a row the session went to sleep on its owner's Claude usage limit. Zero once it goes to
-- sleep for anything else; at LIMIT_WAITS_MAX its maker hears it's still waiting, and the waits end.
ALTER TABLE sessions ADD COLUMN limit_waits INTEGER NOT NULL DEFAULT 0;
