-- An issue's timeline in time order, as two index ranges: the window's head and tail are each a
-- short walk from one end (IssuesSql.selectTimelineWindow), never a sort of every comment and event
-- on the issue.
CREATE INDEX issue_comments_timeline ON issue_comments (number, created_at, comment_id) WHERE deleted_at IS NULL;
CREATE INDEX issue_events_timeline ON issue_events (number, at, event_id);
