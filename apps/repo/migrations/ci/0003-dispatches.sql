-- The ci aspect's dispatches (design/repo.md, ci): what an event or a person asked the runner to do,
-- kept until the runner takes it. `ci/dispatch` sends what's due, a few a step, and backs off while no
-- runner takes it.

-- A dispatch. `body` is the runner's wire Dispatch (JSON) without its actor's login, which is read
-- when it's sent. `event_id` is the event that made it ("e<seq>"), so recording one twice makes one.
CREATE TABLE ci_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  event_id TEXT UNIQUE,
  body TEXT NOT NULL,
  actor_id INTEGER,
  -- The act that asked for it (acts).
  act INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'refused', 'failed', 'cancelled')),
  tries INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER,
  sent_at INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL
);

-- What's due: pending rows by next_at (state is part of the key, so the walk reads only pending ones).
CREATE INDEX ci_dispatches_due ON ci_dispatches (state, next_at);

-- The one queued ci/dispatch: its due time, so a dispatch made while one is queued for no later
-- queues nothing more. The receiver clears it first.
CREATE TABLE ci_dispatch_armed (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due INTEGER NOT NULL
);
