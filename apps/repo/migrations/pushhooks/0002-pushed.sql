-- `pushed` reactions applied (pushhooks-actor.ts): a reaction runs at least once from the actor
-- queue, and is applied at most once: the transaction that applies a hook's effects for an update
-- inserts its row first, and a retry finds it. `event`: the update, `<ref log seq>:<ref>`. A week
-- is kept.
CREATE TABLE push_hook_pushed (
  event TEXT NOT NULL,
  hook TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (event, hook)
);
