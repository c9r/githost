-- Who assigned each assignee, and what they were here as they did it: a mod whose matcher says
-- start: {assignee} starts only an agent a writer assigned (program project/hooks
-- notebooks/api-as-author.md §6). Kept as of the assignment, as commit_pushes keeps a push's.
ALTER TABLE issue_assignees ADD COLUMN assigned_by INTEGER;
