-- The pulls aspect, version 2: the retention sweep's mark (queue.ts's convention). A cause (a kept
-- version, a tombstone) sets `due` and enqueues pulls/sweep only when the mark goes from unset to
-- set; the receiver runs one bounded page and sets the mark to its next due time, or clears it.
CREATE TABLE pulls_sweep (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  due INTEGER
);
INSERT INTO pulls_sweep (one, due) VALUES (1, NULL);
