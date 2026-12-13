-- Who asked a decision, and feedback on it (src/repo/record.ts, docs/api/record.md "Decisions").
-- Who and when never come from front matter, only from commits and pushes, as `decided_by` does:
-- `asked_sha` is the tip of the push that first brought the file into the index, and
-- `feedback_sha` the tip of the push in which someone other than the asker added text under
-- "## Feedback" (cleared when the asker next changes the file). Their pushers are read from
-- commit_pushes at read time. A rebuild carries both over from the old index; a file the index
-- first met in a rebuild has no asker.
-- Both tables gain the same columns in the same order: a rebuild swaps one into the other whole.
ALTER TABLE record_issues ADD COLUMN asked_sha TEXT;
ALTER TABLE record_issues ADD COLUMN feedback_sha TEXT;
ALTER TABLE record_issues_next ADD COLUMN asked_sha TEXT;
ALTER TABLE record_issues_next ADD COLUMN feedback_sha TEXT;
