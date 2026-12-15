-- Repo aspect "collab" v8: a review summary's reach (issues/reach.ts), as comments.reach holds a
-- comment's: JSON {login: "now"|"send"} of its judged choices, null when it chose nothing. No
-- backfill: older reviews read as asking no one.
ALTER TABLE verdicts ADD COLUMN reach TEXT;
