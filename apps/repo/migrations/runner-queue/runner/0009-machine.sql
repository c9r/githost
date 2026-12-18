-- RunnerQueue aspect "runner-queue" v9: its container's machine as its agent's Account was last told
-- (machine-ops.ts): a codespace's state, and the idle timeout githostd said it runs with, in minutes
-- (0: never; null: not said). Written on a transition only (MECHANISMS.md rule 3).
ALTER TABLE runner ADD COLUMN machine_state TEXT
  CHECK (machine_state IN ('Starting', 'Available', 'ShuttingDown', 'Shutdown', 'Failed'));
ALTER TABLE runner ADD COLUMN machine_idle_minutes INTEGER;
