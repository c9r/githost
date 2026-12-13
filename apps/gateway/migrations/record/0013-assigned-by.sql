-- Who assigned each assignee (planning DIRECTION §2; docs/api/record.md "Parents and children" and
-- "Assigned by"): per issue row, JSON {login: pusher | null}, recorded as the index sees the
-- assignee appear: the pusher of the commit that added the file, else the one agent that pushed
-- between the index's last tip and this one, else null (unknown). Rows from before are unknown.
-- Both tables gain the same column in the same order: a rebuild swaps one into the other whole.
ALTER TABLE record_issues ADD COLUMN assigned_by TEXT;
ALTER TABLE record_issues_next ADD COLUMN assigned_by TEXT;
