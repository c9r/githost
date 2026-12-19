-- The pushhooks aspect, version 9: the agents hooks asked to look now (a notice's, a comment's
-- mentions), which wakes one that's asleep. A hook asks at most WAKES_PER_HOUR an hour here, and an
-- hour is kept.
CREATE TABLE push_hook_wakes (
  hook TEXT NOT NULL,
  agent INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX push_hook_wakes_hook ON push_hook_wakes (hook, at);
CREATE INDEX push_hook_wakes_at ON push_hook_wakes (at);
