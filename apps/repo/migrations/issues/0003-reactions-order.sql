-- A subject's reactions in the order they were left, as an index range: a page of them is a walk
-- from its cursor (IssuesSql.selectReactions), never a sort of every reaction on the subject.
CREATE INDEX reactions_at ON reactions (subject_kind, subject_id, at, account_id, content);
