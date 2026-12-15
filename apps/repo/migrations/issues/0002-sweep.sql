-- The issues aspect, version 2: the retention sweep's mark (queue.ts's convention). A cause (a kept
-- version, a tombstone) sets `due` and enqueues issues/sweep only when the mark goes from unset to
-- set; the receiver runs one bounded page and sets the mark to its next due time, or clears it.
CREATE TABLE issues_sweep (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  due INTEGER
);
INSERT INTO issues_sweep (one, due) VALUES (1, NULL);
