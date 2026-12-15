-- RunnerQueue aspect "runner-queue" v2: a `container` runner is one agent's, and runs no other's jobs.
-- Null for a registered computer, which runs any of its owner's agents.
ALTER TABLE runner ADD COLUMN agent_id INTEGER;
