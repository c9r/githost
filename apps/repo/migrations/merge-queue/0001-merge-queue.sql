-- The merge queue: one row per pull request in its base's queue, deleted when it leaves (its
-- history is the pull's timeline: added_to_merge_queue, removed_from_merge_queue). Written only by
-- the merge-queue aspect. Groups are cumulative: entry k's group is entry k's head merged onto entry
-- k-1's group (or the base's tip), built one at a time, landed one at a time.
CREATE TABLE merge_queue_entries (
  number INTEGER PRIMARY KEY,
  -- The base branch, short (`main`), as pulls.base_ref.
  base TEXT NOT NULL,
  -- Order within the base: last + 1, or first - 1 for a jump.
  seq INTEGER NOT NULL,
  -- The pull's head when it entered: it lands only at that head.
  head TEXT NOT NULL,
  state TEXT NOT NULL CHECK (
    state IN ('queued', 'building', 'awaiting_checks', 'mergeable', 'failed', 'locked')
  ),
  enqueuer_id INTEGER NOT NULL,
  enqueuer_owner_id INTEGER,
  -- The act that entered it (acts): its group is built and landed as that.
  act INTEGER NOT NULL,
  jump INTEGER NOT NULL DEFAULT 0,
  enqueued_at INTEGER NOT NULL,
  -- Bumped on every invalidation: a step carrying another gen is ignored.
  gen INTEGER NOT NULL DEFAULT 0,
  -- Failed group builds of the current gen.
  attempts INTEGER NOT NULL DEFAULT 0,
  -- The group: built on group_base, its commit group_head at group_ref.
  group_base TEXT,
  group_head TEXT,
  group_ref TEXT,
  -- When the group was built (the check timeout counts from here).
  checks_at INTEGER,
  -- When the current build or land step was queued (a stalled one is queued again).
  step_at INTEGER
);
CREATE UNIQUE INDEX merge_queue_order ON merge_queue_entries (base, seq);
CREATE INDEX merge_queue_group_head ON merge_queue_entries (group_head);

-- One tick per base at a time: the coalescing mark for merge-queue/tick, and when it's due.
CREATE TABLE merge_queue_ticks (
  base TEXT PRIMARY KEY,
  due INTEGER NOT NULL
);
