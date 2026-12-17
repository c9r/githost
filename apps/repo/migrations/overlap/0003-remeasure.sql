-- The remeasure pass (githost#95): when the default branch moves, every indexed ref is measured
-- again against its base, a page at a time (overlap/remeasure), and loses the paths whose work the
-- base now has. `remeasure` is set while a step is queued; `remeasure_base` is the default branch's
-- tip the pass measures against (null until its first step); `remeasure_after` is the last ref measured.
ALTER TABLE overlap_marks ADD COLUMN remeasure INTEGER;
ALTER TABLE overlap_marks ADD COLUMN remeasure_base TEXT;
ALTER TABLE overlap_marks ADD COLUMN remeasure_after TEXT NOT NULL DEFAULT '';
