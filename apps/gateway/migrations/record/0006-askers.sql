-- Who asked a decision, and who left feedback, from commit authors (src/repo/record.ts, docs/api/record.md
-- "Decisions"). A mirror pushes everyone's commits as one identity, so the pusher can't say who
-- asked; the commit's author can. `asked_sha` is now the commit that added the file, and
-- `feedback_sha` the commit whose "## Feedback" section grew, from someone other than the asker,
-- since the asker last changed the file. Each gains its commit's time and author (`Who` JSON);
-- the pusher, when it differs, is read from commit_pushes at read time.
-- Both tables gain the same columns in the same order: a rebuild swaps one into the other whole.
ALTER TABLE record_issues ADD COLUMN asked_at INTEGER;
ALTER TABLE record_issues ADD COLUMN asked_author TEXT;
ALTER TABLE record_issues ADD COLUMN feedback_at INTEGER;
ALTER TABLE record_issues ADD COLUMN feedback_author TEXT;
ALTER TABLE record_issues_next ADD COLUMN asked_at INTEGER;
ALTER TABLE record_issues_next ADD COLUMN asked_author TEXT;
ALTER TABLE record_issues_next ADD COLUMN feedback_at INTEGER;
ALTER TABLE record_issues_next ADD COLUMN feedback_author TEXT;
-- The rows before this one name push tips, not authors: the next record pass rebuilds the index,
-- and a rebuild finds every decision's adding commit in history.
DELETE FROM meta WHERE k = 'issues_sig';
