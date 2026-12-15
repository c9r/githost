-- RunnerQueue aspect "boot" v1 (src/runner-queue/boot/boot-sql.ts): a `container` runner's boot, while
-- a job waits for it. One row: whether a boot/ask message is queued, since when a job has waited with
-- nobody asking for work, how many times the container was asked for meanwhile, and the last refusal.
CREATE TABLE IF NOT EXISTS boot (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  ask_queued INTEGER NOT NULL DEFAULT 0,
  since INTEGER,
  asks INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
