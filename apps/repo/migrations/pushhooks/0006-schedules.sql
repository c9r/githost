-- The pushhooks aspect, version 6: register.ts's `schedule` hooks (program#361), one row each,
-- planned when a registration is written (pushhooks-schedule.ts plan) and run from this object's own
-- actor queue. `due`: when it next runs (ms); a run that's late moves it to the next due time after
-- it ran, so missed runs aren't caught up. `last_*`: its newest run, for whoever reads what's
-- scheduled (GET /push-hooks), null until it has run.
CREATE TABLE push_hook_schedules (
  hook TEXT PRIMARY KEY,
  every TEXT NOT NULL,
  at TEXT NOT NULL,
  due INTEGER NOT NULL,
  last_due INTEGER,
  last_run INTEGER,
  last_at INTEGER,
  last_outcome TEXT
);
