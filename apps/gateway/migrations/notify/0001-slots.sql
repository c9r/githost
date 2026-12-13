-- Inbox aspect "notify" v1 (src/events/slots.ts): one pending slot per recipient and subject.
--
-- A slot is keyed like the thread it becomes (`repo|Type|number`, `repo|Watch|id`). It holds the
-- subject's state as facets in the terms of the reasons ("assigned", a comment count, a watch's
-- range end), each with the version (the repository's event seq) that set it:
--   seen: {facet: [value, version, "w" | "r"]}: what the recipient last saw ("w": the state just
--         before the first change it was told of; "r": read, or its own change)
--   now:  {facet: [value, version, reason]}: the latest state, and the reason that delivered it
-- A delivery pushes `due` out by its kind's settle time, never past `first_at` + the ceiling. When
-- the alarm reaches `due`, a slot whose now equals seen is dropped; otherwise it becomes or widens
-- the unread thread (`fired`: the now-token it fired at, `change`: the net change, as JSON).
CREATE TABLE slots (
  key TEXT PRIMARY KEY,
  login TEXT NOT NULL,
  repo TEXT NOT NULL,
  subject TEXT NOT NULL,
  reason TEXT NOT NULL,
  seen TEXT NOT NULL,
  now TEXT NOT NULL,
  actor TEXT,
  by TEXT NOT NULL DEFAULT '[]',
  watch TEXT,
  retired_mention TEXT,
  admin INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER,
  due INTEGER,
  fired TEXT,
  change TEXT,
  delivered TEXT,
  lease TEXT,
  lease_until INTEGER,
  at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX slots_due ON slots(due) WHERE due IS NOT NULL;
CREATE INDEX slots_updated ON slots(updated_at);
