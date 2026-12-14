-- `pushed` reactions applied (program project/hooks notebooks/pushed.md): a reaction runs at least
-- once from the queue, and is applied at most once: the transaction that applies a hook's
-- effects for an event inserts its row here first, and a retry finds it. `seq`: the push event's
-- outbox sequence. Kept a week.
CREATE TABLE push_hook_pushed (
  seq INTEGER NOT NULL,
  hook TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (seq, hook)
);
