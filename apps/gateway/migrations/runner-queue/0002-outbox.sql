-- RunnerQueue aspect "runner-queue" v2: session moves the runner made, on their way to each
-- agent's Account DO (delivered on the call that made them where it can, else by the alarm).
CREATE TABLE IF NOT EXISTS outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  agent TEXT NOT NULL,
  state TEXT NOT NULL,
  since INTEGER NOT NULL,
  why TEXT,
  native_id TEXT,
  workdir TEXT
);
