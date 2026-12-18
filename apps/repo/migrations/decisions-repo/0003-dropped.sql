-- The Repo's decisions aspect, version 3, its last: decisions are gone (a question is an issue, a
-- comment, an @-mention or a review request; a gate is a required review), and their tables go with
-- them. Queued decisions work (decisions/sweep) has no receiver now, so it goes too. The aspect keeps
-- this list (src/retired-migrations.ts) only so an object that applied 0001 and 0002 drops what they
-- made, and a new object makes and drops it in one start.
-- carried: nothing, on purpose. The tables held each question asked (a review, a merge, a run's approval
-- or a plain question), who asked, held and decided it, each time it was handed on and the note with it,
-- and earlier versions of those. A review's verdict and its note were always the review's own, in reviews.
DROP TABLE IF EXISTS decisions_feed_told;
DROP TABLE IF EXISTS decisions_sweep;
DROP TABLE IF EXISTS decisions_versions;
DROP TABLE IF EXISTS decision_hops;
DROP TABLE IF EXISTS decisions;
DELETE FROM actor_queue WHERE type LIKE 'decisions/%';
